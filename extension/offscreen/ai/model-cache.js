/**
 * IndexedDB cache and streaming downloader for UVR5 MDX-Net ONNX models.
 *
 * Database: `yt-ktv-ai-models`
 * Object store: `models` (keyPath: `id`)
 * Record schema: `{ id, name, sizeBytes, updatedAt, buffer, meta }`
 */

import { AI_MODELS, isKnownAiModelId } from './model-catalog.js';

export const DB_NAME = 'yt-ktv-ai-models';
export const DB_VERSION = 1;
export const STORE_NAME = 'models';

const MIN_ONNX_BYTES = 32;

// Valid top-level ONNX ModelProto protobuf field tags (wire type 0 = varint, 2 = length-delimited)
// Field 1: ir_version (0x08), 2: producer_name (0x12), 3: producer_version (0x1a),
// 4: domain (0x22), 5: model_version (0x28), 6: doc_string (0x32),
// 7: graph (0x3a), 8: opset_import (0x42), 14: metadata_props (0x72)
const VALID_ONNX_FIRST_BYTES = new Set([
  0x08, 0x12, 0x1a, 0x22, 0x28, 0x32, 0x3a, 0x42, 0x72,
]);

function getIndexedDb(override) {
  const idb = override ?? globalThis.indexedDB;
  if (!idb) {
    throw new Error('IndexedDB is not available in this environment.');
  }
  return idb;
}

function openModelDb(idbOverride) {
  const idb = getIndexedDb(idbOverride);
  return new Promise((resolve, reject) => {
    const request = idb.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error(`Failed to open IndexedDB "${DB_NAME}".`));
  });
}

function withStore(mode, operation, idbOverride) {
  return openModelDb(idbOverride).then(
    (db) =>
      new Promise((resolve, reject) => {
        let result;
        let settled = false;

        const cleanup = () => {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
        };

        const fail = (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };

        const tx = db.transaction(STORE_NAME, mode);
        const store = tx.objectStore(STORE_NAME);

        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };
        tx.onerror = () => fail(tx.error || new Error('IndexedDB transaction failed.'));
        tx.onabort = () => fail(tx.error || new Error('IndexedDB transaction aborted.'));

        try {
          const req = operation(store, (val) => {
            result = val;
          });
          if (req && typeof req === 'object' && 'onsuccess' in req) {
            req.onsuccess = () => {
              result = req.result;
            };
            req.onerror = () => {
              fail(req.error || new Error('IndexedDB request failed.'));
            };
          }
        } catch (err) {
          try {
            tx.abort();
          } catch {
            // ignore abort error
          }
          fail(err);
        }
      }),
  );
}

function toArrayBuffer(input) {
  if (input instanceof ArrayBuffer) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  }
  throw new TypeError('Model payload must be an ArrayBuffer or TypedArray.');
}

function toSummary(record) {
  if (!record || typeof record !== 'object') {
    return null;
  }
  return {
    id: record.id,
    name: record.name,
    sizeBytes: record.sizeBytes,
    updatedAt: record.updatedAt,
    meta: record.meta ? { ...record.meta } : {},
  };
}

/**
 * Validates that `input` is a non-empty binary ONNX protobuf buffer (and not an
 * HTML error page, JSON error payload, or Git LFS text pointer).
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {{ valid: true, byteLength: number }}
 */
export function validateOnnxBuffer(input) {
  const buffer = toArrayBuffer(input);
  if (buffer.byteLength < MIN_ONNX_BYTES) {
    throw new Error(
      `Invalid ONNX model: file is too small (${buffer.byteLength} bytes).`,
    );
  }

  const head = new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength));
  const asciiPrefix = String.fromCharCode(...head).trimStart();
  if (
    asciiPrefix.startsWith('<!DOCTYPE') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<?xml') ||
    asciiPrefix.startsWith('{') ||
    asciiPrefix.startsWith('version https://git-lfs.github.com/')
  ) {
    throw new Error(
      'Invalid ONNX model: received text/HTML/LFS pointer instead of binary ONNX protobuf.',
    );
  }

  const firstByte = head[0];
  const isTwoByteModelProtoTag =
    (firstByte === 0xa2 || firstByte === 0xc2 || firstByte === 0xca) && head[1] === 0x01;

  if (!VALID_ONNX_FIRST_BYTES.has(firstByte) && !isTwoByteModelProtoTag) {
    throw new Error(
      `Invalid ONNX model: unexpected leading protobuf tag 0x${firstByte.toString(16).padStart(2, '0')}.`,
    );
  }

  return { valid: true, byteLength: buffer.byteLength };
}

