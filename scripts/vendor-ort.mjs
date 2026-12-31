import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

export const ORT_VENDOR_FILES = Object.freeze([
  'ort.webgpu.min.mjs',
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
]);

const sourceDir = path.join(rootDir, 'node_modules', 'onnxruntime-web', 'dist');
const targetDir = path.join(rootDir, 'extension', 'offscreen', 'vendor', 'ort');

function isSameFile(srcPath, dstPath) {
  if (!fs.existsSync(dstPath)) {
    return false;
  }
  const srcStat = fs.statSync(srcPath);
  const dstStat = fs.statSync(dstPath);
  return srcStat.size === dstStat.size && dstStat.mtimeMs >= srcStat.mtimeMs;
}

export function vendorOrtRuntime() {
  if (!fs.existsSync(sourceDir)) {
    console.error(
      `Error: Cannot find ${sourceDir}. Run "npm install onnxruntime-web" first.`,
    );
    process.exit(1);
  }

  for (const fileName of ORT_VENDOR_FILES) {
    const srcPath = path.join(sourceDir, fileName);
    if (!fs.existsSync(srcPath)) {
      console.error(
        `Error: Missing required onnxruntime-web file: ${srcPath}. Check installed onnxruntime-web version.`,
      );
      process.exit(1);
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const results = [];
  for (const fileName of ORT_VENDOR_FILES) {
    const srcPath = path.join(sourceDir, fileName);
    const dstPath = path.join(targetDir, fileName);
    const skipped = isSameFile(srcPath, dstPath);
    if (!skipped) {
      fs.copyFileSync(srcPath, dstPath);
    }
    const stat = fs.statSync(dstPath);
    results.push({
      fileName,
      sizeBytes: stat.size,
      relPath: path.relative(rootDir, dstPath),
      skipped,
    });
    console.log(
      `${skipped ? 'Up-to-date' : 'Vendored'} ${fileName} (${stat.size} bytes) -> ${path.relative(rootDir, dstPath)}`,
    );
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  vendorOrtRuntime();
}
