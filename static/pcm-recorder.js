"use strict";
(() => {
  function encodeWav(chunks, frames, sampleRate) {
    const buffer = new ArrayBuffer(44 + frames * 2);
    const view = new DataView(buffer);
    const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); text(8, "WAVE");
    text(12, "fmt "); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, "data"); view.setUint32(40, frames * 2, true);
    let offset = 44;
    for (const chunk of chunks) for (const sample of chunk) { view.setInt16(offset, sample, true); offset += 2; }
    if (offset !== buffer.byteLength) throw new Error("Audio capture was incomplete. Please record again.");
    return new Blob([buffer], {type:"audio/wav"});
  }
  class PCMRecorder {
    constructor({workletURL, maxSeconds, onstop, onerror}) {
      Object.assign(this, {workletURL, maxSeconds, onstop, onerror});
      this.state = "inactive";
      this.chunks = [];
      this.frames = 0;
    }
    async start() {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext || !window.AudioWorkletNode || !navigator.mediaDevices?.getUserMedia) {
        throw new Error("PCM recording needs a modern browser over HTTPS or localhost.");
      }
      this.state = "starting";
      try {
        // Resume during the click handler, before waiting for microphone permission.
        this.context = new AudioContext();
        await this.context.resume();
        if (!this.context.audioWorklet) throw new Error("This browser does not support AudioWorklet recording.");
        const requested = {channelCount:1, echoCancellation:false, noiseSuppression:false, autoGainControl:false};
        this.stream = await navigator.mediaDevices.getUserMedia({audio:requested});
        await this.context.audioWorklet.addModule(this.workletURL);
        const track = this.stream.getAudioTracks()[0];
        const settings = track.getSettings();
        // Retain capture characteristics, excluding device IDs and microphone labels.
        const trackSettings = {};
        for (const key of ["sampleRate", "sampleSize", "channelCount", "echoCancellation", "noiseSuppression", "autoGainControl", "latency"]) {
          if (settings[key] !== undefined) trackSettings[key] = settings[key];
        }
        this.metadata = {
          capture_method:"AudioWorklet", requested_constraints:requested,
          track_settings:trackSettings, sample_rate:this.context.sampleRate, channels:1, bits_per_sample:16
        };
        this.node = new window.AudioWorkletNode(this.context, "pcm-capture", {
          numberOfInputs:1, numberOfOutputs:1, outputChannelCount:[1],
          channelCount:1, channelCountMode:"explicit",
          processorOptions:{maxFrames:Math.floor(this.context.sampleRate * this.maxSeconds)}
        });
        this.source = this.context.createMediaStreamSource(this.stream);
        this.node.onprocessorerror = () => this.fail(new Error("Audio processing failed. Please record again."));
        track.onended = () => this.fail(new Error("The microphone disconnected. Please record again."));
        this.context.onstatechange = () => {
          if (this.state === "recording" && this.context.state !== "running") {
            this.fail(new Error("Recording was interrupted. Keep this page open and record again."));
          }
        };
        await new Promise((resolve, reject) => {
          this.rejectStart = reject;
          this.startTimer = setTimeout(() => this.fail(new Error("Audio recording did not start. Please try again.")), 10000);
          this.node.port.onmessage = ({data}) => {
            if (data.type === "started") {
              clearTimeout(this.startTimer);
              this.state = "recording";
              resolve();
            } else if (data.type === "samples") {
              const chunk = new Int16Array(data.buffer);
              this.chunks.push(chunk); this.frames += chunk.length;
            } else if (data.type === "stopped") this.finish(data.frames);
          };
          this.source.connect(this.node);
          this.node.connect(this.context.destination);
          this.node.port.postMessage("start");
        });
      } catch (error) {
        await this.cleanup();
        throw error;
      }
    }
    stop() {
      if (this.state !== "recording") return;
      this.state = "stopping";
      this.stopTimer = setTimeout(() => this.fail(new Error("Could not finish the audio file. Please record again.")), 5000);
      this.node.port.postMessage("stop");
    }
    async finish(frames) {
      if (!["recording", "stopping"].includes(this.state)) return;
      this.state = "finishing";
      let result, error;
      try {
        if (!frames || frames !== this.frames) throw new Error("No complete audio was captured. Please record again.");
        result = {blob:encodeWav(this.chunks, frames, this.context.sampleRate), metadata:this.metadata};
      } catch (caught) { error = caught; }
      await this.cleanup();
      if (error) this.onerror(error); else this.onstop(result);
    }
    async fail(error) {
      if (["inactive", "failed", "finishing"].includes(this.state)) return;
      const starting = this.state === "starting";
      this.state = "failed";
      await this.cleanup();
      if (starting && this.rejectStart) this.rejectStart(error);
      else if (!starting) this.onerror(error);
    }
    async cleanup() {
      clearTimeout(this.startTimer); clearTimeout(this.stopTimer);
      if (this.context) this.context.onstatechange = null;
      if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); }
      if (this.source) this.source.disconnect();
      if (this.stream) this.stream.getTracks().forEach(track => { track.onended = null; track.stop(); });
      if (this.context && this.context.state !== "closed") await this.context.close();
      this.state = "inactive";
      this.chunks = [];
    }
  }
  window.PCMRecorder = PCMRecorder;
})();

