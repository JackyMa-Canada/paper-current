import './style.css';
import {backup, flatten, importBackup, list, load, makeDrawing, makeLayer, makeCanvas, ctx, composite, blendModes, layerLimit, validDimensions, snapshot, store, width, height, type Drawing, type Layer, type Rect} from './model';
import {History} from './history';
import {Surface, type Brush} from './surface';
import {Editor, type EditorTool} from './editor';
import {builtInBrushes, brushSpec, isBrush} from './brush';

const get = <T extends HTMLElement = HTMLElement>(id:string) => document.getElementById(id) as T;
const input = (id:string) => get<HTMLInputElement>(id);
const button = (id:string) => get<HTMLButtonElement>(id);
const paper = get('paper');
const status = get('save');
const dialog = get<HTMLDialogElement>('dialog');
const content = get('dialog-content');
let drawing:Drawing | undefined;
let history = new History();
let busy = false;
let revision = 0;
let pending = false;
let saveTimer = 0;
let writes:Promise<void> = Promise.resolve();
let noticeTimer = 0;
let brush:Brush = 'Pencil';
const sizes:Record<Brush,number> = {};
const sizeFor = (id:Brush) => sizes[id] ?? brushSpec(id).defaults.size;
const icons:Record<Brush,string> = {
  Pencil:'M4 20l4.5-1 11-11-3.5-3.5-11 11L4 20Zm10-13.5 3.5 3.5M5 15.5l3.5 3.5',
  Ink:'M12 3c-2 4-6 8-6 12a6 6 0 0 0 12 0c0-4-4-8-6-12Zm-2 14c.4 1 1.2 1.5 2 1.5',
  'Soft Brush':'M8 16c1-1 3-2 4-1s1 3-1 4c-2 1-5 1-7 1 2-1 2-3 4-4Zm3.5-1.5 6-9.5c1.5-2 4 0 2.5 1.5l-7.5 9',
  Smudge:'M5 16c4-8 7 5 11-3 1-2 2-3 4-3M4 20c6-6 9 2 13-4M7 10l6-6 3 3-5 5',
  Eraser:'M7 19 3.5 15.5a2 2 0 0 1 0-2.8l8.7-8.2a2 2 0 0 1 2.8 0l4.5 4.3a2 2 0 0 1 0 2.8L12 19H7Zm1-10 8 7m-4 3h9',
};
// Brushes without their own icon use their library section's.
const groupIcons:Record<string,string> = {
  Sketching:icons.Pencil,
  Inking:'M12 3l5 7-5 11-5-11 5-7Zm0 7v5',
  Painting:icons['Soft Brush'],
  Texture:[[6,6],[12,5],[18,7],[9,11.5],[15,12],[6,17],[12,18],[18,17]].map(([x,y])=>`M${x-1} ${y}a1 1 0 1 0 2 0a1 1 0 1 0-2 0`).join(''),
};
function iconFor(id:Brush) {
  const spec = brushSpec(id);
  return icons[id] ?? (spec.kind==='erase' ? icons.Eraser : spec.kind==='smudge' ? icons.Smudge : groupIcons[spec.group ?? ''] ?? icons.Ink);
}

function notice(message:string) {
  clearTimeout(noticeTimer);
  get('notice').hidden = false;
  get('notice').textContent = message;
  noticeTimer = window.setTimeout(()=>get('notice').hidden = true,5500);
}
function fail(error:unknown) {
  console.error(error);
  notice(error instanceof Error ? error.message : 'Something went wrong.');
}
function makeButton(label:string,action:()=>void) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.onclick = action;
  return node;
}
function selected() { return drawing?.layers.find(layer=>layer.id===drawing?.active); }
const needsComposite = () => !!drawing?.layers.some(layer=>layer.clipped || (layer.blend && layer.blend!=='source-over'));
const collapsedGroups = new Set<string>();
let flatView:HTMLCanvasElement|undefined;
function display(layer:Layer) {
  layer.canvas.style.opacity = String(layer.opacity);
  layer.canvas.style.display = layer.visible && !needsComposite() ? '' : 'none';
}
function refreshComposite() {
  if (!drawing || !needsComposite()) {
    flatView?.remove();
    if (flatView) flatView.width=0;
    flatView=undefined;
    return;
  }
  if (!flatView || flatView.width!==drawing.width || flatView.height!==drawing.height) {
    if (flatView) flatView.width=0;
    flatView=makeCanvas(drawing.width,drawing.height);
    flatView.classList.add('layer-composite');
  }
  composite(drawing.layers,flatView);
  paper.append(flatView);
}
function strokePreview(id:string,canvas:HTMLCanvasElement,tiles:Iterable<Rect>) {
  if (!drawing || !flatView) return;
  const preview={id,canvas};
  for (const tile of tiles) composite(drawing.layers,flatView,tile,true,preview);
}
const availableTarget = () => busy || dialog.open || !selected()?.visible ? undefined : selected();
const surface = new Surface(get('stage'),paper,get('zoom'),()=>input('pencil-only').checked,
  availableTarget,()=>({brush,color:input('color').value,size:input('size').valueAsNumber,
    opacity:input('opacity').valueAsNumber/100,stability:input('stability').valueAsNumber/100,
    pressure:input('pressure').valueAsNumber/100}),
  command=>rememberPixels(command,false),strokePreview,()=>navigateHistory('undo'));

