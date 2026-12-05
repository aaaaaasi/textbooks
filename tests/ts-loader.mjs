import fs from "node:fs"
import { register } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

const loaderCode = `
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = ${JSON.stringify(process.cwd())};

export async function resolve(specifier, context, nextResolve) {
  let target = null;
  if (specifier.startsWith("@/")) {
    target = path.join(root, "src", specifier.slice(2));
  } else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
    target = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
  }
  if (target) {
    for (const ext of ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"]) {
      if (fs.existsSync(target + ext) && fs.statSync(target + ext).isFile()) {
        return nextResolve(pathToFileURL(target + ext).href, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
`

void fs
void path
void pathToFileURL

register(`data:text/javascript,${encodeURIComponent(loaderCode)}`)
