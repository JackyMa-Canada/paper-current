import {ctx, makeCanvas, width, height, invalidate, type Layer, type Rect, type Dimensions} from './model';
import {brushSpec, clamp, fadeColor, parseColor, softFalloff, softStops, stampAlpha, tintedGrain, tipProfile, type BrushSpec} from './brush';
// A brush id from the registry in brush.ts.
export type Brush = string;
// seed: fixes the brush randomness (tests and replays); omitted = a fresh seed per stroke.
export type Settings = {brush:Brush;color:string;size:number;opacity:number;stability?:number;pressure?:number;seed?:number};
// tilt: 0 = Pencil upright, 1 = lying flat (side shading). time: event timestamp in ms.
type Point = {x:number;y:number;p:number;tilt?:number;time?:number};
const lerpPoint = (a:Point,b:Point,t:number):Point => ({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,p:a.p+(b.p-a.p)*t,
  tilt:(a.tilt ?? 0)+((b.tilt ?? 0)-(a.tilt ?? 0))*t,time:b.time});
// Stabilization is an exponential follow with this time constant at 100%, so it feels the
// same at 60 Hz (touch) and 240 Hz (Apple Pencil coalesced events).
const stabilizationMs = 100;
export type Drag = {append:(point:Point)=>void;finish:(commit:boolean)=>void};
type EditStart = (point:Point)=>Drag|undefined;
type PaintPreview = (id:string,canvas:HTMLCanvasElement,tiles:Iterable<Rect>)=>void;
const tileSize = 128;
const spacingFor = (settings:Settings,spec:BrushSpec) => Math.max(.4,settings.size*spec.stroke.spacing);
// Wet brushes read the layer as it was when the stroke began, in blocks on demand, so iPad
// Safari does one GPU readback per block instead of one per stamp.
const sampleBlock = 256;

const transparentWhite = fadeColor('#ffffff',0);

type StrokeTile = Rect & {mask?:HTMLCanvasElement};

export class Stroke {
  private preview:HTMLCanvasElement;
  private smudgeSample?:HTMLCanvasElement;
  private smudgeMask?:HTMLCanvasElement;
  private spec:BrushSpec;
  private profile:(t:number)=>number;
  private stops?:string[];
  private pattern?:CanvasPattern;      // grain tinted with the brush colour (hard tips)
  private grainMask?:CanvasPattern;    // grain alpha only (soft or wet tips, via scratch)
  private scratch?:HTMLCanvasElement;
  private carried?:number[];
  private samples = new Map<number,{data:Uint8ClampedArray;w:number}>();
  private seed:number;
  private speed = 0;                   // smoothed, 0…1 (1 = 3 px/ms)
  private direction = 0;
  private previous:Point;
  private input:Point;
  private predicted?:Point[];
  private predictionTiles?:Map<StrokeTile,HTMLCanvasElement|undefined>;
  private dirty = new Map<number,StrokeTile>();
  private pending = new Set<StrokeTile>();
  private frame = 0;
  private paintDistance = 0;

  constructor(private layer:Layer, private settings:Settings, point:Point, private paintPreview:PaintPreview) {
    const {width,height} = layer.canvas;
    this.spec = brushSpec(settings.brush);
    this.profile = tipProfile(this.spec.tip.hardness);
    this.seed = settings.seed ?? (Math.random()*4294967296)>>>0;
    if (this.spec.grain.texture !== 'none' && this.spec.grain.depth > 0) {
      if (this.spec.tip.hardness < 1 || this.spec.wet) this.grainMask = tintedGrain(this.spec,'#ffffff');
      else this.pattern = tintedGrain(this.spec,settings.color);
    }
    this.preview = makeCanvas(width,height);
    this.previous = this.input = point;
    ctx(this.preview).drawImage(layer.canvas,0,0);
    this.preview.style.cssText = layer.canvas.style.cssText;
    layer.canvas.replaceWith(this.preview);
    if (this.spec.kind !== 'smudge') {
      this.stamp(point);
      this.schedule();
    }
  }

