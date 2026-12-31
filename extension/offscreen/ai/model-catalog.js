/**
 * Catalog of supported UVR5 MDX-Net ONNX vocal separation models.
 *
 * Tensor parameters (`nFft`, `dimF`, `dimT`, `hopLength`, `compensate`, `primaryStem`)
 * are verified directly against UVR5's official `TRvlvr/application_data`
 * `mdx_model_data/model_data.json` & `model_data_new.json` using the last-10MB MD5
 * of each hosted `.onnx` binary on `huggingface.co/notabilia/uvr5-models`.
 *
 * Pure ES module (no DOM/browser globals) so it can be imported from Offscreen,
 * Web Workers, Popup, Side Panel, and Node.js tests.
 */

export const DEFAULT_AI_MODEL_ID = 'mdx-kara';

export const AI_MODELS = Object.freeze({
  'mdx-kara': Object.freeze({
    id: 'mdx-kara',
    name: 'UVR MDX-Net Karaoke',
    shortLabel: '輕量 KTV (30 MB)',
    description: '專門去除主唱人聲並保留自然和聲，推論最快，最適合即時 KTV 伴唱。',
    fileName: 'UVR_MDXNET_KARA.onnx',
    url: 'https://huggingface.co/notabilia/uvr5-models/resolve/main/UVR_MDXNET_KARA.onnx',
    license: 'MIT',
    sizeBytes: 29704436,
    sha256: 'e3167c87333a48548413e972a286bf40bf5694001d2853861eb1435953f02d63',
    uvrHash: '2f5501189a2f6db6349916fabe8c90de',
    downloadable: true,
    // Verified UVR5 MDX-Net metadata (mdx_dim_t_set = 8 -> dimT = 2^8 = 256)
    nFft: 6144,
    hopLength: 1024,
    dimF: 2048,
    dimT: 256,
    compensate: 1.035,
    primaryStem: 'Vocals',
    isKaraoke: true,
    sampleRate: 44100,
  }),

  'mdx-inst-hq3': Object.freeze({
    id: 'mdx-inst-hq3',
    name: 'UVR MDX-Net Inst HQ 3',
    shortLabel: '高音質純伴奏 (67 MB)',
    description: '全頻段高解析度純伴奏分離（含去除合聲），分離更徹底但較吃 GPU。',
    fileName: 'UVR-MDX-NET-Inst_HQ_3.onnx',
    url: 'https://huggingface.co/notabilia/uvr5-models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx',
    license: 'MIT',
    sizeBytes: 66759214,
    sha256: '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc',
    uvrHash: '55657dd70583b0fedfba5f67df11d711',
    downloadable: true,
    // Verified UVR5 MDX-Net metadata (mdx_dim_t_set = 8 -> dimT = 2^8 = 256)
    nFft: 6144,
    hopLength: 1024,
    dimF: 3072,
    dimT: 256,
    compensate: 1.022,
    primaryStem: 'Instrumental',
    isKaraoke: false,
    sampleRate: 44100,
  }),

  custom: Object.freeze({
    id: 'custom',
    name: '自訂本機 ONNX 模型',
    shortLabel: '本機匯入 (.onnx)',
    description: '從本機匯入標準 UVR5 MDX-Net `.onnx` 模型（自動偵測張量維度）。',
    fileName: 'custom.onnx',
    url: null,
    license: 'User-provided',
    sizeBytes: 0,
    sha256: null,
    uvrHash: null,
    downloadable: false,
    // Sensible MDX-Net defaults; worker overrides dimF/dimT/nFft from session input shape
    nFft: 6144,
    hopLength: 1024,
    dimF: 2048,
    dimT: 256,
    compensate: 1.035,
    primaryStem: 'Instrumental',
    isKaraoke: false,
    sampleRate: 44100,
  }),
});

/**
 * Returns true if `modelId` is a known catalog key.
 * @param {unknown} modelId
 * @returns {boolean}
 */
export function isKnownAiModelId(modelId) {
  return (
    typeof modelId === 'string' &&
    Object.prototype.hasOwnProperty.call(AI_MODELS, modelId)
  );
}

/**
 * Returns the frozen model specification for `modelId`, falling back to
 * `DEFAULT_AI_MODEL_ID` when unknown.
 * @param {string} [modelId]
 */
export function getAiModelSpec(modelId) {
  if (isKnownAiModelId(modelId)) {
    return AI_MODELS[modelId];
  }
  return AI_MODELS[DEFAULT_AI_MODEL_ID];
}

/**
 * Lists all catalog model specs in display order.
 */
export function listAiModelSpecs() {
  return Object.values(AI_MODELS);
}

/**
 * Safeguard helper for the inference worker: reconciles a model's declared MDX
 * parameters with the actual ONNX session input shape `[batch, 4, dimF, dimT]`.
 *
 * @param {Array<number | string> | null | undefined} inputShape
 * @param {object} [baseSpec]
 */
export function inferMdxSpecFromInputShape(inputShape, baseSpec = AI_MODELS.custom) {
  const base = baseSpec && typeof baseSpec === 'object' ? baseSpec : AI_MODELS.custom;
  let nFft = Number.isInteger(base.nFft) && base.nFft > 0 ? base.nFft : 6144;
  let dimF = Number.isInteger(base.dimF) && base.dimF > 0 ? base.dimF : 2048;
  let dimT = Number.isInteger(base.dimT) && base.dimT > 0 ? base.dimT : 256;
  const hopLength =
    Number.isInteger(base.hopLength) && base.hopLength > 0 ? base.hopLength : 1024;
  const compensate =
    typeof base.compensate === 'number' && Number.isFinite(base.compensate) && base.compensate > 0
      ? base.compensate
      : 1.035;
  const primaryStem = base.primaryStem === 'Vocals' ? 'Vocals' : 'Instrumental';

  if (Array.isArray(inputShape) && inputShape.length === 4) {
    const channels = Number(inputShape[1]);
    if (Number.isInteger(channels) && channels > 0 && channels !== 4) {
      throw new Error(
        `Unsupported MDX-Net channel count: expected 4 (stereo complex STFT), got ${channels}`,
      );
    }

    const shapeDimF = Number(inputShape[2]);
    if (Number.isInteger(shapeDimF) && shapeDimF > 0) {
      dimF = shapeDimF;
    }

    const shapeDimT = Number(inputShape[3]);
    if (Number.isInteger(shapeDimT) && shapeDimT > 0) {
      dimT = shapeDimT;
    }

    // Ensure nFft has enough positive frequency bins (>= dimF)
    if (nFft / 2 < dimF) {
      if (dimF <= 2048) {
        nFft = 6144;
      } else if (dimF <= 3072) {
        nFft = 6144;
      } else if (dimF <= 3840) {
        nFft = 7680;
      } else {
        // Next power of 2 >= 2 * dimF
        let pow = 4096;
        while (pow / 2 < dimF) {
          pow *= 2;
        }
        nFft = pow;
      }
    }
  }

  return {
    nFft,
    hopLength,
    dimF,
    dimT,
    compensate,
    primaryStem,
    isKaraoke: Boolean(base.isKaraoke),
    sampleRate: Number.isInteger(base.sampleRate) ? base.sampleRate : 44100,
  };
}
