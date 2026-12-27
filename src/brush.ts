import {ctx, makeCanvas} from './model';

// A brush is data: a tip shape, an optional grain texture and dynamics. Stroke (surface.ts)
// turns a BrushSpec into stamps. See docs/brush-engine-design.md.
export type BrushSpec = {
  id:string; name:string; version:1;
  group?:string;                  // section in the brush library
  kind:'paint'|'erase'|'smudge';
  tip:{hardness:number;          // 1 = hard edge, 0 = airbrush falloff
       roundness:number;          // 1 = circle, smaller = flat nib
       angle:number;              // degrees
       followStroke:boolean};     // nib turns with the stroke direction
  grain:{texture:Texture;
         scale:number;            // texture zoom
         depth:number;            // 0 = no grain, 1 = only the peaks take paint
         anchored:boolean};       // true = fixed to the paper, false = moves with the tip
  stroke:{spacing:number;         // stamp distance as a fraction of brush size
          scatter:number;         // random offset, in brush widths
          rotationJitter:number;  // 0…1 of a full turn
          sizeJitter:number; flowJitter:number};
  // Size: multiplier = lerp(1, min + (1-min)·pressure, pressure) · (1 + speed·v) · (1 + tilt·t)
  size:{min:number; pressure:number; speed:number; tilt:number};
  // Flow: (base + pressure·p) · (1 + speed·v) · (1 + tilt·t).
  // mode 'stroke': flow is the density one pass reaches at the centre, whatever the spacing.
  // mode 'stamp': flow is the alpha of each stamp (crisp ink, smudge).
  flow:{mode:'stroke'|'stamp'; base:number; pressure:number; speed:number; tilt:number};
  solid:number;                   // heavy pressure fills the grain valleys (pencil)
  // Wet mixing: each stamp picks up `pickup` of the colour underneath, reloads `refill` of the
  // brush colour, then deposits the carried colour.
  // Smudge brushes use flow.base as their strength (1 = the original Smudge).
  wet?:{pickup:number; refill:number};
  defaults:{size:number; opacity:number};
};
export type Texture = 'none'|'paper'|'canvas'|'rough';

const base = (id:string, overrides:Partial<BrushSpec>):BrushSpec => ({
  id, name:id, version:1, kind:'paint',
  tip:{hardness:1,roundness:1,angle:0,followStroke:false},
  grain:{texture:'none',scale:1,depth:0,anchored:true},
  stroke:{spacing:.14,scatter:0,rotationJitter:0,sizeJitter:0,flowJitter:0},
  size:{min:.28,pressure:1,speed:0,tilt:0},
  flow:{mode:'stamp',base:1,pressure:0,speed:0,tilt:0},
  solid:0,
  defaults:{size:12,opacity:1},
  ...overrides,
});

type Tip = BrushSpec['tip'];
const tip = (hardness:number,roundness = 1,angle = 0,followStroke = false):Tip => ({hardness,roundness,angle,followStroke});
const stroke = (spacing:number,scatter = 0,rotationJitter = 0,sizeJitter = 0,flowJitter = 0) =>
  ({spacing,scatter,rotationJitter,sizeJitter,flowJitter});
const grain = (texture:Texture,depth:number,scale = 1,anchored = true) => ({texture,scale,depth,anchored});
const size = (min:number,pressure = 1,speed = 0,tilt = 0) => ({min,pressure,speed,tilt});
const flow = (mode:'stroke'|'stamp',base:number,pressure = 0,speed = 0,tilt = 0) => ({mode,base,pressure,speed,tilt});
const defaults = (size:number) => ({size,opacity:1});

