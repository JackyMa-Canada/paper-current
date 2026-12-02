import {ctx, makeCanvas, width, height, invalidate, type Layer, type Rect, type Dimensions} from './model';
export type Brush = 'Pencil'|'Ink'|'Soft Brush'|'Eraser'|'Smudge';
export type Settings = {brush:Brush;color:string;size:number;opacity:number;stability?:number;pressure?:number};
type Point = {x:number;y:number;p:number};
export type Drag = {append:(point:Point)=>void;finish:(commit:boolean)=>void};
type EditStart = (point:Point)=>Drag|undefined;
type PaintPreview = (id:string,canvas:HTMLCanvasElement,tiles:Iterable<Rect>)=>void;
const tileSize = 128;
const clamp = (value:number,min:number,max:number) => Math.min(max,Math.max(min,value));

function rgb(color:string):[number,number,number] {
  if (color.startsWith('#')) {
    const hex = Number.parseInt(color.slice(1),16);
    return [hex >> 16,(hex >> 8) & 255,hex & 255];
  }
  const [r,g,b] = color.slice(color.indexOf('(')+1,-1).split(',').map(Number);
  return [r,g,b];
}

function transparentColor(color:string) {
  return `rgba(${rgb(color).join(',')},0)`;
}

const transparentWhite = transparentColor('rgba(255,255,255,1)');

type StrokeTile = Rect & {mask?:HTMLCanvasElement;coverage?:ImageData};

class Stroke {
  private preview:HTMLCanvasElement;
  private smudgeSample?:HTMLCanvasElement;
  private smudgeMask?:HTMLCanvasElement;
  private previous:Point;
  private dirty = new Map<number,StrokeTile>();
  private pending = new Set<StrokeTile>();
  private frame = 0;
  private softDistance = 0;
  private softColor?:[number,number,number];

