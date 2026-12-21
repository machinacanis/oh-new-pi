// Rebuild only when changing the locked @wterm dependencies. Cargo installs offline.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const out = join(import.meta.dir, 'vendor');
mkdirSync(out, { recursive: true });
for (const [file, pkg, symbol] of [['terminal', 'dom', 'WTerm'], ['ghostty', 'ghostty', 'GhosttyCore']]) {
  const result = await Bun.build({ entrypoints: [`${file}-entry.js`], target: 'browser', minify: true,
    files: { [`${file}-entry.js`]: `export { ${symbol} } from '@wterm/${pkg}';` } });
  if (!result.success) throw new AggregateError(result.logs);
  await Bun.write(join(out, `${file}.js`), result.outputs[0]);
}
const packages = join(import.meta.dir, '../node_modules/@wterm');
for (const [source, file] of [['dom/src/terminal.css', 'terminal.css'], ['ghostty/wasm/ghostty-vt.wasm', 'ghostty-vt.wasm'], ['dom/LICENSE', 'LICENSE']]) {
  copyFileSync(join(packages, source), join(out, file));
}