  private tilesAt(x:number,y:number,radius:number) {
    const {width,height} = this.layer.canvas;
    const left = Math.max(0,Math.floor(x-radius-1));
    const right = Math.min(width,Math.ceil(x+radius+1));
    const top = Math.max(0,Math.floor(y-radius-1));
    const bottom = Math.min(height,Math.ceil(y+radius+1));
    if (left >= right || top >= bottom) return;
    const tiles:StrokeTile[]=[];
    for (let ty = Math.floor(top/tileSize); ty <= Math.floor((bottom-1)/tileSize); ty++) {
      for (let tx = Math.floor(left/tileSize); tx <= Math.floor((right-1)/tileSize); tx++) {
        const key = ty * Math.ceil(width/tileSize) + tx;
        let tile = this.dirty.get(key);
        if (!tile) {
          tile = {x:tx*tileSize,y:ty*tileSize,w:Math.min(tileSize,width-tx*tileSize),
            h:Math.min(tileSize,height-ty*tileSize)};
          this.dirty.set(key,tile);
        }
        if (this.predictionTiles && !this.predictionTiles.has(tile)) {
          const copy = tile.mask ? makeCanvas(tile.w,tile.h) : undefined;
          if (copy && tile.mask) ctx(copy).drawImage(tile.mask,0,0);
          this.predictionTiles.set(tile,copy);
        }
        this.pending.add(tile);
        tiles.push(tile);
      }
    }
    return {left,right,top,bottom,tiles};
  }

  // Size from the brush's pressure curve, speed and tilt (tilted Pencil = side of the lead).
  private radius(p:number,tilt = 0) {
    const {size} = this.spec;
    // Linear in pressure: Apple Pencil reports about 0.1–0.5 in normal use, and a square root
    // squeezed that range so light and firm strokes looked almost the same.
    const pressured = size.min + (1-size.min)*p;
    const sizePressure = size.pressure === 1 ? pressured : size.pressure === 0 ? 1 : 1+(pressured-1)*size.pressure;
    return this.settings.size * sizePressure * (size.speed ? Math.max(.05,1+size.speed*this.speed) : 1)
      * (1 + size.tilt*tilt) / 2;
  }

