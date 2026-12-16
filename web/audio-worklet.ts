// pcm-player: AudioWorklet that plays the Zynthian master bus streamed over
// /ws/audio as 16-bit stereo PCM.
//
// This is a *jitter* buffer, not a queue.  The producer (the Pi's 48 kHz
// clock) and the consumer (the browser's audio clock) are never exactly the
// same frequency, so a plain FIFO either grows forever (latency climbs) or
// starves.  We keep the fill at `target`:
//   * too high  -> skip the excess frames (drop them from the front)
//   * too low   -> grow `target` by 3 ms (cap 40 ms), and wait ~8 s before
//                  trying to lower again
// In "auto" mode the target walks *down* by 1 ms every 4 s of healthy stream,
// so it settles just above one JACK block (~10 ms) instead of a fixed 20 ms.

const KEEP_MS = 500; // ring capacity

type InMsg =
  | { type: "pcm"; data: Int16Array }
  | { type: "target"; frames: number; floorFrames: number; auto: boolean }
  | { type: "reset" };

export interface PcmStats {
  type: "stats";
  targetMs: number;
  bufferMs: number;
  underruns: number;
  dropped: number;
  peak: number;
}

interface ProcessorOpts {
  processorOptions?: {
    targetFrames?: number;
    floorFrames?: number;
    auto?: boolean;
  };
}

class PcmPlayer extends AudioWorkletProcessor {
  private cap: number;
  private buf: Float32Array;
  private rd = 0;
  private wr = 0;
  private avail = 0;
  private running = false;
  private target: number;
  private targetMin: number;
  private targetMax: number;
  private auto: boolean;
  private stableTicks = 0;
  private downPause = 0;
  private underruns = 0;
  private dropped = 0;
  private peak = 0;
  private sinceReport = 0;

  constructor(options: ProcessorOpts) {
    super();
    const po = options.processorOptions ?? {};
    this.cap = Math.ceil((sampleRate * KEEP_MS) / 1000);
    this.buf = new Float32Array(this.cap * 2);
    this.target = po.targetFrames ?? Math.round(sampleRate * 0.02);
    this.targetMin = po.floorFrames ?? Math.round(sampleRate * 0.0105);
    this.targetMax = Math.round(sampleRate * 0.04);
    this.auto = po.auto ?? true;

    this.port.onmessage = (e: MessageEvent<InMsg>) => {
      const msg = e.data;
      if (msg.type === "pcm") this.push(msg.data);
      else if (msg.type === "target") {
        this.targetMin = msg.floorFrames;
        this.target = msg.frames;
        this.auto = msg.auto;
        this.trim(); // apply immediately
      } else if (msg.type === "reset") {
        this.avail = 0;
        this.rd = this.wr = 0;
        this.running = false;
      }
    };
  }

  private push(i16: Int16Array): void {
    const frames = i16.length >> 1;
    if (frames <= 0) return;
    // Overflow: keep the newest window, drop the oldest.
    if (this.avail + frames > this.cap) {
      const drop = this.avail + frames - this.cap;
      this.skip(drop);
    }
    for (let i = 0; i < frames; i++) {
      const dst = ((this.wr + i) % this.cap) * 2;
      this.buf[dst] = i16[i * 2] / 32768;
      this.buf[dst + 1] = i16[i * 2 + 1] / 32768;
    }
    this.wr = (this.wr + frames) % this.cap;
    this.avail += frames;
  }

  private skip(n: number): void {
    const drop = Math.min(n, this.avail);
    if (drop <= 0) return;
    this.rd = (this.rd + drop) % this.cap;
    this.avail -= drop;
    this.dropped += drop;
  }

  // Drift control: keep the fill at target.  Allow ~12 ms of slack above it
  // (a single 512-frame block is ~10.7 ms) so normal block arrival does not
  // cause skipping, then trim the excess.
  private trim(): void {
    const slack = Math.round(sampleRate * 0.012);
    if (this.avail > this.target + slack) {
      this.skip(this.avail - this.target);
    }
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] ?? out[0];
    const n = L.length;

    if (!this.running) {
      if (this.avail >= this.target) this.running = true;
      else {
        L.fill(0);
        R.fill(0);
        return true;
      }
    }

    if (this.avail < n) {
      this.underruns++;
      // starved: grow by 3 ms (cap 40 ms) and back off lowering for ~8 s
      this.target = Math.min(this.target + Math.round(sampleRate * 0.003), this.targetMax);
      this.downPause = 64; // 8 s at 8 stats/s
      this.stableTicks = 0;
      L.fill(0);
      R.fill(0);
      return true;
    }

    for (let i = 0; i < n; i++) {
      const src = ((this.rd + i) % this.cap) * 2;
      const l = this.buf[src];
      const r = this.buf[src + 1];
      L[i] = l;
      R[i] = r;
      const a = l < 0 ? -l : l;
      const b = r < 0 ? -r : r;
      const p = a > b ? a : b;
      if (p > this.peak) this.peak = p;
    }
    this.rd = (this.rd + n) % this.cap;
    this.avail -= n;

    this.trim();

    // Report ~8x per second.
    this.sinceReport += n;
    if (this.sinceReport >= sampleRate / 8) {
      if (this.auto) {
        if (this.downPause > 0) this.downPause--;
        else {
          this.stableTicks++;
          if (this.stableTicks >= 32) {
            // 4 s with no underrun: try 1 ms lower (never below floor)
            this.stableTicks = 0;
            const step = Math.round(sampleRate * 0.001);
            if (this.target - step >= this.targetMin) this.target -= step;
          }
        }
      }
      const stats: PcmStats = {
        type: "stats",
        targetMs: (this.target / sampleRate) * 1000,
        bufferMs: (this.avail / sampleRate) * 1000,
        underruns: this.underruns,
        dropped: this.dropped,
        peak: this.peak,
      };
      this.port.postMessage(stats);
      this.sinceReport = 0;
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor("pcm-player", PcmPlayer);