// The built-in library. The ids of the five original brushes (Pencil, Ink, Soft Brush, Smudge,
// Eraser) never change: saved presets refer to them, and they render exactly as in stage 1.
export const builtInBrushes:BrushSpec[] = [
  // Sketching
  base('Pencil',{name:'HB Pencil',group:'Sketching',
    grain:grain('paper',1), size:size(.2,1,0,2.2), flow:flow('stroke',.25,.65,0,-.55),
    solid:.6, defaults:defaults(8)}),
  base('6B Pencil',{group:'Sketching',
    grain:grain('paper',1), size:size(.25,1,0,2.6), flow:flow('stroke',.45,.55,0,-.4),
    solid:.9, defaults:defaults(14)}),
  base('Mechanical Pencil',{group:'Sketching',
    grain:grain('paper',.9,.7), stroke:stroke(.1), size:size(.7,.5), flow:flow('stroke',.3,.5),
    solid:.4, defaults:defaults(4)}),
  base('Charcoal',{group:'Sketching',
    tip:tip(.8,.6), grain:grain('rough',1), stroke:stroke(.1,.08,1,.25,.3),
    size:size(.3,1,0,1.5), flow:flow('stroke',.35,.55), solid:.5, defaults:defaults(22)}),
  // Inking
  base('Ink',{group:'Inking',size:size(.15),defaults:defaults(15)}),
  base('Technical Pen',{group:'Inking',stroke:stroke(.08),size:size(1,0),defaults:defaults(6)}),
  base('Brush Pen',{group:'Inking',
    tip:tip(.95), stroke:stroke(.06), size:size(.08,1,-.6), defaults:defaults(22)}),
  base('Dry Ink',{group:'Inking',
    grain:grain('rough',.85), stroke:stroke(.1), size:size(.2), flow:flow('stroke',.6,.35,-.4),
    defaults:defaults(16)}),
  // Painting
  base('Soft Brush',{name:'Soft Airbrush',group:'Painting',
    tip:tip(0), flow:flow('stroke',.15,.4), defaults:defaults(46)}),
  base('Hard Airbrush',{group:'Painting',
    tip:tip(.7), size:size(.8,.3), flow:flow('stroke',.2,.45), defaults:defaults(30)}),
  base('Flat Brush',{group:'Painting',
    tip:tip(.85,.3,90,true), grain:grain('canvas',.35), stroke:stroke(.08), size:size(.35),
    flow:flow('stroke',.55,.4), defaults:defaults(30)}),
  base('Gouache',{group:'Painting',
    tip:tip(.6), grain:grain('canvas',.6), size:size(.45), flow:flow('stroke',.6,.35),
    wet:{pickup:.35,refill:.25}, defaults:defaults(32)}),
  base('Wet Watercolor',{group:'Painting',
    tip:tip(.2), grain:grain('paper',.3), size:size(.45), flow:flow('stroke',.45,.35),
    wet:{pickup:.55,refill:.06}, defaults:defaults(48)}),
  base('Marker',{group:'Painting',
    tip:tip(.9,.45,40), stroke:stroke(.05), size:size(1,0), flow:flow('stroke',.7), defaults:defaults(20)}),
  // Texture
  base('Spray',{group:'Texture',
    tip:tip(.6), stroke:stroke(.25,3,0,.8,.5), size:size(.5,.5), flow:flow('stamp',.6,.3),
    defaults:defaults(6)}),
  base('Stipple',{group:'Texture',
    stroke:stroke(1.5,1.5,0,.6), size:size(.4), defaults:defaults(6)}),
  base('Canvas Texture',{group:'Texture',
    tip:tip(.5), grain:grain('canvas',1,1.5), size:size(.5), flow:flow('stroke',.35,.5),
    defaults:defaults(60)}),
  // Blend and erase. Smudge pushes the pixels under the tip along the stroke (Stroke.smudge);
  // only its size settings and flow.base apply.
  base('Smudge',{group:'Blend & Erase',kind:'smudge',tip:tip(0),defaults:defaults(42)}),
  base('Soft Blend',{group:'Blend & Erase',kind:'smudge',tip:tip(0),flow:flow('stamp',.45),defaults:defaults(60)}),
  base('Eraser',{name:'Hard Eraser',group:'Blend & Erase',kind:'erase',size:size(1,0),defaults:defaults(32)}),
  base('Soft Eraser',{group:'Blend & Erase',kind:'erase',
    tip:tip(0), size:size(1,0), flow:flow('stroke',.2,.4), defaults:defaults(60)}),
];