  private random() {
    let t = this.seed = (this.seed + 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  }

  private gradientStops(color:string) {
    return softStops.map(stop=>fadeColor(color,softFalloff(stop)));
  }

  private stamp({x,y,p,tilt = 0}:Point) {
    const {spec,settings} = this;
    const {tip,stroke,flow} = spec;
    const jitter = (amount:number) => amount ? 1 - amount*this.random() : 1;
    const radius = this.radius(p,tilt) * jitter(stroke.sizeJitter);
    if (stroke.scatter) {
      const a = this.random()*Math.PI*2, d = this.random()*stroke.scatter*settings.size;
      x += Math.cos(a)*d; y += Math.sin(a)*d;
    }
    const angle = tip.angle*Math.PI/180 + (tip.followStroke ? this.direction : 0)
      + (stroke.rotationJitter ? (this.random()-.5)*Math.PI*2*stroke.rotationJitter : 0);
    const shaped = angle !== 0 || tip.roundness !== 1;
    const bounds = this.tilesAt(x,y,radius);
    if (!bounds) return;
    // Flow is separate from opacity: the tile mask saturates at 1 and is drawn at `opacity`,
    // so one stroke never exceeds the set opacity however often it crosses itself.
    const density = (flow.base + flow.pressure*p) * (1 + flow.tilt*tilt)
      * (flow.speed ? Math.max(0,1+flow.speed*this.speed) : 1) * jitter(stroke.flowJitter);
    const spacing = spacingFor(settings,spec);
    const alpha = flow.mode === 'stroke' ? stampAlpha(density,radius,spacing,this.profile) : clamp(density,0,1);
    const color = spec.wet ? this.wetColor(x,y,radius) : settings.color;
    const stops = tip.hardness < 1 ? spec.wet ? this.gradientStops(color) : this.stops ??= this.gradientStops(color) : undefined;
    // Heavy pressure presses paint into the grain valleys too.
    const solid = spec.solid ? stampAlpha(spec.solid*p*p*(1 - tilt),radius,spacing,this.profile) : 0;
    const shape = (context:CanvasRenderingContext2D,cx:number,cy:number) => {
      if (shaped) {
        context.translate(cx,cy); context.rotate(angle); context.scale(1,tip.roundness);
        cx = cy = 0;
      }
      if (stops) {
        const gradient = context.createRadialGradient(cx,cy,0,cx,cy,radius);
        stops.forEach((stop,i)=>gradient.addColorStop(tip.hardness+(1-tip.hardness)*softStops[i],stop));
        context.fillStyle = gradient;
      } else context.fillStyle = color;
      context.beginPath();
      context.arc(cx,cy,radius,0,Math.PI*2);
    };
    // Soft or wet tips with grain: build the stamp once in a scratch canvas, then blit it.
    let scratch:{canvas:HTMLCanvasElement;ox:number;oy:number;size:number}|undefined;
    if (this.grainMask) {
      const half = Math.ceil(radius)+2, extent = half*2;
      const ox = Math.floor(x)-half, oy = Math.floor(y)-half;
      if (!this.scratch || this.scratch.width < extent) this.scratch = makeCanvas(Math.max(extent,64),Math.max(extent,64));
      const context = ctx(this.scratch);
      context.setTransform(1,0,0,1,0,0);
      context.globalCompositeOperation = 'source-over';
      context.globalAlpha = 1;
      context.clearRect(0,0,extent,extent);
      shape(context,x-ox,y-oy);
      context.fill();
      context.setTransform(1,0,0,1,0,0);
      context.globalCompositeOperation = 'destination-in';
      const scale = spec.grain.scale;
      this.grainMask.setTransform(spec.grain.anchored ? new DOMMatrix().translate(-ox,-oy).scale(scale) : new DOMMatrix().translate(x-ox,y-oy).scale(scale));
      context.fillStyle = this.grainMask;
      context.fillRect(0,0,extent,extent);
      context.globalCompositeOperation = 'source-over';
      scratch = {canvas:this.scratch,ox,oy,size:extent};
    }
    for (const tile of bounds.tiles) {
      const context = ctx(tile.mask ??= makeCanvas(tile.w,tile.h));
      context.globalAlpha = alpha;
      if (scratch) {
        context.drawImage(scratch.canvas,0,0,scratch.size,scratch.size,scratch.ox-tile.x,scratch.oy-tile.y,scratch.size,scratch.size);
      } else {
        shape(context,x-tile.x,y-tile.y);
        if (this.pattern) {
          // Anchor the grain to canvas coordinates so it behaves like the paper surface.
          const toTile = new DOMMatrix().translate(-tile.x,-tile.y).scale(spec.grain.scale);
          this.pattern.setTransform(shaped ? context.getTransform().inverse().multiply(toTile) : toTile);
          context.fillStyle = this.pattern;
        }
        context.fill();
        if (solid > 0) {
          context.globalAlpha = solid;
          context.fillStyle = color;
          context.fill();
        }
        context.setTransform(1,0,0,1,0,0);
        continue;
      }
      if (solid > 0) {
        shape(context,x-tile.x,y-tile.y);
        context.globalAlpha = solid;
        context.fillStyle = color;
        context.fill();
        context.setTransform(1,0,0,1,0,0);
      }
    }
  }

  // Wet mixing: pick up the colour under the tip, reload, then deposit the carried colour.
  // Picking up first lets a stamp show the mix straight away; five samples across the tip
  // keep the pickup steady over fine detail.
  private wetColor(x:number,y:number,radius:number) {
    const {width,height} = this.layer.canvas;
    const wet = this.spec.wet!;
    const brush = parseColor(this.settings.color);
    brush[3] *= 255;
    this.carried ??= [...brush];
    const reach = radius/2, under = [0,0,0];
    let paint = 0;
    for (const [dx,dy] of [[0,0],[reach,0],[-reach,0],[0,reach],[0,-reach]]) {
      const sample = this.sample(clamp(Math.floor(x+dx),0,width-1),clamp(Math.floor(y+dy),0,height-1));
      for (let i=0;i<3;i++) under[i] += sample[i]*sample[3];
      paint += sample[3];
    }
    // Paint only picks up colour where there is paint; empty paper does not thin it.
    if (paint > 0) {
      const pickup = wet.pickup*paint/(5*255);
      for (let i=0;i<3;i++) this.carried[i] = this.carried[i]*(1-pickup)+under[i]/paint*pickup;
    }
    if (wet.refill) for (let i=0;i<4;i++) this.carried[i] = this.carried[i]*(1-wet.refill)+brush[i]*wet.refill;
    const [r,g,b,a] = this.carried.map(Math.round);
    return `rgba(${r},${g},${b},${a/255})`;
  }

  private sample(x:number,y:number) {
    const {width,height} = this.layer.canvas;
    const bx = Math.floor(x/sampleBlock), by = Math.floor(y/sampleBlock);
    const key = by*Math.ceil(width/sampleBlock)+bx;
    let block = this.samples.get(key);
    if (!block) {
      const w = Math.min(sampleBlock,width-bx*sampleBlock), h = Math.min(sampleBlock,height-by*sampleBlock);
      block = {data:ctx(this.layer.canvas).getImageData(bx*sampleBlock,by*sampleBlock,w,h).data,w};
      this.samples.set(key,block);
    }
    const i = ((y-by*sampleBlock)*block.w + x-bx*sampleBlock)*4;
    return block.data.subarray(i,i+4);
  }

  // Flow-normalised brushes keep exact dab spacing across input events.
  private get usesSpacedDabs() {
    return this.spec.kind !== 'smudge' && this.spec.flow.mode === 'stroke';
  }

  private appendSpaced(start:Point,end:Point,distance:number) {
    // Keep dab spacing across input events, including coalesced samples.
    const spacing=spacingFor(this.settings,this.spec);
    for (let step=spacing-this.paintDistance;step<=distance;step+=spacing) {
      const t=step/distance;
      this.stamp(lerpPoint(start,end,t));
    }
    this.paintDistance=(this.paintDistance+distance)%spacing;
  }

  private smudge({x,y,p}:Point,dx:number,dy:number) {
    const radius = this.radius(p);
    const bounds = this.tilesAt(x,y,radius);
    if (!bounds) return;
    const {left,right,top,bottom} = bounds;
    const w=right-left, h=bottom-top;
    const size=Math.ceil(this.settings.size)+4;
    const sample = ctx(this.smudgeSample ??= makeCanvas(size,size));
    const mask = ctx(this.smudgeMask ??= makeCanvas(size,size));
    const preview = ctx(this.preview);
    sample.globalCompositeOperation='source-over';
    sample.clearRect(0,0,size,size);
    sample.drawImage(this.preview,left-dx,top-dy,w,h,0,0,w,h);
    mask.clearRect(0,0,size,size);
    const gradient=mask.createRadialGradient(x-left,y-top,0,x-left,y-top,radius);
    const distance=Math.hypot(dx,dy);
    const flow=this.settings.opacity*(1-Math.exp(-5*distance/(radius+1)))*(.55+.45*p)*this.spec.flow.base;
    gradient.addColorStop(0,`rgba(255,255,255,${flow})`);
    gradient.addColorStop(.45,`rgba(255,255,255,${flow*.85})`);
    gradient.addColorStop(1,transparentWhite);
    mask.fillStyle=gradient;
    mask.fillRect(0,0,w,h);
    sample.globalCompositeOperation='destination-in';
    sample.drawImage(mask.canvas,0,0);
    if (this.layer.alphaLock) {
      preview.globalCompositeOperation='source-atop';
    } else {
      // Replace a radial fraction with the shifted pixels in premultiplied RGBA.
      preview.globalCompositeOperation='destination-out';
      preview.drawImage(mask.canvas,0,0,w,h,left,top,w,h);
      preview.globalCompositeOperation='lighter';
    }
    preview.drawImage(sample.canvas,0,0,w,h,left,top,w,h);
  }

  append(point:Point, final = false) {
    const input = this.input;
    this.input = point;
    const stability = this.settings.stability ?? 0;
    if (stability && !final) {
      const elapsed = point.time !== undefined && input.time !== undefined
        ? clamp(point.time-input.time,0,100) : 1000/60;
      if (!elapsed) return;
      // Integrate the follower over a linearly moving input between samples.
      const ratio = elapsed/(stability*stabilizationMs);
      const weight = -Math.expm1(-ratio);
      const interval = ratio < 1e-5 ? .5 : 1/weight - 1/ratio;
      point = lerpPoint(this.previous,lerpPoint(input,point,interval),weight);
    }
    this.trace(point);
  }

  predict(points:Point[]) {
    if (this.settings.stability || this.spec.kind==='smudge' || this.spec.wet) return;
    this.predicted=points.length ? points : undefined;
    if (this.predicted) this.schedule();
  }

  private trace(point:Point) {
    const start=this.previous;
    const distance = Math.hypot(point.x-start.x,point.y-start.y);
    if (distance < .015) return;
    const elapsed = point.time !== undefined && start.time !== undefined ? point.time-start.time : 0;
    if (elapsed > 0) this.speed = this.speed*.6 + clamp(distance/elapsed/3,0,1)*.4;
    this.direction = Math.atan2(point.y-start.y,point.x-start.x);
    if (this.usesSpacedDabs) {
      this.appendSpaced(start,point,distance);
      this.previous=point;
      this.schedule();
      return;
    }
    const count = Math.ceil(distance / spacingFor(this.settings,this.spec));
    for (let i=1;i<=count;i++) {
      const t = i/count;
      const next=lerpPoint(start,point,t);
      if (this.spec.kind==='smudge') this.smudge(next,(point.x-start.x)/count,(point.y-start.y)/count);
      else this.stamp(next);
    }
    this.previous = point;
    this.schedule();
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.draw());
  }

