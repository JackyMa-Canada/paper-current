import {ctx, makeCanvas, invalidate, composite, type Layer, type Rect, type Drawing} from './model';
export type Point = {x:number;y:number};
export type Selection = {points:Point[];bounds:Rect};
export type Transform = {x:number;y:number;scale:number;angle:number;flipX:boolean;flipY:boolean};
export const neutral = ():Transform => ({x:0,y:0,scale:1,angle:0,flipX:false,flipY:false});
export const transformActive = (t:Transform) => !!(t.x || t.y || t.angle || t.scale!==1 || t.flipX || t.flipY);

export function selectionFrom(points:Point[],rectangle:boolean,size:Drawing):Selection|undefined {
  const clamped = points.map(({x,y})=>({x:Math.max(0,Math.min(size.width,x)),y:Math.max(0,Math.min(size.height,y))}));
  if (rectangle) {
    const [a,b] = clamped;
    clamped.splice(0,2,a,{x:b.x,y:a.y},b,{x:a.x,y:b.y});
  }
  let left=size.width,top=size.height,right=0,bottom=0;
  for (const {x,y} of clamped) {
    left=Math.min(left,x); top=Math.min(top,y);
    right=Math.max(right,x); bottom=Math.max(bottom,y);
  }
  const x=Math.floor(left), y=Math.floor(top);
  const w=Math.ceil(right)-x, h=Math.ceil(bottom)-y;
  if (w<2 || h<2 || clamped.length<3) return;
  return {points:clamped,bounds:{x,y,w,h}};
}
function path(context:CanvasRenderingContext2D,points:Point[],offsetX=0,offsetY=0) {
  context.beginPath();
  for (const {x,y} of points) context.lineTo(x-offsetX,y-offsetY);
  context.closePath();
}
export function extract(layer:Layer, selection:Selection) {
  const {x,y,w,h} = selection.bounds;
  const canvas = makeCanvas(w,h);
  const context = ctx(canvas);
  path(context,selection.points,x,y);
  context.clip();
  context.drawImage(layer.canvas,x,y,w,h,0,0,w,h);
  return canvas;
}
export function renderTransform(target:HTMLCanvasElement,layer:Layer,selection:Selection, fragment:HTMLCanvasElement,
  transform:Transform, copy=false) {
  const context = ctx(target);
  const {x,y,w,h} = selection.bounds;
  context.clearRect(0,0,target.width,target.height);
  if (!copy) {
    context.drawImage(layer.canvas,0,0);
    context.save();
    path(context,selection.points);
    context.clip();
    context.clearRect(x,y,w,h);
    context.restore();
  }
  context.save();
  context.translate(x+w/2+transform.x,y+h/2+transform.y);
  context.rotate(transform.angle*Math.PI/180);
  context.scale(transform.scale*(transform.flipX?-1:1),transform.scale*(transform.flipY?-1:1));
  context.drawImage(fragment,-w/2,-h/2);
  context.restore();
}
export function replacePixels(layer:Layer,result:HTMLCanvasElement,region:Rect={x:0,y:0,w:result.width,h:result.height}) {
  const {x,y,w,h} = region;
  const context = ctx(layer.canvas);
  const before = context.getImageData(x,y,w,h);
  const after = ctx(result).getImageData(x,y,w,h);
  const apply = (data:ImageData) => {
    context.putImageData(data,x,y);
    invalidate(layer.canvas);
  };
  apply(after);
  return {undo:()=>apply(before),redo:()=>apply(after),bytes:before.data.byteLength+after.data.byteLength};
}
export function boundsOfTransform(selection:Selection,t:Transform,drawing:Drawing):Rect {
  const {x,y,w,h} = selection.bounds;
  const radians=t.angle*Math.PI/180;
  const cos=Math.abs(Math.cos(radians)),sin=Math.abs(Math.sin(radians));
  const tw=(w*cos+h*sin)*t.scale/2, th=(w*sin+h*cos)*t.scale/2;
  const cx=x+w/2+t.x, cy=y+h/2+t.y;
  const left=Math.max(0,Math.floor(Math.min(x,cx-tw)-2));
  const top=Math.max(0,Math.floor(Math.min(y,cy-th)-2));
  const right=Math.min(drawing.width,Math.ceil(Math.max(x+w,cx+tw)+2));
  const bottom=Math.min(drawing.height,Math.ceil(Math.max(y+h,cy+th)+2));
  return {x:left,y:top,w:right-left,h:bottom-top};
}