  constructor(private layer:Layer, private settings:Settings, point:Point, private paintPreview:PaintPreview) {
    const {width,height} = layer.canvas;
    this.preview = makeCanvas(width,height);
    this.previous = point;
    ctx(this.preview).drawImage(layer.canvas,0,0);
    this.preview.style.cssText = layer.canvas.style.cssText;
    layer.canvas.replaceWith(this.preview);
    if (settings.brush !== 'Smudge') {
      if (settings.brush === 'Soft Brush') this.softStamp(point);
      else this.stamp(point);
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
        this.pending.add(tile);
        tiles.push(tile);
      }
    }
    return {left,right,top,bottom,tiles};
  }

  private radius(p:number) {
    return this.settings.size * (this.settings.brush === 'Eraser' ? 1 : .28 + .72 * Math.sqrt(p)) / 2;
  }

  private stamp({x,y,p}:Point) {
    const {brush,color} = this.settings;
    const radius = this.radius(p);
    const bounds = this.tilesAt(x,y,radius);
    if (!bounds) return;
    const alpha = brush === 'Pencil' ? .15 + .42*p : 1;
    for (const tile of bounds.tiles) {
      const context = ctx(tile.mask ??= makeCanvas(tile.w,tile.h));
      const localX=x-tile.x, localY=y-tile.y;
      context.globalAlpha = alpha;
      context.fillStyle = color;
      context.beginPath();
      context.arc(localX,localY,radius,0,Math.PI*2);
      context.fill();
    }
  }

  private get softSpacing() { return Math.max(.4,this.settings.size*.14); }

  private softStamp({x,y,p}:Point) {
    const radius=this.radius(p);
    const bounds=this.tilesAt(x,y,radius);
    if (!bounds) return;
    const [red,green,blue]=this.softColor ??= rgb(this.settings.color);
    const flow=2.2+5.8*p;
    const peak=255*(1-Math.exp(-flow*this.softSpacing/this.settings.size));
    for (const tile of bounds.tiles) {
      const mask=ctx(tile.mask ??= makeCanvas(tile.w,tile.h));
      const data=(tile.coverage ??= mask.createImageData(tile.w,tile.h)).data;
      const left=Math.max(bounds.left,tile.x), right=Math.min(bounds.right,tile.x+tile.w);
      const top=Math.max(bounds.top,tile.y), bottom=Math.min(bounds.bottom,tile.y+tile.h);
      for (let py=top;py<bottom;py++) {
        const dy=((py+.5-y)/radius)**2;
        for (let px=left;px<right;px++) {
          const squared=((px+.5-x)/radius)**2+dy;
          if (squared>=1) continue;
          const t=Math.sqrt(squared);
          // A gently rounded center avoids visible dabs. The outer stops ease to zero alpha.
          const coverage=t<.45 ? 1-.27*(t/.45)**2 : t<.75 ? .73-(t-.45)*1.8 : (1-t)*.76;
          const alpha=Math.round(peak*coverage);
          const i=((py-tile.y)*tile.w+px-tile.x)*4;
          if (alpha<=data[i+3]) continue;
          data[i]=red;
          data[i+1]=green;
          data[i+2]=blue;
          data[i+3]=alpha;
        }
      }
    }
  }

  private appendSoft(start:Point,end:Point,distance:number) {
    // Keep dab spacing across input events, including coalesced samples.
    const spacing=this.softSpacing;
    for (let step=spacing-this.softDistance;step<=distance;step+=spacing) {
      const t=step/distance;
      this.softStamp({x:start.x+(end.x-start.x)*t,y:start.y+(end.y-start.y)*t,p:start.p+(end.p-start.p)*t});
    }
    this.softDistance=(this.softDistance+distance)%spacing;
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
    const flow=this.settings.opacity*(1-Math.exp(-5*distance/(radius+1)))*(.55+.45*p);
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
    const start = this.previous;
    const weight = final ? 1 : 1 - (this.settings.stability ?? 0)*.85;
    point = {x:start.x+(point.x-start.x)*weight,y:start.y+(point.y-start.y)*weight,p:start.p+(point.p-start.p)*weight};
    const distance = Math.hypot(point.x-start.x,point.y-start.y);
    if (distance < .015) return;
    if (this.settings.brush==='Soft Brush') {
      this.appendSoft(start,point,distance);
      this.previous=point;
      this.schedule();
      return;
    }
    const count = Math.ceil(distance / Math.max(.4,this.settings.size*.14));
    for (let i=1;i<=count;i++) {
      const t = i/count;
      const next={x:start.x+(point.x-start.x)*t,y:start.y+(point.y-start.y)*t,p:start.p+(point.p-start.p)*t};
      if (this.settings.brush==='Smudge') this.smudge(next,(point.x-start.x)/count,(point.y-start.y)/count);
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
    const preview = ctx(this.preview);
    for (const {x,y,w,h,mask,coverage} of this.pending) {
      if (!mask) continue;
      if (coverage) ctx(mask).putImageData(coverage,0,0);
      preview.globalCompositeOperation = 'source-over';
      preview.globalAlpha = 1;
      preview.clearRect(x,y,w,h);
      preview.drawImage(this.layer.canvas,x,y,w,h,x,y,w,h);
      preview.globalCompositeOperation = this.settings.brush === 'Eraser' ? 'destination-out' : this.layer.alphaLock ? 'source-atop' : 'source-over';
      preview.globalAlpha = this.settings.opacity;
      preview.drawImage(mask,x,y);
    }
    this.paintPreview(this.layer.id,this.preview,this.pending);
    this.pending.clear();
  }

  finish(commit:boolean) {
    if (commit) {
      if (this.settings.brush==='Soft Brush') this.softStamp(this.previous);
      this.draw();
    }
    else cancelAnimationFrame(this.frame);
    this.preview.replaceWith(this.layer.canvas);
    const base = ctx(this.layer.canvas);
    const tiles = commit ? [...this.dirty.values()].map(({x,y,w,h}) => ({
      x,y,before:base.getImageData(x,y,w,h),after:ctx(this.preview).getImageData(x,y,w,h),
    })) : [];
    if (!commit) this.paintPreview(this.layer.id,this.layer.canvas,this.dirty.values());
    for (const {mask} of this.dirty.values()) if (mask) mask.width=0;
    if (this.smudgeSample) this.smudgeSample.width=0;
    if (this.smudgeMask) this.smudgeMask.width=0;
    if (this.settings.brush==='Smudge') {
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
    return {x:clamp(point.x,-160,this.size.width+160),y:clamp(point.y,-160,this.size.height+160),p:pressure};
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
    if (!layer || (layer.alphaLock && this.settings().brush==='Eraser')) return;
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
