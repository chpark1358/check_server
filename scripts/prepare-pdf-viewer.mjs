// Copy only renderer assets. No document data or third-party CDN is involved.
import { createRequire } from "node:module";
import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const require = createRequire(import.meta.url);
const source = dirname(require.resolve("pdfjs-dist/package.json"));
const output = join(process.cwd(),"public","pdfjs",require("pdfjs-dist/package.json").version);
mkdirSync(output,{recursive:true});
copyFileSync(join(source,"build","pdf.worker.min.mjs"),join(output,"pdf.worker.min.mjs"));
copyFileSync(join(source,"LICENSE"),join(output,"LICENSE"));
for (const name of ["cmaps","standard_fonts","wasm"]) {
  cpSync(join(source,name),join(output,name),{recursive:true});
}