const registry = new Map(builtInBrushes.map(spec=>[spec.id,spec]));
export function brushSpec(id:string):BrushSpec { return registry.get(id) ?? builtInBrushes[0]; }
export function isBrush(id:unknown):id is string { return typeof id === 'string' && registry.has(id); }
export function registerBrush(spec:BrushSpec) { registry.set(spec.id,spec); }

export const clamp = (value:number,min:number,max:number) => Math.min(max,Math.max(min,value));

// Tip falloff. Hardness h keeps full strength out to h of the radius, then eases out with (1-t²)².
export const softFalloff = (t:number) => t >= 1 ? 0 : (1-t*t)**2;
export function tipProfile(hardness:number) {
  if (hardness >= 1) return (t:number) => t < 1 ? 1 : 0;
  return (t:number) => t >= 1 ? 0 : t <= hardness ? 1 : softFalloff((t-hardness)/(1-hardness));
}
export const softStops = [0,.25,.5,.75,1];

// Per-stamp alpha so one pass builds up to `flow` at the stroke centre, whatever the spacing.
// Stamps combine as 1-Π(1-a·g), so a = -ln(1-flow)/Σg.
export function stampAlpha(flow:number,radius:number,spacing:number,profile:(t:number)=>number) {
  let coverage = 0;
  for (let k = -Math.floor(radius/spacing); k*spacing < radius; k++) coverage += profile(Math.abs(k*spacing)/radius);
  return clamp(-Math.log(1-clamp(flow,0,.98))/Math.max(1,coverage),0,1);
}

export function parseColor(color:string):[number,number,number,number] {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(color.trim())?.[1];
  const fn = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(color.trim());
  if (hex && hex.length !== 5 && hex.length !== 7) {
    const full = hex.length <= 4 ? [...hex].map(c=>c+c).join('') : hex;
    const [r,g,b,a] = [0,2,4,6].map(i=>i < full.length ? parseInt(full.slice(i,i+2),16) : 255);
    return [r,g,b,a/255];
  }
  if (fn) {
    const a = fn[4] === undefined ? 1 : fn[4].endsWith('%') ? parseFloat(fn[4])/100 : parseFloat(fn[4]);
    return [+fn[1],+fn[2],+fn[3],clamp(a,0,1)];
  }
  return [0,0,0,0];
}
// Canvas gradients interpolate unpremultiplied colours, so fading to 'transparent'
// (black at alpha 0) drags every colour towards grey. Fade the same colour's alpha instead.
export function fadeColor(color:string,factor:number) {
  const [r,g,b,a] = parseColor(color);
  return `rgba(${r},${g},${b},${+(a*factor).toFixed(4)})`;
}

