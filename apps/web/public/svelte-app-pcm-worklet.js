// Self-hosted PCM capture processor: accumulates render quanta into 512-frame
// mono blocks (the old ScriptProcessor cadence) and posts a copy to the main
// thread. Loaded through /assets/ so the strict CSP stays script-src 'self'.
const FRAME_SIZE = 512;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(FRAME_SIZE);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    let index = 0;
    while (index < input.length) {
      const count = Math.min(FRAME_SIZE - this.offset, input.length - index);
      this.buffer.set(input.subarray(index, index + count), this.offset);
      this.offset += count;
      index += count;
      if (this.offset === FRAME_SIZE) {
        const frame = this.buffer.slice();
        this.port.postMessage(frame, [frame.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("svelte-pcm-capture", PcmCaptureProcessor);
