import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const extDir = path.join(rootDir, 'extension');
const manifestPath = path.join(extDir, 'manifest.json');

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(pngSig)) {
    throw new Error('Not a valid PNG file');
  }
  const ihdr = buf.subarray(12, 16).toString('ascii');
  if (ihdr !== 'IHDR') {
    throw new Error(`Expected IHDR chunk, found ${ihdr}`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

if (!fs.existsSync(manifestPath)) {
  fail('Missing extension/manifest.json');
} else {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`Invalid JSON in extension/manifest.json: ${err.message}`);
  }

  if (manifest) {
    if (manifest.manifest_version !== 3) {
      fail(`manifest_version must be 3, got ${manifest.manifest_version}`);
    }
    for (const field of ['name', 'version', 'description']) {
      if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
        fail(`Missing or empty required string field: ${field}`);
      }
    }
    if (!Array.isArray(manifest.permissions) || manifest.permissions.length === 0) {
      fail('manifest.permissions must be a non-empty array');
    }
    for (const perm of [
      'activeTab',
      'tabCapture',
      'offscreen',
      'storage',
      'tabs',
      'sidePanel',
      'contextMenus',
    ]) {
      if (!manifest.permissions?.includes(perm)) {
        fail(`Missing required permission: ${perm}`);
      }
    }

    const csp = manifest.content_security_policy?.extension_pages;
    if (typeof csp !== 'string' || !csp.includes("'wasm-unsafe-eval'")) {
      fail("content_security_policy.extension_pages must include 'wasm-unsafe-eval'");
    }

    for (const hostPerm of ['https://huggingface.co/*', 'https://*.hf.co/*']) {
      if (!manifest.optional_host_permissions?.includes(hostPerm)) {
        fail(`Missing required optional_host_permissions entry: ${hostPerm}`);
      }
    }

    // Check vendored ONNX Runtime Web files (WebGPU + WASM MV3 bundle)
    const ortVendorDir = path.join(extDir, 'offscreen', 'vendor', 'ort');
    const requiredOrtFiles = [
      'ort.webgpu.min.mjs',
      'ort-wasm-simd-threaded.asyncify.mjs',
      'ort-wasm-simd-threaded.asyncify.wasm',
    ];
    for (const ortFile of requiredOrtFiles) {
      const fullOrtPath = path.join(ortVendorDir, ortFile);
      if (!fs.existsSync(fullOrtPath)) {
        fail(`Missing vendored ORT runtime file: extension/offscreen/vendor/ort/${ortFile} (run "npm run prepare:ort")`);
        continue;
      }
      const stat = fs.statSync(fullOrtPath);
      if (stat.size <= 0) {
        fail(`Empty vendored ORT runtime file: extension/offscreen/vendor/ort/${ortFile}`);
        continue;
      }
      if (ortFile.endsWith('.wasm')) {
        const fd = fs.openSync(fullOrtPath, 'r');
        try {
          const header = Buffer.alloc(4);
          fs.readSync(fd, header, 0, 4, 0);
          const wasmSig = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
          if (!header.equals(wasmSig)) {
            fail(`Invalid WASM magic header in extension/offscreen/vendor/ort/${ortFile}`);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }

    // Check referenced files
    const referencedFiles = ['permissions/mic-setup.html', 'permissions/mic-setup.js'];
    if (manifest.background?.service_worker) {
      referencedFiles.push(manifest.background.service_worker);
    } else {
      fail('Missing background.service_worker');
    }
    if (manifest.action?.default_popup) {
      referencedFiles.push(manifest.action.default_popup);
    } else {
      fail('Missing action.default_popup');
    }
    if (manifest.side_panel?.default_path) {
      referencedFiles.push(manifest.side_panel.default_path);
    } else {
      fail('Missing side_panel.default_path');
    }

    if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length === 0) {
      fail('Missing or empty content_scripts in manifest.json');
    } else {
      for (const [idx, entry] of manifest.content_scripts.entries()) {
        if (!Array.isArray(entry?.matches) || entry.matches.length === 0) {
          fail(`content_scripts[${idx}] must declare non-empty matches`);
        }
        if (!Array.isArray(entry?.js) || entry.js.length === 0) {
          fail(`content_scripts[${idx}] must declare non-empty js array`);
        } else {
          for (const jsRel of entry.js) {
            referencedFiles.push(jsRel);
          }
        }
      }
    }

    for (const relPath of referencedFiles) {
      const fullPath = path.join(extDir, relPath);
      if (!fs.existsSync(fullPath)) {
        fail(`Referenced file does not exist: extension/${relPath}`);
      }
    }

    // Check icons & action.default_icon dimensions
    const expectedSizes = ['16', '48', '128'];
    for (const [label, iconMap] of [
      ['icons', manifest.icons],
      ['action.default_icon', manifest.action?.default_icon],
    ]) {
      if (!iconMap || typeof iconMap !== 'object') {
        fail(`Missing ${label} object in manifest.json`);
        continue;
      }
      for (const sizeKey of expectedSizes) {
        const rel = iconMap[sizeKey];
        if (!rel) {
          fail(`Missing ${label}["${sizeKey}"]`);
          continue;
        }
        const full = path.join(extDir, rel);
        if (!fs.existsSync(full)) {
          fail(`Missing icon file for ${label}["${sizeKey}"]: extension/${rel}`);
          continue;
        }
        try {
          const { width, height } = readPngDimensions(full);
          const expected = Number(sizeKey);
          if (width !== expected || height !== expected) {
            fail(
              `Icon ${label}["${sizeKey}"] (${rel}) has dimensions ${width}x${height}, expected ${expected}x${expected}`,
            );
          }
        } catch (err) {
          fail(`Invalid PNG for ${label}["${sizeKey}"] (${rel}): ${err.message}`);
        }
      }
    }
  }
}

// Check HTML files for inline <script> or on*= event handler attributes
const htmlFiles = walkFiles(extDir, (f) => f.endsWith('.html'));
for (const htmlFile of htmlFiles) {
  const rel = path.relative(rootDir, htmlFile);
  const content = fs.readFileSync(htmlFile, 'utf8');

  // Check <script> tags: every <script> must have a src attribute and empty body
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(content)) !== null) {
    const attrs = match[1] || '';
    const body = (match[2] || '').trim();
    if (!/\bsrc\s*=/i.test(attrs)) {
      fail(`Inline <script> without src found in ${rel}`);
    }
    if (body.length > 0) {
      fail(`Non-empty inline <script> body found in ${rel}`);
    }
  }

  // Check inline on*= attributes on any HTML tag
  const tagRegex = /<[a-zA-Z][^>]*>/g;
  while ((match = tagRegex.exec(content)) !== null) {
    const tag = match[0];
    if (/\son[a-z]+\s*=/i.test(tag)) {
      fail(`Inline event handler attribute found in ${rel}: ${tag}`);
    }
  }
}

// Syntax-check all .js and .mjs files under extension/
const jsFiles = walkFiles(extDir, (f) => f.endsWith('.js') || f.endsWith('.mjs'));
for (const jsFile of jsFiles) {
  const rel = path.relative(rootDir, jsFile);
  try {
    execFileSync(process.execPath, ['--check', jsFile], { stdio: 'pipe' });
  } catch (err) {
    const stderr = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
    fail(`Syntax check failed for ${rel}: ${stderr}`);
  }
}

if (errors.length > 0) {
  console.error('Manifest / extension verification FAILED:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Manifest verification PASSED (${htmlFiles.length} HTML files, ${jsFiles.length} JS/MJS files checked).`,
);
