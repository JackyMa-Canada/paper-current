import {createHash} from 'node:crypto';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import {relative,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const directory = new URL('./dist/',import.meta.url);
const files = (await readdir(directory,{recursive:true,withFileTypes:true}))
  .filter(entry=>entry.isFile() && entry.name!=='sw.js')
  .map(entry=>relative(fileURLToPath(directory),join(entry.parentPath,entry.name)).split(/[\\/]/).map(encodeURIComponent).join('/'))
  .sort();
const template = await readFile(new URL('./worker.js',import.meta.url),'utf8');
const hash = createHash('sha256').update(template);
for (const file of files) hash.update(file).update(await readFile(new URL(file,directory)));
await writeFile(new URL('sw.js',directory),template
  .replace('__CACHE__',hash.digest('hex').slice(0,16))
  .replace('__SHELL__',JSON.stringify(files)));