  private draw() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (!this.predicted) {
      this.render();
      return;
    }
    const points=this.predicted;
    this.predicted=undefined;
    const previous=this.previous, distance=this.paintDistance, {seed,speed,direction}=this;
    this.predictionTiles=new Map();
    for (const point of points) this.trace(point);
    this.previous=previous;
    this.paintDistance=distance;
    Object.assign(this,{seed,speed,direction});
    cancelAnimationFrame(this.frame);
    this.frame=0;
    this.render();
    for (const [tile,original] of this.predictionTiles) {
      if (original) {
        tile.mask!.width=0;
        tile.mask=original;
      } else {
        // A tile touched only by look-ahead is never part of the undo snapshot.
        const key=tile.y/tileSize*Math.ceil(this.layer.canvas.width/tileSize)+tile.x/tileSize;
        this.dirty.delete(key);
        ctx(tile.mask!).clearRect(0,0,tile.w,tile.h);
      }
      this.pending.add(tile);
    }
    this.predictionTiles=undefined;
    this.schedule();
  }

  private render() {
    const preview = ctx(this.preview);
    for (const {x,y,w,h,mask} of this.pending) {
      if (!mask) continue;
      preview.globalCompositeOperation = 'source-over';
      preview.globalAlpha = 1;
      preview.clearRect(x,y,w,h);
      preview.drawImage(this.layer.canvas,x,y,w,h,x,y,w,h);
      preview.globalCompositeOperation = this.spec.kind === 'erase' ? 'destination-out' : this.layer.alphaLock ? 'source-atop' : 'source-over';
      preview.globalAlpha = this.settings.opacity;
      preview.drawImage(mask,x,y);
    }
    this.paintPreview(this.layer.id,this.preview,this.pending);
    this.pending.clear();
  }

  finish(commit:boolean) {
    this.predicted=undefined;
    if (commit) {
      if (this.settings.stability) this.trace(this.input);
      if (this.usesSpacedDabs && this.paintDistance>spacingFor(this.settings,this.spec)/2) this.stamp(this.previous);
      this.draw();
    }
    else cancelAnimationFrame(this.frame);
    this.preview.replaceWith(this.layer.canvas);
    const base = ctx(this.layer.canvas);
    const tiles = commit ? [...this.dirty.values()].map(({x,y,w,h}) => ({
      x,y,before:base.getImageData(x,y,w,h),after:ctx(this.preview).getImageData(x,y,w,h),
    })) : [];
    if (!commit) this.paintPreview(this.layer.id,this.layer.canvas,new Set([...this.dirty.values(),...this.pending]));
    for (const {mask} of this.dirty.values()) if (mask) mask.width=0;
    if (this.smudgeSample) this.smudgeSample.width=0;
    if (this.smudgeMask) this.smudgeMask.width=0;
    if (this.scratch) this.scratch.width=0;
    this.samples.clear();
    if (this.spec.kind==='smudge') {
      for (let index=tiles.length-1;index>=0;index--) {
        const {before,after}=tiles[index];
        if (before.data.every((value,i)=>value===after.data[i])) tiles.splice(index,1);
      }
    }
    this.dirty.clear();
    this.pending.clear();
    this.preview.width=0;
    if (!tiles.length) return;
    const apply = (key:'before'|'after') => {
      for (const tile of tiles) base.putImageData(tile[key],tile.x,tile.y);
      invalidate(this.layer.canvas);
    };
    apply('after');
    return {undo:()=>apply('before'),redo:()=>apply('after'),bytes:tiles.reduce((sum,tile)=>sum+tile.before.data.byteLength*2,0)};
  }
}

