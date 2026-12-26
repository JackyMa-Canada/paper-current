import {ctx, makeCanvas} from './model';

// A brush is data: a tip shape, an optional grain texture and dynamics. Stroke (surface.ts)
// turns a BrushSpec into stamps. See docs/brush-engine-design.md.
export type BrushSpec = {
  id:string; name:string; version:1;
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
  // Size: multiplier = lerp(1, min + (1-min)·√pressure, pressure) · (1 + speed·v) · (1 + tilt·t)
  size:{min:number; pressure:number; speed:number; tilt:number};
  // Flow: (base + pressure·p) · (1 + speed·v) · (1 + tilt·t).
  // mode 'stroke': flow is the density one pass reaches at the centre, whatever the spacing.
  // mode 'stamp': flow is the alpha of each stamp (crisp ink, smudge).
  flow:{mode:'stroke'|'stamp'; base:number; pressure:number; speed:number; tilt:number};
  solid:number;                   // heavy pressure fills the grain valleys (pencil)
  // Wet mixing: each stamp deposits the carried colour, then picks up `pickup` of the colour
  // underneath and reloads `refill` of the brush colour.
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

// The five original brushes, reproduced on the engine (stage 1 look).
export const builtInBrushes:BrushSpec[] = [
  base('Pencil',{
    grain:{texture:'paper',scale:1,depth:1,anchored:true},
    size:{min:.28,pressure:1,speed:0,tilt:2.2},
    flow:{mode:'stroke',base:.25,pressure:.65,speed:0,tilt:-.55},
    solid:.6, defaults:{size:8,opacity:1},
  }),
  base('Ink',{defaults:{size:15,opacity:1}}),
  base('Soft Brush',{
    tip:{hardness:0,roundness:1,angle:0,followStroke:false},
    flow:{mode:'stroke',base:.15,pressure:.4,speed:0,tilt:0},
    defaults:{size:46,opacity:1},
  }),
  // Smudge pushes the pixels under the tip along the stroke (Stroke.smudge); only its size
  // settings apply. Its strength comes from opacity and pressure.
  base('Smudge',{kind:'smudge',tip:{hardness:0,roundness:1,angle:0,followStroke:false},defaults:{size:42,opacity:1}}),
  base('Eraser',{kind:'erase',size:{min:1,pressure:0,speed:0,tilt:0},defaults:{size:32,opacity:1}}),
];

const registry = new Map(builtInBrushes.map(spec=>[spec.id,spec]));
export function brushSpec(id:string):BrushSpec { return registry.get(id) ?? builtInBrushes[0]; }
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
  // Canvas: a woven cross-hatch with a little noise.
  canvas:() => {
    const noise = valueNoise(0x1234567)(64);
    const period = grainSize/16;
    return (x,y) => {
      const warp = Math.sin(x/period*Math.PI*2), weft = Math.sin(y/period*Math.PI*2);
      const thread = (Math.floor(x/period)+Math.floor(y/period))%2 ? Math.abs(warp) : Math.abs(weft);
      return clamp(.25 + .6*thread + .3*(noise(x,y)-.5),.1,1);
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