const editor = new Editor(paper,{
  drawing:()=>busy || dialog.open ? undefined : drawing,
  target:availableTarget,
  color:()=>input('color').value,
  setColor:color=>{input('color').value=color;switchEditor();},
  fillSettings:()=>({tolerance:input('tolerance').valueAsNumber,reference:input('fill-reference').checked}),
  editPixels:rememberPixels,copy:addSelectionLayer,compositeNeeded:needsComposite,controls:transformControls,notice,
});
function rememberPixels(command:Parameters<History['push']>[0],redraw=true) {
  history.push(command);
  historyButtons();
  changed();
  if (redraw) refreshComposite();
}
function switchEditor(tool?:EditorTool) {
  surface.setEdit();
  editor.switch(tool);
  surface.setEdit(tool ? point=>editor.begin(point) : undefined);
  for (const id of ['lasso','rectangle','sample','fill']) button(id).setAttribute('aria-pressed',String(id===tool));
  get('fill-settings').hidden=tool!=='fill';
  if (tool==='fill' && get('inspector').hidden && !compact.matches) inspector(true);
  markBrush();
}
function markBrush() {
  for (const node of document.querySelectorAll<HTMLButtonElement>('button[data-brush]'))
    node.setAttribute('aria-pressed',String(node.dataset.brush===brush));
  // The toolbar's only brush button: shows the current brush, lit while painting.
  const name = brushSpec(brush).name;
  brushToggle.title = `${name} · tap for the brush library`;
  brushToggle.setAttribute('aria-label',`Brush: ${name}. Open brush library`);
  brushToggle.setAttribute('aria-pressed',String(!editor.tool));
  brushToggle.querySelector('path')!.setAttribute('d',iconFor(brush));
  brushToggle.querySelector('span')!.textContent = name;
}
for (const id of ['lasso','rectangle','sample','fill'] as const) {
  button(id).onclick=()=>switchEditor(editor.tool===id ? undefined : id);
}
function transformControls() {
  get('selection-tools').hidden=!editor.selection;
  const transform=editor.transform;
  input('transform-scale').value=String(Math.round(transform.scale*100));
  input('transform-angle').value=String(transform.angle);
  get('scale-value').textContent=input('transform-scale').value+'%';
  get('angle-value').textContent=transform.angle+'°';
  button('flip-x').setAttribute('aria-pressed',String(transform.flipX));
  button('flip-y').setAttribute('aria-pressed',String(transform.flipY));
  button('copy-selection').disabled=!drawing || drawing.layers.length>=layerLimit(drawing);
}
input('transform-scale').oninput=()=>editor.adjust({scale:input('transform-scale').valueAsNumber/100});
input('transform-angle').oninput=()=>editor.adjust({angle:input('transform-angle').valueAsNumber});
button('flip-x').onclick=()=>editor.adjust({flipX:!editor.transform.flipX});
button('flip-y').onclick=()=>editor.adjust({flipY:!editor.transform.flipY});
button('apply-selection').onclick=()=>editor.apply(false);
button('copy-selection').onclick=()=>editor.apply(true);
button('cancel-selection').onclick=()=>editor.cancel();
button('rotate-view').onclick=()=>surface.rotateView();
input('tolerance').oninput=()=>{get('tolerance-value').textContent=input('tolerance').value;};
function addSelectionLayer(canvas:HTMLCanvasElement) {
  if (!drawing || drawing.layers.length>=layerLimit(drawing)) { canvas.width=0;return; }
  editLayers(()=>{
    const index=drawing!.layers.findIndex(layer=>layer.id===drawing!.active);
    const layer={id:crypto.randomUUID(),name:'Selection copy',visible:true,opacity:1,canvas};
    drawing!.layers.splice(index+1,0,layer);
    drawing!.active=layer.id;
  },canvas.width*canvas.height*4);
}

