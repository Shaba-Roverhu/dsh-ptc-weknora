import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Runtime dependencies are provided by DSH, never installed into the profile by hand.
export async function runtimeImport(specifier) {
  try { return await import(specifier); }
  catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    const anchors = [];
    if (process.env.DSH_INSTALL_DIR) {
      anchors.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
    }
    if (process.resourcesPath) {
      for (const layout of ['app', 'app.asar']) {
        anchors.push(path.join(process.resourcesPath, layout, 'dsh', 'package.json'));
      }
    }
    const anchor = anchors.find(file => existsSync(file));
    if (!anchor) throw error;
    const require = createRequire(anchor);
    return import(pathToFileURL(require.resolve(specifier)).href);
  }
}
