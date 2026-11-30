import {type Drawing,type Layer,makeCanvas,composite} from './model';
import {type Drag} from './surface';
import {boundsOfTransform,extract,floodFill,neutral,renderTransform,replacePixels,sampleColor,
  selectionFrom,transformActive,type Point,type Transform,type Selection} from './edits';

export type EditorTool = 'lasso'|'rectangle'|'sample'|'fill';
type Hooks = {
  drawing:()=>Drawing|undefined;
  target:()=>Layer|undefined;
  color:()=>string;
  setColor:(color:string)=>void;
  fillSettings:()=>{tolerance:number;reference:boolean};
  editPixels:(command:ReturnType<typeof replacePixels>)=>void;
  copy:(canvas:HTMLCanvasElement)=>void;
  compositeNeeded:()=>boolean;
  controls:()=>void;
  notice:(message:string)=>void;
};
export class Editor {
  tool?:EditorTool;
  selection?:Selection;
  transform = neutral();
  private layer?:Layer;
  private layerPreview?:HTMLCanvasElement;
  private fragment?:HTMLCanvasElement;
  private flat?:HTMLCanvasElement;
  private frame=0;
  private transient?:Point[];
  private outline:SVGSVGElement;
  private polygon:SVGPolygonElement;

  constructor(private paper:HTMLElement,private hooks:Hooks) {
    const ns='http://www.w3.org/2000/svg';
    this.outline=document.createElementNS(ns,'svg');
    this.outline.classList.add('selection-outline');
    this.polygon=document.createElementNS(ns,'polygon');
    this.outline.append(this.polygon);
  }
  switch(tool?:EditorTool) {
    this.reset();
    this.tool=tool;
    this.update();
  }
  private update() {
    this.hooks.controls();
    this.refresh();
  }
  refresh() {
    const drawing=this.hooks.drawing();
    const points=this.transient ?? this.selection?.points;
    if (!drawing || !points?.length) return;
    const selection=this.selection;
    let shown=points;
    if (selection) {
      const {x,y,w,h}=selection.bounds;
      const cx=x+w/2,cy=y+h/2;
      const {x:dx,y:dy,scale,angle,flipX,flipY}=this.transform;
      const r=angle*Math.PI/180,c=Math.cos(r),s=Math.sin(r);
      shown=points.map(point=>{
        const lx=(point.x-cx)*scale*(flipX?-1:1);
        const ly=(point.y-cy)*scale*(flipY?-1:1);
        return {x:cx+dx+lx*c-ly*s,y:cy+dy+lx*s+ly*c};
      });
    }
    this.outline.setAttribute('viewBox',`0 0 ${drawing.width} ${drawing.height}`);
    this.polygon.setAttribute('points',shown.map(({x,y})=>`${x},${y}`).join(' '));
    this.paper.append(this.outline);
    if (!selection || !this.fragment || !this.layer || !transformActive(this.transform)) {
      this.releasePreview();
      return;
    }
    const preview=this.layerPreview ??= makeCanvas(drawing.width,drawing.height);
    renderTransform(preview,this.layer,selection,this.fragment,this.transform);
    if (this.hooks.compositeNeeded()) {
      const flat=this.flat ??= makeCanvas(drawing.width,drawing.height);
      composite(drawing.layers,flat,undefined,true,{id:this.layer.id,canvas:preview});
      flat.classList.add('transform-preview');
      this.paper.append(flat);
    } else {
      preview.style.cssText=this.layer.canvas.style.cssText;
      this.layer.canvas.replaceWith(preview);
    }
  }
  private releasePreview() {
    if (this.layerPreview) {
      if (this.layer && this.layerPreview.isConnected) this.layerPreview.replaceWith(this.layer.canvas);
      this.layerPreview.width=0;
      this.layerPreview=undefined;
    }
    if (this.flat) {
      this.flat.remove();
      this.flat.width=0;
      this.flat=undefined;
    }
  }
  private schedule() {
    if (this.frame) return;
    this.frame=requestAnimationFrame(()=>{
      this.frame=0;
      this.refresh();
    });
  }
  private reset() {
    cancelAnimationFrame(this.frame);
    this.frame=0;
    this.releasePreview();
    if (this.fragment) this.fragment.width=0;
    this.fragment=undefined;
    this.layer=undefined;
    this.selection=undefined;
    this.transient=undefined;
    this.transform=neutral();
    this.outline.remove();
  }
  cancel() { this.reset();this.update(); }
  adjust(update:Partial<Transform>) {
    this.transform={...this.transform,...update};
    this.hooks.controls();
    this.schedule();
  }
  apply(copy:boolean) {
    const drawing=this.hooks.drawing(), layer=this.layer;
    if (!drawing || !layer || !this.selection || !this.fragment) return;
    const selection=this.selection, transform=this.transform;
    if (copy) {
      const result=makeCanvas(drawing.width,drawing.height);
      renderTransform(result,layer,selection,this.fragment,transform,true);
      this.cancel();
      this.hooks.copy(result);
      return;
    }
    if (!transformActive(transform)) { this.cancel();return; }
    const result=this.layerPreview ?? makeCanvas(drawing.width,drawing.height);
    renderTransform(result,layer,selection,this.fragment,transform);
    const command=replacePixels(layer,result,boundsOfTransform(selection,transform,drawing));
    if (result!==this.layerPreview) result.width=0;
    this.cancel();
    this.hooks.editPixels(command);
  }
  begin(point:Point):Drag|undefined {
    const drawing=this.hooks.drawing();
    if (!drawing) return;
    const layer=this.hooks.target();
    if (this.tool==='sample' || this.tool==='fill') {
      return {append:()=>{},finish:commit=>{
        if (!commit) return;
        if (this.tool==='sample') {
          this.hooks.setColor(sampleColor(drawing,point));
          this.hooks.notice('Color sampled');
          return;
        }
        if (!layer) return;
        const {tolerance,reference}=this.hooks.fillSettings();
        const command=floodFill(drawing,layer,point,this.hooks.color(),tolerance,reference);
        this.hooks.editPixels(command);
      }};
    }
    if (!layer) return;
    if (this.selection) {
      const initial={...this.transform};
      return {append:next=>this.adjust({x:Math.round(initial.x+next.x-point.x),y:Math.round(initial.y+next.y-point.y)}),
        finish:commit=>{if (!commit) this.adjust(initial);}};
    }
    const points=[point,point];
    this.transient=points;
    const rectangle=this.tool==='rectangle';
    return {
      append:next=>{
        if (rectangle) points[1]=next;
        else if (Math.hypot(next.x-points.at(-1)!.x,next.y-points.at(-1)!.y)>1) points.push(next);
        if (rectangle) this.transient=[point,{x:next.x,y:point.y},next,{x:point.x,y:next.y}];
        this.schedule();
      },
      finish:commit=>{
        this.transient=undefined;
        this.outline.remove();
        if (commit) {
          this.selection=selectionFrom(points,rectangle,drawing);
          if (this.selection) {
            this.layer=layer;
            this.fragment=extract(layer,this.selection);
          }
        }
        this.update();
      },
    };
  }
}
