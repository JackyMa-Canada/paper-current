export const width = 1600;
export const height = 1200;
export const maxLayers = 12;
export type Dimensions = {width:number;height:number};
export const defaultDimensions = {width,height};
export const blendModes = ['source-over','multiply','screen','overlay','darken','lighten'] as const;
export type Blend = typeof blendModes[number];
export function validDimensions(w:unknown,h:unknown):boolean {
  return typeof w === 'number' && typeof h === 'number' && Number.isInteger(w) && Number.isInteger(h) &&
    w >= 64 && h >= 64 && w <= 4096 && h <= 4096 && w*h <= 9_000_000;
}
export const layerLimit = (size:Dimensions) => Math.min(maxLayers,Math.floor(90_000_000/(size.width*size.height)));
export type Layer = {id:string; name:string; visible:boolean; opacity:number; alphaLock?:boolean; clipped?:boolean; blend?:Blend; group?:string; canvas:HTMLCanvasElement};
export type Drawing = Dimensions & {id:string; name:string; active:string; layers:Layer[]};
type LayerInfo = Omit<Layer,'canvas'>;
type Stored = Omit<Drawing,'layers'|'width'|'height'> & Partial<Dimensions> & {updated:number; layers:(LayerInfo & {png:Blob})[]};

export function makeCanvas(w=width,h=height) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}
export const ctx = (canvas:HTMLCanvasElement) => canvas.getContext('2d')!;
export const makeLayer = (name:string,size:Dimensions=defaultDimensions):Layer => ({
  id:crypto.randomUUID(), name, visible:true, opacity:1, canvas:makeCanvas(size.width,size.height),
});
export function makeDrawing(size:Dimensions=defaultDimensions):Drawing {
  const layer = makeLayer('Layer 1',size);
  return {...size,id:crypto.randomUUID(), name:'Untitled drawing', active:layer.id, layers:[layer]};
}
export function png(canvas:HTMLCanvasElement):Promise<Blob> {
  return new Promise((resolve,reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed.')), 'image/png'));
}
async function decode(blob:Blob,size:Dimensions) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (img.naturalWidth !== size.width || img.naturalHeight !== size.height) throw new Error('Unexpected layer dimensions.');
    const canvas = makeCanvas(size.width,size.height);
    ctx(canvas).drawImage(img,0,0);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}
const encodings = new WeakMap<HTMLCanvasElement,Promise<Blob>>();
export function invalidate(canvas:HTMLCanvasElement) { encodings.delete(canvas); }
function encode(canvas:HTMLCanvasElement) {
  let result = encodings.get(canvas);
  if (!result) {
    result = png(canvas);
    encodings.set(canvas,result);
    void result.catch(() => { if (encodings.get(canvas) === result) invalidate(canvas); });
  }
  return result;
}
export async function snapshot(drawing:Drawing):Promise<Stored> {
  const {id,name,active,width,height} = drawing;
  const updated = Date.now();
  const layers = await Promise.all(drawing.layers.map(async ({canvas,...info}) => ({...info,png:await encode(canvas)})));
  return {id,name,active,width,height,updated,layers};
}
export async function restore(stored:Stored):Promise<Drawing> {
  const size = {width:stored.width ?? width,height:stored.height ?? height};
  const layers:Layer[] = [];
  for (const {png,...info} of stored.layers) {
    const canvas = await decode(png,size);
    encodings.set(canvas,Promise.resolve(png));
    layers.push({...info,canvas});
  }
  return {...size,id:stored.id,name:stored.name,active:stored.active,layers};
}
let database:Promise<IDBDatabase>|undefined;
function db() {
  database ??= new Promise((resolve,reject) => {
    const request = indexedDB.open('paper-current',1);
    request.onupgradeneeded = () => request.result.createObjectStore('drawings',{keyPath:'id'}).createIndex('updated','updated');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}
export async function store(drawing:Stored) {
  const database = await db();
  await new Promise<void>((resolve,reject) => {
    const tx = database.transaction('drawings','readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore('drawings').put(drawing);
  });
}
export async function load(id:string) {
  const database = await db();
  const stored = await new Promise<Stored>((resolve,reject) => {
    const request = database.transaction('drawings').objectStore('drawings').get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return stored ? restore(stored) : undefined;
}
export async function list() {
  const database = await db();
  return new Promise<Pick<Stored,'id'|'name'|'updated'>[]>((resolve,reject) => {
    const entries:Pick<Stored,'id'|'name'|'updated'>[] = [];
    const request = database.transaction('drawings').objectStore('drawings').index('updated').openCursor(null,'prev');
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve(entries);
      const {id,name,updated} = cursor.value as Stored;
      entries.push({id,name,updated});
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

function dataURL(blob:Blob):Promise<string> {
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
export async function backup(drawing:Drawing) {
  const saved = await snapshot(drawing);
  const layers = await Promise.all(saved.layers.map(async layer => ({...layer,png:await dataURL(layer.png)})));
  return new Blob([JSON.stringify({
    format:'paper-current',version:2,width:drawing.width,height:drawing.height,name:saved.name,active:saved.active,layers,
  })],{type:'application/json'});
}
const validName = (name:unknown):name is string => typeof name === 'string' && name.trim().length > 0 && name.length <= 80;
export async function importBackup(file:File):Promise<Drawing> {
  if (file.size > 145 * 1024 * 1024) throw new Error('This backup exceeds 145 MB.');
  const value = JSON.parse(await file.text());
  if (!value || value.format !== 'paper-current' || ![1,2].includes(value.version) || !validDimensions(value.width,value.height) || !validName(value.name) || !Array.isArray(value.layers) ||
      value.layers.length < 1 || value.layers.length > layerLimit(value)) throw new Error('Choose a valid Paper Current backup.');
  const ids = new Set<string>();
  const layers:Stored['layers'] = [];
  for (const layer of value.layers) {
    if (!layer || typeof layer.id !== 'string' || layer.id.length > 80 || ids.has(layer.id) ||
        !validName(layer.name) || typeof layer.visible !== 'boolean' || !Number.isFinite(layer.opacity) ||
        layer.opacity < 0 || layer.opacity > 1 || typeof layer.png !== 'string' ||
        !layer.png.startsWith('data:image/png;base64,')) throw new Error('The backup contains an invalid layer.');
    ids.add(layer.id);
    const bytes = Uint8Array.from(atob(layer.png.slice(22)), character => character.charCodeAt(0));
    const header = new DataView(bytes.buffer);
    if (bytes.length < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(12) !== 0x49484452 ||
        header.getUint32(16) !== value.width || header.getUint32(20) !== value.height) throw new Error('The backup contains an invalid PNG.');
    layers.push({id:layer.id,name:layer.name,visible:layer.visible,opacity:layer.opacity,
      alphaLock:layer.alphaLock===true,clipped:layer.clipped===true,
      blend:blendModes.includes(layer.blend)?layer.blend:undefined,group:validName(layer.group)?layer.group:undefined,png:new Blob([bytes],{type:'image/png'})});
  }
  return restore({width:value.width,height:value.height,id:crypto.randomUUID(), name:value.name, active:ids.has(value.active) ? value.active : layers.at(-1)!.id,
    updated:Date.now(),layers});
}
export function flatten(drawing:Drawing) {
  const canvas = makeCanvas(drawing.width,drawing.height);
  composite(drawing.layers,canvas);
  return png(canvas).finally(()=>{canvas.width=0;});
}

export type Rect = {x:number;y:number;w:number;h:number};
export function composite(layers:Layer[],canvas:HTMLCanvasElement,
  region:Rect={x:0,y:0,w:canvas.width,h:canvas.height}, white=true,
  preview?:{id:string;canvas:HTMLCanvasElement}) {
  const {x,y,w,h} = region;
  const output = ctx(canvas);
  output.globalAlpha = 1;
  output.globalCompositeOperation = 'source-over';
  output.clearRect(x,y,w,h);
  if (white) {
    output.fillStyle = '#fff';
    output.fillRect(x,y,w,h);
  }
  let base:Layer|undefined;
  let scratch:HTMLCanvasElement|undefined;
  const image = (layer:Layer) => preview?.id===layer.id ? preview.canvas : layer.canvas;
  for (const layer of layers) {
    if (!layer.clipped) base = layer;
    if (!layer.visible || !layer.opacity) continue;
    output.globalCompositeOperation = layer.blend ?? 'source-over';
    output.globalAlpha = layer.opacity;
    if (layer.clipped) {
      if (!base?.visible || !base.opacity) continue;
      scratch ??= makeCanvas(w,h);
      const mask = ctx(scratch);
      mask.globalAlpha = 1;
      mask.globalCompositeOperation = 'source-over';
      mask.clearRect(0,0,w,h);
      mask.drawImage(image(layer),x,y,w,h,0,0,w,h);
      mask.globalAlpha = base.opacity;
      mask.globalCompositeOperation = 'destination-in';
      mask.drawImage(image(base),x,y,w,h,0,0,w,h);
      output.drawImage(scratch,x,y);
    } else {
      output.drawImage(image(layer),x,y,w,h,x,y,w,h);
    }
  }
  if (scratch) scratch.width = 0;
}
