type Command = {undo:()=>void; redo:()=>void; bytes:number};
export class History {
  private entries:Command[] = [];
  private cursor = 0;
  get canUndo() { return this.cursor > 0; }
  get canRedo() { return this.cursor < this.entries.length; }

  push(command:Command) {
    this.entries.splice(this.cursor);
    this.entries.push(command);
    let bytes = this.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    while (bytes > 96 * 1024 * 1024 || this.entries.length > 60) {
      bytes -= this.entries.shift()!.bytes;
    }
    this.cursor = this.entries.length;
  }
  undo() { if (this.canUndo) this.entries[--this.cursor].undo(); }
  redo() { if (this.canRedo) this.entries[this.cursor++].redo(); }
}
