/* Runs on the audio rendering thread; output stays silent to prevent feedback. */
class PCMCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.active = false;
    this.finished = false;
    this.frames = 0;
    this.maxFrames = options.processorOptions.maxFrames;
    this.buffer = new Int16Array(4096);
    this.used = 0;
    this.port.onmessage = ({data}) => {
      if (data === "start" && !this.finished) {
        this.active = true;
        this.port.postMessage({type:"started"});
      } else if (data === "stop") this.finish();
    };
  }
  flush() {
    if (!this.used) return;
    const chunk = this.buffer.slice(0, this.used);
    this.port.postMessage({type:"samples", buffer:chunk.buffer}, [chunk.buffer]);
    this.used = 0;
  }
  finish() {
    if (this.finished) return;
    this.active = false;
    this.finished = true;
    this.flush();
    this.port.postMessage({type:"stopped", frames:this.frames});
  }
  process(inputs) {
    if (!this.active) return true;
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (let i = 0; i < samples.length && this.frames < this.maxFrames; i++) {
      const sample = Math.max(-1, Math.min(1, samples[i]));
      this.buffer[this.used++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
      this.frames++;
      if (this.used === this.buffer.length) this.flush();
    }
    if (this.frames >= this.maxFrames) this.finish();
    return true;
  }
}
registerProcessor("pcm-capture", PCMCaptureProcessor);