export function sampleColor(drawing:Drawing, point:Point) {
  const {x,y} = {x:Math.floor(point.x),y:Math.floor(point.y)};
  const canvas = makeCanvas(1,1);
  // The compositor uses artwork coordinates, so offset each source by the sample.
  const sample = drawing.layers.map(layer=>{
    const tile = makeCanvas(1,1);
    ctx(tile).drawImage(layer.canvas,x,y,1,1,0,0,1,1);
    return {...layer,canvas:tile};
  });
  composite(sample,canvas);
  return '#'+Array.from(ctx(canvas).getImageData(0,0,1,1).data.slice(0,3),
    value=>value.toString(16).padStart(2,'0')).join('');
}

export function floodFill(drawing:Drawing,layer:Layer,point:Point,color:string,tolerance:number,reference:boolean) {
  const {width,height} = drawing;
  const x0=Math.floor(point.x), y0=Math.floor(point.y);
  const source = reference ? makeCanvas(width,height) : layer.canvas;
  if (reference) composite(drawing.layers,source);
  const pixels=ctx(source).getImageData(0,0,width,height).data;
  if (reference) source.width=0;
  const n=width*height, start=y0*width+x0;
  const seed=pixels.slice(start*4,start*4+4);
  const visited=new Uint8Array(n);
  const queue=new Int32Array(n);
  let head=0, tail=0, left=x0, top=y0, right=x0, bottom=y0;
  const enqueue=(index:number)=>{
    if (visited[index]) return;
    visited[index]=1;
    const p=index*4;
    if (Math.abs(pixels[p]-seed[0])>tolerance || Math.abs(pixels[p+1]-seed[1])>tolerance ||
        Math.abs(pixels[p+2]-seed[2])>tolerance || Math.abs(pixels[p+3]-seed[3])>tolerance) return;
    queue[tail++]=index;
  };
  enqueue(start);
  while (head<tail) {
    const index=queue[head++];
    const x=index%width,y=Math.floor(index/width);
    left=Math.min(left,x); right=Math.max(right,x);
    top=Math.min(top,y); bottom=Math.max(bottom,y);
    if (x>0) enqueue(index-1);
    if (x<width-1) enqueue(index+1);
    if (y>0) enqueue(index-width);
    if (y<height-1) enqueue(index+width);
  }
  const w=right-left+1,h=bottom-top+1;
  const mask=makeCanvas(w,h);
  const maskContext=ctx(mask);
  const bitmap=maskContext.createImageData(w,h);
  const rgb=Number.parseInt(color.slice(1),16);
  for (let i=0;i<tail;i++) {
    const index=queue[i];
    const p=((Math.floor(index/width)-top)*w+index%width-left)*4;
    bitmap.data[p]=rgb>>16;
    bitmap.data[p+1]=(rgb>>8)&255;
    bitmap.data[p+2]=rgb&255;
    bitmap.data[p+3]=255;
  }
  maskContext.putImageData(bitmap,0,0);
  const context=ctx(layer.canvas);
  const before=context.getImageData(left,top,w,h);
  context.save();
  context.globalCompositeOperation=layer.alphaLock?'source-atop':'source-over';
  context.drawImage(mask,left,top);
  context.restore();
  mask.width=0;
  const after=context.getImageData(left,top,w,h);
  invalidate(layer.canvas);
  const apply=(data:ImageData)=>{context.putImageData(data,left,top);invalidate(layer.canvas);};
  return {undo:()=>apply(before),redo:()=>apply(after),bytes:before.data.byteLength+after.data.byteLength};
}