// Side-shading amount from the Pencil altitude: 0 above 45° (normal writing), 1 at 15° or flatter.
function penTilt(event:PointerEvent) {
  let altitude = (event as PointerEvent & {altitudeAngle?:number}).altitudeAngle;
  if (!Number.isFinite(altitude) || (altitude===Math.PI/2 && (event.tiltX || event.tiltY))) {
    if (!event.tiltX && !event.tiltY) return 0;
    const tx = Math.tan(event.tiltX*Math.PI/180), ty = Math.tan(event.tiltY*Math.PI/180);
    altitude = Math.atan(1/Math.hypot(tx,ty));
  }
  return clamp((45 - altitude!*180/Math.PI)/30,0,1);
}

type Position = {x:number;y:number};
export class Surface {
  private scale = 1;
  private offset:Position = {x:0,y:0};
  private bounds:DOMRect;
  private fitted = true;
  private angle = 0;
  private size:Dimensions = {width,height};
  private edit?:{id:number;pen:boolean;drag:Drag};
  private editStart?:EditStart;
  private tap?:{time:number;points:Map<number,Position>;eligible:boolean};
  private stroke?:{id:number;pen:boolean;paint:Stroke};
  private touches = new Map<number,Position>();
  private gesture?:{center:Position;distance:number;offset:Position;scale:number};
  private touchSequenceBlocked = false;