async function computeSha256Hex(buffer) {
  if (!globalThis.crypto?.subtle?.digest) {
    return null;
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function buildModelMeta(spec, overrides = {}) {
  const base = spec && typeof spec === 'object' ? spec : AI_MODELS.custom;
  return {
    nFft: base.nFft,
    hopLength: base.hopLength,
    dimF: base.dimF,
    dimT: base.dimT,
    compensate: base.compensate,
    primaryStem: base.primaryStem,
    isKaraoke: Boolean(base.isKaraoke),
    sampleRate: base.sampleRate ?? 44100,
    ...(base.sha256 ? { sha256: base.sha256 } : {}),
    ...(overrides && typeof overrides === 'object' ? overrides : {}),
  };
}

function emitProgress(onProgress, loaded, total) {
  if (typeof onProgress !== 'function') {
    return;
  }
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const percent =
    safeTotal > 0 ? Math.min(100, Math.max(0, Math.round((loaded / safeTotal) * 100))) : null;
  try {
    onProgress({ loaded, total: safeTotal, percent });
  } catch {
    // Ignore listener errors so cache write still completes
  }
}

function concatChunks(chunks, totalBytes) {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Lists metadata summaries for all models stored in IndexedDB (omitting the
 * large binary `buffer` field so results can be passed over extension messaging).
 *
 * @returns {Promise<Array<{ id: string, name: string, sizeBytes: number, updatedAt: number, meta: object }>>}
 */
export async function listCachedModels() {
  return withStore('readonly', (store, setResult) => {
    const items = [];
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        const summary = toSummary(cursor.value);
        if (summary) {
          items.push(summary);
        }
        cursor.continue();
      } else {
        setResult(items);
      }
    };
  });
}

/**
 * Fast existence check for a cached model ID without loading its binary buffer.
 *
 * @param {string} modelId
 * @returns {Promise<boolean>}
 */
export async function hasCachedModel(modelId) {
  if (typeof modelId !== 'string' || !modelId.trim()) {
    return false;
  }
  const key = await withStore('readonly', (store) => store.getKey(modelId));
  return key !== undefined;
}

/**
 * Reads a full cached model record (including `buffer: ArrayBuffer`), or `null`
 * if not cached.
 *
 * @param {string} modelId
 * @returns {Promise<{ id: string, name: string, sizeBytes: number, updatedAt: number, buffer: ArrayBuffer, meta: object } | null>}
 */
export async function getCachedModel(modelId) {
  if (typeof modelId !== 'string' || !modelId.trim()) {
    return null;
  }
  const record = await withStore('readonly', (store) => store.get(modelId));
  if (!record || !(record.buffer instanceof ArrayBuffer)) {
    return null;
  }
  return record;
}

/**
 * Validates and saves a user-imported `.onnx` file under `id: 'custom'`.
 *
 * @param {ArrayBuffer | ArrayBufferView} arrayBuffer
 * @param {string} [filename]
 * @param {object} [meta]
 * @returns {Promise<{ id: string, name: string, sizeBytes: number, updatedAt: number, meta: object }>}
 */
export async function saveCustomModel(arrayBuffer, filename = 'custom.onnx', meta = {}) {
  const buffer = toArrayBuffer(arrayBuffer);
  validateOnnxBuffer(buffer);

  const safeName =
    typeof filename === 'string' && filename.trim() ? filename.trim() : 'custom.onnx';
  const record = {
    id: 'custom',
    name: safeName,
    sizeBytes: buffer.byteLength,
    updatedAt: Date.now(),
    buffer,
    meta: buildModelMeta(AI_MODELS.custom, meta),
  };

  await withStore('readwrite', (store) => store.put(record));
  return toSummary(record);
}

/**
 * Deletes a cached model record by `modelId`.
 *
 * @param {string} modelId
 * @returns {Promise<boolean>}
 */
export async function deleteCachedModel(modelId) {
  if (typeof modelId !== 'string' || !modelId.trim()) {
    return false;
  }
  await withStore('readwrite', (store) => store.delete(modelId));
  return true;
}

/**
 * Downloads an official catalog ONNX model with streaming progress reporting,
 * AbortSignal cancellation, ONNX protobuf validation, and SHA-256 verification,
 * then caches it in IndexedDB.
 *
 * @param {string} modelId
 * @param {((progress: { loaded: number, total: number, percent: number | null }) => void) | { onProgress?: Function, signal?: AbortSignal, verifySha256?: boolean, fetchImpl?: typeof fetch }} [onProgress]
 * @param {{ signal?: AbortSignal, verifySha256?: boolean, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ id: string, name: string, sizeBytes: number, updatedAt: number, meta: object }>}
 */
export async function downloadAndCacheModel(modelId, onProgress, options = {}) {
  let progressCb = typeof onProgress === 'function' ? onProgress : null;
  let opts = options && typeof options === 'object' ? options : {};
  if (onProgress && typeof onProgress === 'object') {
    opts = onProgress;
    progressCb = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  }

  if (!isKnownAiModelId(modelId)) {
    throw new Error(`Unknown AI model ID: "${modelId}".`);
  }

  const spec = AI_MODELS[modelId];
  if (!spec.downloadable || !spec.url) {
    throw new Error(`Model "${modelId}" cannot be downloaded automatically; import a local .onnx file instead.`);
  }

  const signal = opts.signal;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch API is not available in this environment.');
  }

  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Model download aborted.', 'AbortError');
  }

  const response = await fetchFn(spec.url, {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    redirect: 'follow',
    signal,
  });

  if (!response.ok) {
    throw new Error(
      `Failed to download ${spec.fileName}: HTTP ${response.status} ${response.statusText || ''}`.trim(),
    );
  }

  const headerLength = Number(response.headers?.get?.('content-length'));
  const totalBytes =
    Number.isFinite(headerLength) && headerLength > 0 ? headerLength : spec.sizeBytes || 0;

  emitProgress(progressCb, 0, totalBytes);

  let arrayBuffer;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw signal.reason instanceof Error
            ? signal.reason
            : new DOMException('Model download aborted.', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          chunks.push(value);
          loaded += value.byteLength;
          emitProgress(progressCb, loaded, totalBytes || loaded);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
    }

    arrayBuffer = concatChunks(chunks, loaded);
  } else {
    arrayBuffer = await response.arrayBuffer();
    emitProgress(progressCb, arrayBuffer.byteLength, totalBytes || arrayBuffer.byteLength);
  }

  validateOnnxBuffer(arrayBuffer);

  const shouldVerifySha = opts.verifySha256 !== false && Boolean(spec.sha256);
  if (shouldVerifySha) {
    const actualSha = await computeSha256Hex(arrayBuffer);
    if (actualSha && actualSha !== spec.sha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${spec.fileName}: expected ${spec.sha256}, got ${actualSha}.`,
      );
    }
  }

  const record = {
    id: spec.id,
    name: spec.fileName,
    sizeBytes: arrayBuffer.byteLength,
    updatedAt: Date.now(),
    buffer: arrayBuffer,
    meta: buildModelMeta(spec),
  };

  await withStore('readwrite', (store) => store.put(record));
  emitProgress(progressCb, arrayBuffer.byteLength, arrayBuffer.byteLength);
  return toSummary(record);
}