function changed(delay = 300) {
  revision++;
  pending = true;
  status.textContent = 'Saving…';
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(()=>void flush().catch(()=>{}),delay);
}
function flush() {
  clearTimeout(saveTimer);
  if (!drawing || !pending) return writes;
  pending = false;
  const version = revision;
  const data = snapshot(drawing);
  void data.catch(()=>{});
  writes = writes.catch(()=>{}).then(async()=>{
    await store(await data);
    if (version === revision) status.textContent = 'Saved on this device';
  }).catch(error=>{
    if (version === revision) {
      pending = true;
      status.textContent = 'Save failed · tap to retry';
      notice('Local save failed. Export an editable backup to keep a copy.');
    }
    throw error;
  });
  return writes;
}
status.onclick = ()=>void flush().catch(()=>{});
function backgroundSave() {
  if (layerOpacityStart) finishLayerOpacity();
  surface.settle();
  void flush().catch(()=>{});
}
document.addEventListener('visibilitychange',()=>{if (document.hidden) backgroundSave();});
window.addEventListener('pagehide',backgroundSave);

function historyButtons() {
  button('undo').disabled = !history.canUndo;
  button('redo').disabled = !history.canRedo;
}
function render() {
  if (!drawing) return;
  const {layers,active,name} = drawing;
  button('title').textContent = name;
  paper.replaceChildren(...layers.map(layer=>{display(layer);return layer.canvas;}));
  get('dimensions').textContent=`${drawing.width} × ${drawing.height} px`;
  refreshComposite();
  const layerList = get('layer-list');
  const shownGroups=new Set<string>();
  layerList.replaceChildren(...[...layers].reverse().flatMap(layer=>{
    const nodes:HTMLLIElement[]=[];
    if (layer.group && !shownGroups.has(layer.group)) {
      const group=layer.group;
      shownGroups.add(group);
      const heading=document.createElement('li');
      heading.className='group-heading';
      const toggle=makeButton(group,()=>{
        if (collapsedGroups.has(group)) collapsedGroups.delete(group);
        else collapsedGroups.add(group);
        editor.cancel();
        render();
      });
      toggle.setAttribute('aria-expanded',String(!collapsedGroups.has(group)));
      heading.append(toggle);
      nodes.push(heading);
    }
    if (layer.group && collapsedGroups.has(layer.group) && layer.id!==active) return nodes;
    const item = document.createElement('li');
    const select = makeButton(layer.name,()=>{
      finishLayerOpacity();
      surface.settle();
      editor.cancel();
      drawing!.active = layer.id;
      render();
      changed();
    });
    select.setAttribute('aria-pressed',String(layer.id===active));
    if (layer.group) {
      item.classList.add('group-member');
      select.title=layer.group+' · '+layer.name;
    }
    const visibility = makeButton(layer.visible?'●':'○',()=>editLayers(()=>{
      drawing!.layers = drawing!.layers.map(item=>item.id===layer.id?{...item,visible:!item.visible}:item);
    }));
    visibility.title = visibility.ariaLabel = (layer.visible?'Hide ':'Show ')+layer.name;
    item.append(select,visibility);
    return [...nodes,item];
  }));
  const index = layers.findIndex(layer=>layer.id===active);
  button('add-layer').disabled = layers.length >= layerLimit(drawing);
  button('layer-up').disabled = index===layers.length-1;
  button('layer-down').disabled = index===0;
  button('layer-delete').disabled = layers.length<2;
  input('layer-opacity').value = String(Math.round(layers[index].opacity*100));
  updateValues();
  historyButtons();
  editor.refresh();
  transformControls();
}
function updateValues() {
  get('size-value').textContent = input('size').value+' px';
  get('stability-value').textContent=input('stability').value+'%';
  get('pressure-value').textContent=(input('pressure').valueAsNumber/100).toFixed(2)+'×';
  for (const id of ['opacity','layer-opacity']) get(id+'-value').textContent = input(id).value+'%';
}
function layerState() {
  return {active:drawing!.active,layers:drawing!.layers.map(layer=>({...layer}))};
}
type LayerState = ReturnType<typeof layerState>;
function recordLayerChange(before:LayerState,bytes=0) {
  const after = layerState();
  const apply = ({active,layers}:LayerState)=>{
    drawing!.active = active;
    drawing!.layers = layers.map(layer=>({...layer}));
  };
  history.push({undo:()=>apply(before),redo:()=>apply(after),bytes});
  render();
  changed();
}
function editLayers(edit:()=>void,bytes=0) {
  if (!drawing || busy) return;
  finishLayerOpacity();
  surface.settle();
  editor.cancel();
  const before = layerState();
  edit();
  recordLayerChange(before,bytes);
}
let layerOpacityStart:LayerState|undefined;
function finishLayerOpacity() {
  if (!layerOpacityStart) return;
  const before = layerOpacityStart;
  layerOpacityStart = undefined;
  if (before.layers.find(layer=>layer.id===before.active)?.opacity !== selected()?.opacity) recordLayerChange(before);
}
input('layer-opacity').oninput = ()=>{
  if (!drawing || busy) return;
  surface.settle();
  layerOpacityStart ??= layerState();
  const layer = selected()!;
  layer.opacity = input('layer-opacity').valueAsNumber/100;
  display(layer);
  refreshComposite();
  updateValues();
};
input('layer-opacity').onchange = finishLayerOpacity;
input('layer-opacity').onblur = finishLayerOpacity;
button('add-layer').onclick = ()=>editLayers(()=>{
  const used = new Set(drawing!.layers.map(layer=>layer.name));
  let number = 1;
  while (used.has('Layer '+number)) number++;
  const layer = makeLayer('Layer '+number,drawing);
  layer.group=selected()?.group;
  const index = drawing!.layers.findIndex(item=>item.id===drawing!.active);
  drawing!.layers.splice(index+1,0,layer);
  drawing!.active = layer.id;
},drawing ? drawing.width*drawing.height*4 : 0);
button('layer-delete').onclick = ()=>editLayers(()=>{
  const index = drawing!.layers.findIndex(layer=>layer.id===drawing!.active);
  if (drawing!.layers.length===1) return;
  drawing!.layers.splice(index,1);
  drawing!.active = drawing!.layers[Math.max(0,index-1)].id;
},drawing ? drawing.width*drawing.height*4 : 0);
function reorder(delta:number) {
  editLayers(()=>{
    const layers = drawing!.layers;
    const index = layers.findIndex(layer=>layer.id===drawing!.active);
    [layers[index],layers[index+delta]] = [layers[index+delta],layers[index]];
  });
}
button('layer-up').onclick = ()=>reorder(1);
button('layer-down').onclick = ()=>reorder(-1);
function navigateHistory(direction:'undo'|'redo') {
  if (!drawing || busy) return;
  finishLayerOpacity();
  surface.settle();
  if (!(direction==='undo'?history.canUndo:history.canRedo)) return;
  editor.cancel();
  history[direction]();
  render();
  changed();
}
button('undo').onclick = ()=>navigateHistory('undo');
button('redo').onclick = ()=>navigateHistory('redo');
window.addEventListener('keydown',event=>{
  if (event.key==='Escape' && editor.selection && !dialog.open) {
    editor.cancel();
    return;
  }
  if (dialog.open || event.target instanceof HTMLInputElement || !(event.metaKey || event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  event.preventDefault();
  navigateHistory(key==='y'||event.shiftKey?'redo':'undo');
});

// The toolbar holds one button for the current brush; the library popover holds every brush.
function brushButton(id:Brush) {
  const name = brushSpec(id).name;
  const node = makeButton('',()=>chooseBrush(id));
  node.dataset.brush = id;
  node.className = 'library-brush';
  node.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${iconFor(id)}"/></svg>`;
  const label = document.createElement('span');
  label.textContent = name;
  node.append(label);
  return node;
}
// While a selection or fill tool is active, the first tap returns to painting.
const brushToggle = makeButton('',()=>{
  if (editor.tool) { switchEditor(); return; }
  if (library.hidden) openLibrary(); else closeLibrary();
});
brushToggle.id = 'brush-toggle';
brushToggle.setAttribute('aria-haspopup','dialog');
brushToggle.setAttribute('aria-expanded','false');
brushToggle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path/></svg><span></span>';
get('brushes').replaceChildren(brushToggle);
const library = document.createElement('div');
library.id = 'brush-library';
library.hidden = true;
library.setAttribute('role','dialog');
library.setAttribute('aria-label','Brush library');
document.body.append(library);
function openLibrary() {
  const groups = new Map<string,Brush[]>();
  for (const spec of builtInBrushes) {
    const group = spec.group ?? 'Other';
    groups.set(group,[...(groups.get(group) ?? []),spec.id]);
  }
  library.replaceChildren(...[...groups].flatMap(([group,ids])=>{
    const heading = document.createElement('h3');
    heading.textContent = group;
    const grid = document.createElement('div');
    grid.className = 'library-grid';
    grid.append(...ids.map(id=>brushButton(id)));
    return [heading,grid];
  }));
  library.hidden = false;
  brushToggle.setAttribute('aria-expanded','true');
  placeLibrary();
  markBrush();
  library.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
}
function placeLibrary() {
  if (library.hidden) return;
  const anchor = brushToggle.getBoundingClientRect();
  const width = library.offsetWidth;
  library.style.top = anchor.bottom+6+'px';
  library.style.left = clamp(anchor.left+anchor.width/2-width/2,8,innerWidth-width-8)+'px';
}
function closeLibrary() {
  library.hidden = true;
  brushToggle.setAttribute('aria-expanded','false');
}
// A tap outside closes the library without drawing on the canvas.
window.addEventListener('pointerdown',event=>{
  if (library.hidden || library.contains(event.target as Node) || brushToggle.contains(event.target as Node)) return;
  closeLibrary();
  if (get('stage').contains(event.target as Node)) { event.preventDefault(); event.stopPropagation(); }
},true);
window.addEventListener('keydown',event=>{if (event.key==='Escape' && !library.hidden) closeLibrary();});
window.addEventListener('resize',placeLibrary);
const clamp = (value:number,min:number,max:number) => Math.min(max,Math.max(min,value));
function chooseBrush(next:Brush) {
  if (!isBrush(next)) next = 'Pencil';
  closeLibrary();
  switchEditor();
  sizes[brush] = input('size').valueAsNumber;
  brush = next;
  input('size').value = String(sizeFor(brush));
  markBrush();
  updateValues();
}
chooseBrush('Pencil');
for (const [label,color] of Object.entries({Charcoal:'#282f2a',Moss:'#4c634b',Clay:'#ac503f',Indigo:'#394f85',Ochre:'#cf8f3e',White:'#ffffff'})) {
  const node = makeButton('',()=>input('color').value = color);
  node.title = node.ariaLabel = label;
  node.style.setProperty('--swatch',color);
  get('swatches').append(node);
}
input('size').oninput = input('opacity').oninput = input('stability').oninput = input('pressure').oninput = updateValues;
function preference(key:string,value?:string) {
  try { if (value !== undefined) localStorage.setItem(key,value); else return localStorage.getItem(key); }
  catch { return null; }
}
input('pencil-only').checked = preference('pencil-only') === 'true';
input('pencil-only').onchange = ()=>preference('pencil-only',String(input('pencil-only').checked));
button('fit').onclick = ()=>{surface.settle();surface.fit(true);};
const compact = matchMedia('(max-width: 680px)');
// The controls panel floats over the canvas, so it starts closed and opening it never resizes the view.
function inspector(open:boolean) {
  get('inspector').hidden = !open;
  button('layers-toggle').setAttribute('aria-expanded',String(open));
  button('layers-toggle').setAttribute('aria-pressed',String(open));
}
inspector(false);
button('layers-toggle').onclick = ()=>inspector(get('inspector').hidden);
function focusMode(on:boolean) {
  document.body.classList.toggle('focus',on);
  button('unfocus').hidden = !on;
  if (on) inspector(false);
  button(on?'unfocus':'focus').focus({preventScroll:true});
}
button('focus').onclick = ()=>focusMode(true);
button('unfocus').onclick = ()=>focusMode(false);

function show(name:string) {
  finishLayerOpacity();
  surface.settle();
  get('dialog-title').textContent = name;
  content.replaceChildren();
  if (!dialog.open) dialog.showModal();
}
function rename(title:string,current:string,apply:(name:string)=>void) {
  show(title);
  const form = document.createElement('form');
  form.className = 'name-form';
  const label = document.createElement('label');
  label.textContent = 'Name';
  const field = document.createElement('input');
  field.value = current;
  field.maxLength = 80;
  field.required = true;
  label.append(field);
  const submit = makeButton('Save name',()=>{});
  submit.type = 'submit';
  submit.className = 'accent';
  form.append(label,submit);
  form.onsubmit = event=>{
    event.preventDefault();
    const value = field.value.trim();
    if (!value) return;
    apply(value);
    dialog.close();
  };
  content.append(form);
  field.focus();
  field.select();
}
button('title').onclick = ()=>{
  if (!drawing || busy) return;
  rename('Rename drawing',drawing.name,name=>{
    if (drawing!.name===name) return;
    drawing!.name = name;
    render();
    changed(0);
  });
};
button('layer-rename').onclick = ()=>{
  const layer = selected();
  if (!layer || busy) return;
  rename('Rename layer',layer.name,name=>{
    if (layer.name !== name) editLayers(()=>{selected()!.name = name;});
  });
};
function open(next:Drawing) {
  switchEditor();
  collapsedGroups.clear();
  drawing = next;
  history = new History();
  preference('last-drawing',next.id);
  render();
  surface.setSize(next);
}
async function switchDrawing(next:()=>Promise<Drawing>,fresh:boolean) {
  if (busy) return;
  busy = true;
  try {
    finishLayerOpacity();
    surface.settle();
    await flush();
    const result = await next();
    if (fresh) await store(await snapshot(result));
    open(result);
    status.textContent = 'Saved on this device';
    if (dialog.open) dialog.close();
  } catch (error) { fail(error); }
  finally { busy = false; }
}
button('gallery').onclick = async()=>{
  if (busy) return;
  show('Gallery');
  const heading = get('dialog-title');
  const create = makeButton('New drawing',()=>void switchDrawing(async()=>makeDrawing(),true));
  create.className = 'accent';
  content.append(create,makeButton('Custom canvas',showCustomCanvas),makeButton('Import editable backup',()=>input('import-file').click()));
  try {
    await flush();
    const entries = await list();
    if (!dialog.open || heading.textContent!=='Gallery') return;
    const gallery = document.createElement('div');
    gallery.className = 'gallery-list';
    for (const entry of entries) {
      const row = makeButton(entry.name,()=>void switchDrawing(async()=>{
        const saved = await load(entry.id);
        if (!saved) throw new Error('Drawing could not be found.');
        return saved;
      },false));
      if (entry.id===drawing?.id) row.setAttribute('aria-current','true');
      gallery.append(row);
    }
    content.append(gallery);
  } catch(error) { fail(error); }
};

function download(blob:Blob,name:string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
}
button('files').onclick = ()=>{
  if (!drawing || busy) return;
  show('Save drawing');
  const source = drawing;
  const name = source.name.replace(/[\\/:*?"<>|]/g,'_');
  // Save image: the PNG is prepared as the dialog opens, so the tap can open the share sheet
  // straight away (Safari only allows sharing directly from a tap). On iPad choose Save Image
  // to put it in Photos; without sharing it downloads instead.
  const saveImage = makeButton('Preparing image…',()=>{});
  saveImage.className = 'accent';
  saveImage.disabled = true;
  const hint = document.createElement('p');
  hint.className = 'layer-detail';
  hint.textContent = 'Your drawing is also saved on this device automatically.';
  void flatten(source).then(blob=>{
    const file = new File([blob],name+'.png',{type:'image/png'});
    const share = !!navigator.canShare?.({files:[file]});
    saveImage.textContent = share ? 'Save image' : 'Download image';
    if (share) hint.textContent = 'Choose “Save Image” to add it to Photos. Your drawing is also saved on this device automatically.';
    saveImage.disabled = false;
    saveImage.onclick = ()=>{
      if (!share) { download(blob,file.name); return; }
      void navigator.share({files:[file]}).catch(error=>{
        if (error.name !== 'AbortError') fail(error);
      });
    };
  }).catch(error=>{saveImage.textContent = 'Image could not be prepared';fail(error);});
  content.append(saveImage,hint);
  const saveFile = async (kind:'png'|'paper-current')=>{
    const controls = [...content.querySelectorAll('button')].filter(node=>node!==saveImage);
    controls.forEach(node=>node.disabled=true);
    try {
      const blob = await (kind==='png'?flatten(source):backup(source));
      const filename = name+'.'+kind;
      download(blob,filename);
      const file = new File([blob],filename,{type:blob.type});
      if (dialog.open && controls[0]?.isConnected && navigator.canShare?.({files:[file]})) {
        content.querySelector('[data-share]')?.remove();
        const share = makeButton('Share or Save to Files',()=>{
          void navigator.share({files:[file]}).catch(error=>{
            if (error.name !== 'AbortError') fail(error);
          });
        });
        share.dataset.share = '';
        content.append(share);
      }
    } catch (error) { fail(error); }
    finally { controls.forEach(node=>node.disabled=false); }
  };
  content.append(makeButton('Download flattened PNG',()=>void saveFile('png')),
    makeButton('Download editable backup',()=>void saveFile('paper-current')));
};
input('import-file').onchange = ()=>{
  const file = input('import-file').files?.[0];
  input('import-file').value = '';
  if (file) void switchDrawing(()=>importBackup(file),true);
};

async function init() {
  busy = true;
  try {
    const entries = await list();
    const last = preference('last-drawing') ?? entries[0]?.id;
    const saved = last ? await load(last) : undefined;
    if (saved) open(saved);
    else {
      const fresh = makeDrawing();
      open(fresh);
      await store(await snapshot(fresh));
    }
    status.textContent = 'Saved on this device';
  } catch (error) {
    if (!drawing) open(makeDrawing());
    pending = true;
    status.textContent = 'Local save unavailable';
    notice('Local storage is unavailable. Export an editable backup to keep your work.');
    console.error(error);
  } finally { busy = false; }
}
void init();
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const showReady = ()=>{get('offline').hidden = !navigator.serviceWorker.controller;};
  // A page that was already controlled is running the old version when a new one takes
  // over: save, then reload once so it runs the new version. A first install needs no reload.
  const updating = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    showReady();
    if (!updating || reloading) return;
    reloading = true;
    finishLayerOpacity();
    surface.settle();
    flush().then(()=>location.reload(),()=>{
      reloading = false;
      notice('A new version is ready. Export a backup, then reload.');
    });
  });
  showReady();
  navigator.serviceWorker.register(new URL('./sw.js',document.baseURI))
    .catch(error=>{console.error(error);notice('Offline setup failed. Reload online to try again.');});
}

const blendLabels=['Normal','Multiply','Screen','Overlay','Darken','Lighten'];
button('layer-options').onclick=()=>{
  if (!drawing || busy) return;
  const layer=selected()!;
  const index=drawing.layers.indexOf(layer);
  show('Layer options');
  const info=document.createElement('p');
  info.className='layer-detail';
  info.textContent=layer.group ? `${layer.name} · ${layer.group}` : layer.name;
  const setting=(label:string,key:'alphaLock'|'clipped')=>{
    const row=document.createElement('label');
    row.className='row';
    row.textContent=label;
    const field=document.createElement('input');
    field.type='checkbox';
    field.checked=!!layer[key];
    field.disabled=key==='clipped' && index===0 && !layer.clipped;
    field.onchange=()=>editLayers(()=>{selected()![key]=field.checked;});
    row.append(field);
    return row;
  };
  const row=document.createElement('label');
  row.className='row';
  row.textContent='Blend mode';
  const mode=document.createElement('select');
  for (const [i,value] of blendModes.entries()) mode.add(new Option(blendLabels[i],value));
  mode.value=layer.blend ?? 'source-over';
  mode.onchange=()=>editLayers(()=>{selected()!.blend=blendModes.find(value=>value===mode.value);});
  row.append(mode);
  const duplicate=makeButton('Duplicate layer',()=>{
    dialog.close();
    editLayers(()=>{
      const source=selected()!;
      const next=makeLayer((source.name+' copy').slice(0,80),drawing!);
      ctx(next.canvas).drawImage(source.canvas,0,0);
      const copy={...source,id:next.id,name:next.name,canvas:next.canvas};
      drawing!.layers.splice(index+1,0,copy);
      drawing!.active=copy.id;
    },drawing!.width*drawing!.height*4);
  });
  duplicate.disabled=drawing.layers.length>=layerLimit(drawing);
  const merge=makeButton('Merge down',()=>{
    dialog.close();
    editLayers(()=>{
      const upper=drawing!.layers[index];
      const lower=drawing!.layers[index-1];
      const merged=makeLayer(lower.name,drawing!);
      merged.group=lower.group;
      composite([lower,upper],merged.canvas,undefined,false);
      drawing!.layers.splice(index-1,2,merged);
      drawing!.active=merged.id;
    },drawing!.width*drawing!.height*8);
  });
  const lower=drawing.layers[index-1];
  merge.title='Merge two visible layers using Normal blending';
  merge.disabled=!lower?.visible || !layer.visible || !!lower.clipped || !!drawing.layers[index+1]?.clipped ||
    (layer.blend ?? 'source-over')!=='source-over' || (lower.blend ?? 'source-over')!=='source-over';
  const group=makeButton('Assign to group',()=>{
    rename('Assign to group',layer.group ?? 'Group 1',name=>editLayers(()=>{selected()!.group=name;}));
  });
  content.append(info,setting('Alpha Lock','alphaLock'),setting('Clip to layer below','clipped'),row,duplicate,merge,group);
  if (layer.group) {
    content.append(makeButton('Remove from group',()=>{
      dialog.close();
      editLayers(()=>{delete selected()!.group;});
    }));
    const currentGroup=layer.group;
    const hide=drawing.layers.some(member=>member.group===currentGroup && member.visible);
    content.append(makeButton(hide?'Hide group':'Show group',()=>{
      dialog.close();
      editLayers(()=>{
        for (const member of drawing!.layers) if (member.group===currentGroup) member.visible=!hide;
      });
    }));
  }
};

function showCustomCanvas() {
  show('Custom canvas');
  const form=document.createElement('form');
  form.className='name-form';
  const fields=[['Width',width],['Height',height]].map(([label,value])=>{
    const row=document.createElement('label');
    row.textContent=String(label)+' (px)';
    const field=document.createElement('input');
    field.type='number';
    field.inputMode='numeric';
    field.required=true;
    field.min='64';
    field.max='4096';
    field.value=String(value);
    row.append(field);
    form.append(row);
    return field;
  });
  const message=document.createElement('p');
  message.className='layer-detail';
  message.setAttribute('role','status');
  message.textContent='Up to 9 megapixels and 4096 px per side.';
  const submit=makeButton('Create canvas',()=>{});
  submit.type='submit';
  submit.className='accent';
  form.append(message,submit);
  form.onsubmit=event=>{
    event.preventDefault();
    const [width,height]=fields.map(field=>field.valueAsNumber);
    if (!validDimensions(width,height)) {
      message.textContent='Choose a canvas up to 9 megapixels and 4096 px per side.';
      return;
    }
    void switchDrawing(async()=>makeDrawing({width,height}),true);
  };
  content.append(form);
  fields[0].focus();
}

function readPreference<T>(key:string,fallback:T):T {
  try { return JSON.parse(preference(key) ?? 'null') ?? fallback; }
  catch { return fallback; }
}
type Preset = {name:string;brush:Brush;size:string;opacity:string;pressure:string;stability:string};
const presets=readPreference<Preset[]>('brush-presets',[]);
const customColors=readPreference<string[]>('custom-colors',[]);
button('save-preset').onclick=()=>{
  rename('Save brush preset',brush+' preset',name=>{
    const data={name,brush,size:input('size').value,opacity:input('opacity').value,
      pressure:input('pressure').value,stability:input('stability').value};
    const match=presets.findIndex(preset=>preset.name===name);
    if (match>=0) presets[match]=data;
    else {
      if (presets.length>=40) { notice('Remove a preset before saving another.');return; }
      presets.push(data);
    }
    preference('brush-presets',JSON.stringify(presets));
    notice('Brush preset saved');
  });
};
function showPresets() {
  show('Brush presets');
  if (!presets.length) {
    const message=document.createElement('p');
    message.textContent='Adjust a brush, then use Save preset.';
    content.append(message);
    return;
  }
  for (const preset of presets) {
    const row=document.createElement('div');
    row.className='row preset-row';
    const use=makeButton(preset.name,()=>{
      chooseBrush(preset.brush);
      for (const key of ['size','opacity','pressure','stability'] as const) input(key).value=preset[key];
      updateValues();
      dialog.close();
    });
    const remove=makeButton('Remove',()=>{
      presets.splice(presets.indexOf(preset),1);
      preference('brush-presets',JSON.stringify(presets));
      showPresets();
    });
    remove.setAttribute('aria-label','Remove '+preset.name);
    row.append(use,remove);
    content.append(row);
  }
}
button('presets').onclick=showPresets;
function renderCustomColors() {
  const nodes=customColors.map(color=>{
    const swatch=makeButton('',()=>{input('color').value=color;});
    swatch.ariaLabel=swatch.title='Saved color '+color;
    swatch.style.setProperty('--swatch',color);
    return swatch;
  });
  if (nodes.length) {
    const manage=makeButton('Edit palette',()=>{
      show('Custom palette');
      for (const color of customColors) {
        content.append(makeButton('Remove '+color,()=>{
          customColors.splice(customColors.indexOf(color),1);
          preference('custom-colors',JSON.stringify(customColors));
          renderCustomColors();
          dialog.close();
        }));
      }
    });
    manage.className='edit-palette';
    nodes.push(manage);
  }
  get('custom-swatches').replaceChildren(...nodes);
}
button('save-color').onclick=()=>{
  const color=input('color').value;
  if (customColors.includes(color)) {notice('Color is already in your palette');return;}
  if (customColors.length>=24) {notice('Remove a color before adding another');return;}
  customColors.push(color);
  preference('custom-colors',JSON.stringify(customColors));
  renderCustomColors();
};
renderCustomColors();
