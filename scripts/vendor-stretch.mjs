import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const sourcePath = path.join(
  rootDir,
  'node_modules',
  'signalsmith-stretch',
  'SignalsmithStretch.mjs',
);
const targetDir = path.join(rootDir, 'extension', 'offscreen', 'vendor');
const targetPath = path.join(targetDir, 'SignalsmithStretch.mjs');

if (!fs.existsSync(sourcePath)) {
  console.error(`Error: Cannot find ${sourcePath}. Run "npm install" first.`);
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
fs.copyFileSync(sourcePath, targetPath);

const stat = fs.statSync(targetPath);
console.log(`Vendored SignalsmithStretch.mjs (${stat.size} bytes) -> ${path.relative(rootDir, targetPath)}`);