// Grain textures: tileable, fixed-seed alpha maps, generated once.
export const grainSize = 128;
const textures = new Map<Texture,HTMLCanvasElement>();
function valueNoise(seed:number) {
  const random = () => ((seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0) >>> 0) / 4294967296;
  return (cells:number) => {
    const grid = Array.from({length:cells*cells},random);
    const at = (x:number,y:number) => grid[((y+cells)%cells)*cells + (x+cells)%cells];
    const smooth = (t:number) => t*t*(3-2*t);
    return (x:number,y:number) => {
      const fx = x/grainSize*cells, fy = y/grainSize*cells, ix = Math.floor(fx), iy = Math.floor(fy);
      const u = smooth(fx-ix), v = smooth(fy-iy);
      return (at(ix,iy)*(1-u)+at(ix+1,iy)*u)*(1-v) + (at(ix,iy+1)*(1-u)+at(ix+1,iy+1)*u)*v;
    };
  };
}
const generators:Record<Exclude<Texture,'none'>,()=>(x:number,y:number)=>number> = {
  // Paper: peaks take graphite first; valleys fill only with pressure or repeated strokes.
  paper:() => {
    const octave = valueNoise(0x9e3779b9);
    const coarse = octave(32), fine = octave(64), finest = octave(128);
    return (x,y) => clamp((coarse(x,y)*.25 + fine(x,y)*.35 + finest(x,y)*.4 - .2)*1.8,.15,1);
  },
  // Canvas: a plain weave. Threads wobble, vary in thickness and blend smoothly where they
  // cross, so it reads as cloth rather than a grid of bricks.
  canvas:() => {
    const octave = valueNoise(0x1234567);
    const wobble = octave(16), fine = octave(64), slub = octave(8);
    const threads = 16, period = grainSize/threads;
    const thickness = (index:number,salt:number) => {
      let h = Math.imul(((index%threads)+threads)%threads ^ salt, 0x9e3779b1);
      h ^= h >>> 15;
      return .7 + .45*((h >>> 0) % 1000)/1000;
    };
    const profile = (t:number) => Math.sin(Math.PI*(t-Math.floor(t)))**.6;  // 0 between threads
    return (x,y) => {
      const u = x/period + (wobble(x,y)-.5)*.6, v = y/period + (wobble(y+37,x+11)-.5)*.6;
      const warp = profile(u)*thickness(Math.floor(u),1), weft = profile(v)*thickness(Math.floor(v),2);
      const over = .5 + .5*Math.tanh(3*Math.sin(Math.PI*u)*Math.sin(Math.PI*v));  // which thread is on top
      const thread = warp*over + weft*(1-over);
      return clamp(.18 + .72*thread + .25*(fine(x,y)-.5) + .3*(slub(x,y)-.5),.06,1);
    };
  },
  // Rough: coarse, high-contrast tooth for charcoal and dry media.
  rough:() => {
    const octave = valueNoise(0xdeadbeef);
    const coarse = octave(16), fine = octave(64);
    return (x,y) => clamp(((coarse(x,y)*.55 + fine(x,y)*.45) - .35)*2.6,.05,1);
  },
};
export function grainTexture(texture:Texture) {
  if (texture === 'none') return undefined;
  let canvas = textures.get(texture);
  if (!canvas) {
    const value = generators[texture]();
    canvas = makeCanvas(grainSize,grainSize);
    const image = ctx(canvas).createImageData(grainSize,grainSize);
    for (let y=0;y<grainSize;y++) for (let x=0;x<grainSize;x++) {
      const i = (y*grainSize+x)*4;
      image.data.fill(255,i,i+3);
      image.data[i+3] = 255*value(x,y);
    }
    ctx(canvas).putImageData(image,0,0);
    textures.set(texture,canvas);
  }
  return canvas;
}
// The grain tinted with the brush colour, at the brush's grain depth.
export function tintedGrain(spec:BrushSpec,color:string) {
  const texture = grainTexture(spec.grain.texture);
  if (!texture || spec.grain.depth <= 0) return undefined;
  const tinted = makeCanvas(grainSize,grainSize);
  const context = ctx(tinted);
  if (spec.grain.depth >= 1) {
    context.drawImage(texture,0,0);
    context.globalCompositeOperation = 'source-in';
    context.fillStyle = color;
    context.fillRect(0,0,grainSize,grainSize);
  } else {
    const [r,g,b,a] = parseColor(color);
    const image = ctx(texture).getImageData(0,0,grainSize,grainSize);
    for (let i=0;i<image.data.length;i+=4) {
      image.data[i]=r; image.data[i+1]=g; image.data[i+2]=b;
      image.data[i+3] = a*255*(1 - spec.grain.depth*(1 - image.data[i+3]/255));
    }
    context.putImageData(image,0,0);
  }
  return context.createPattern(tinted,'repeat')!;
}
