import { VocalRemoverCore } from './vocal-remover-core.js';

class VocalRemoverProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);
    this.core = new VocalRemoverCore(sampleRate);
    this.zeroBuf = new Float32Array(128);
    this.scratchR = new Float32Array(128);

    if (options && options.processorOptions && typeof options.processorOptions === 'object') {
      this.core.setParams(options.processorOptions);
    }

    this.port.onmessage = (event) => {
      const data = event?.data;
      if (data && typeof data === 'object') {
        this.core.setParams(data);
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return true;
    }

    const outL = output[0];
    const blockLen = outL.length;
    if (blockLen === 0) {
      return true;
    }

    if (this.zeroBuf.length !== blockLen) {
      this.zeroBuf = new Float32Array(blockLen);
    }
    if (this.scratchR.length !== blockLen) {
      this.scratchR = new Float32Array(blockLen);
    }

    const outR = output.length > 1 && output[1] ? output[1] : this.scratchR;
    const input = inputs[0];

    if (!input || input.length === 0 || !input[0] || input[0].length === 0) {
      this.core.processBlock(this.zeroBuf, this.zeroBuf, outL, outR);
    } else {
      const inL = input[0];
      const inR =
        input.length > 1 && input[1] && input[1].length === blockLen ? input[1] : inL;
      this.core.processBlock(inL, inR, outL, outR);
    }

    // Zero any extra unexpected output channels cleanly
    for (let ch = 2; ch < output.length; ch++) {
      output[ch].fill(0);
    }

    return true;
  }
}

registerProcessor('vocal-remover-processor', VocalRemoverProcessor);