  constructor(private stage:HTMLElement, private paper:HTMLElement, private zoom:HTMLElement,
    private penOnly:()=>boolean, private target:()=>Layer|undefined, private settings:()=>Settings,
    private changed:(command:NonNullable<ReturnType<Stroke['finish']>>)=>void,
    private preview:PaintPreview, private undoTap:()=>void) {
    this.bounds = stage.getBoundingClientRect();
    new ResizeObserver(() => {
      const old = this.bounds;
      this.bounds = stage.getBoundingClientRect();
      if (this.fitted) this.fit();
      else {
        this.offset.x += (this.bounds.width-old.width)/2;
        this.offset.y += (this.bounds.height-old.height)/2;
        this.render();
      }
    }).observe(stage);
    // A resting palm can reach outside the drawing area onto the controls.
    const suppressPalm = (event:PointerEvent) => {
      if (event.pointerType !== 'touch' || !(this.stroke?.pen || this.edit?.pen) || stage.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('pointerdown',suppressPalm,true);
    document.addEventListener('click',suppressPalm,true);
    stage.addEventListener('pointerdown',event=>this.down(event));
    stage.addEventListener('pointermove',event=>this.move(event));
    stage.addEventListener('pointerup',event=>this.end(event,true));
    stage.addEventListener('pointercancel',event=>this.end(event,event.pointerType !== 'touch'));
    stage.addEventListener('lostpointercapture',event=>this.end(event,event.pointerType !== 'touch'));
    stage.addEventListener('contextmenu',event=>event.preventDefault());
    stage.addEventListener('wheel',event=>{
      event.preventDefault();
      if (this.stroke || this.edit || this.touches.size) return;
      const location = this.position(event);
      this.updateZoom(location,location,this.offset,this.scale,Math.exp(-event.deltaY*.002));
    },{passive:false});
    this.fit();
  }

  setSize(size:Dimensions) {
    this.size = size;
    this.paper.style.width = size.width+'px';
    this.paper.style.height = size.height+'px';
    this.angle = 0;
    this.fit();
  }
  setEdit(start?:EditStart) { this.settle(false); this.editStart = start; }
  rotateView() {
    this.settle(false);
    this.angle = (this.angle+Math.PI/2)%(Math.PI*2);
    this.fit();
  }
  private rotate({x,y}:Position,angle:number) {
    const c = Math.cos(angle), s = Math.sin(angle);
    return {x:x*c-y*s,y:x*s+y*c};
  }
  fit(reset = false) {
    if (reset) this.angle = 0;
    const {width,height} = this.size;
    const quarter = Math.abs(Math.sin(this.angle)) > .5;
    const w = quarter ? height : width, h = quarter ? width : height;
    const center = this.rotate({x:width/2,y:height/2},this.angle);
    this.bounds = this.stage.getBoundingClientRect();
    this.scale = Math.max(.05,Math.min((this.bounds.width-34)/w,(this.bounds.height-34)/h,1));
    this.offset = {x:this.bounds.width/2-center.x*this.scale,y:this.bounds.height/2-center.y*this.scale};
    this.fitted = true;
    this.render();
  }
  private render() {
    this.paper.style.transform = `translate(${this.offset.x}px,${this.offset.y}px) scale(${this.scale}) rotate(${this.angle}rad)`;
    this.zoom.textContent = Math.round(this.scale*100)+'%';
  }
  private position(event:{clientX:number;clientY:number}):Position {
    return {x:event.clientX-this.bounds.left,y:event.clientY-this.bounds.top};
  }
  private point(event:PointerEvent):Point {
    const {x,y} = this.position(event);
    const point = this.rotate({x:(x-this.offset.x)/this.scale,y:(y-this.offset.y)/this.scale},-this.angle);
    const pressure = event.pointerType === 'pen' && event.pressure > 0
      ? Math.pow(event.pressure,this.settings().pressure ?? 1) : .5;
    return {x:clamp(point.x,-160,this.size.width+160),y:clamp(point.y,-160,this.size.height+160),p:pressure,
      tilt:event.pointerType==='pen' ? penTilt(event) : 0,time:event.timeStamp};
  }
  private updateZoom(from:Position,to:Position,offset:Position,scale:number,factor:number) {
    this.scale = clamp(scale*factor,.06,6);
    const ratio = this.scale/scale;
    this.offset = {x:to.x-(from.x-offset.x)*ratio,y:to.y-(from.y-offset.y)*ratio};
    this.fitted = false;
    this.render();
  }
  private pair() {
    const [a,b] = this.touches.values();
    return {center:{x:(a.x+b.x)/2,y:(a.y+b.y)/2},distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))};
  }
  private down(event:PointerEvent) {
    if (event.button !== 0) return;
    this.bounds = this.stage.getBoundingClientRect();
    if (event.pointerType === 'touch') {
      if (this.stroke?.pen || this.edit?.pen) return;
      this.touches.set(event.pointerId,this.position(event));
      this.stage.setPointerCapture(event.pointerId);
      if (this.touches.size === 2) {
        if (this.stroke || this.edit) this.settle(false);
        this.tap = {time:performance.now(),points:new Map(this.touches),eligible:true};
        this.touchSequenceBlocked = true;
        this.gesture = {...this.pair(),offset:{...this.offset},scale:this.scale};
        return;
      }
      if (this.touches.size > 2 && this.tap) this.tap.eligible = false;
      if (this.touches.size > 1 || this.touchSequenceBlocked || this.penOnly()) return;
    } else if (event.pointerType === 'pen') {
      if (this.stroke?.pen || this.edit?.pen) return;
      if (this.stroke || this.edit) this.settle(false);
      this.tap = undefined;
      this.gesture = undefined;
      this.touchSequenceBlocked = this.touches.size > 0;
    } else if (this.stroke || this.edit || this.touches.size || this.penOnly()) return;
    const point = this.point(event);
    if (point.x<0 || point.x>=this.size.width || point.y<0 || point.y>=this.size.height) return;
    if (this.editStart) {
      const drag = this.editStart(point);
      if (drag) {
        this.stage.setPointerCapture(event.pointerId);
        this.edit = {id:event.pointerId,pen:event.pointerType==='pen',drag};
      }
      return;
    }
    const layer = this.target();
    if (!layer || (layer.alphaLock && brushSpec(this.settings().brush).kind==='erase')) return;
    this.stage.setPointerCapture(event.pointerId);
    this.stroke = {id:event.pointerId,pen:event.pointerType==='pen',paint:new Stroke(layer,this.settings(),point,this.preview)};
  }
  private move(event:PointerEvent) {
    if (event.pointerType === 'touch') {
      if (this.stroke?.pen || this.edit?.pen || !this.touches.has(event.pointerId)) return;
      const position = this.position(event);
      this.touches.set(event.pointerId,position);
      const original = this.tap?.points.get(event.pointerId);
      if (original && Math.hypot(position.x-original.x,position.y-original.y)>10) this.tap!.eligible = false;
      if (this.gesture) {
        const {center,distance} = this.pair();
        const start = this.gesture;
        this.updateZoom(start.center,center,start.offset,start.scale,distance/start.distance);
        return;
      }
    }
    if (this.edit?.id === event.pointerId) this.edit.drag.append(this.point(event));
    if (this.stroke?.id !== event.pointerId) return;
    const samples = event.getCoalescedEvents?.();
    for (const sample of samples?.length ? samples : [event]) this.stroke.paint.append(this.point(sample));
    if (event.pointerType==='pen') {
      const predicted = event.getPredictedEvents?.() ?? [];
      this.stroke.paint.predict(predicted.filter(sample=>sample.timeStamp>event.timeStamp).slice(0,8).map(sample=>this.point(sample)));
    }
  }
  private end(event:PointerEvent,commit:boolean) {
    if (this.edit?.id === event.pointerId) {
      if (event.type === 'pointerup') this.edit.drag.append(this.point(event));
      this.settle(event.type === 'pointerup');
    }
    if (this.stroke?.id === event.pointerId) {
      if (commit && event.type === 'pointerup' && (event.pointerType !== 'pen' || event.pressure > 0))
        this.stroke.paint.append(this.point(event),true);
      this.settle(commit);
    }
    if (this.touches.delete(event.pointerId)) {
      this.gesture = undefined;
      if (event.type !== 'pointerup' && this.tap) this.tap.eligible = false;
      if (!this.touches.size) {
        this.touchSequenceBlocked = false;
        const tap = this.tap;
        this.tap = undefined;
        if (tap?.eligible && performance.now()-tap.time<300) this.undoTap();
      }
      else if (this.touches.size >= 2 && !(this.stroke?.pen || this.edit?.pen))
        this.gesture = {...this.pair(),offset:{...this.offset},scale:this.scale};
    }
  }
  settle(commit = true) {
    const edit = this.edit;
    this.edit = undefined;
    edit?.drag.finish(commit);
    const stroke = this.stroke;
    this.stroke = undefined;
    const command = stroke?.paint.finish(commit);
    if (command) this.changed(command);

  }
}
