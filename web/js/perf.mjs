// Frame-time measurement. Ring buffer of requestAnimationFrame intervals.
// In the browser console: peperunPerf.stats()  → { frames, fps, avgMs, p95Ms, p99Ms, longFrames, ticksPerFrame, droppedMs }
// Add ?perf=1 to the URL for a live overlay.

export class FrameMeter {
  constructor(size = 600) {
    this.size = size;
    this.buf = new Float64Array(size);
    this.ticks = new Uint8Array(size);
    this.n = 0;
    this.i = 0;
    this.last = null;
  }

  sample(nowMs, ticks = 0) {
    if (this.last != null) {
      this.buf[this.i] = nowMs - this.last;
      this.ticks[this.i] = Math.min(255, ticks);
      this.i = (this.i + 1) % this.size;
      this.n = Math.min(this.size, this.n + 1);
    }
    this.last = nowMs;
  }

  reset() { this.n = 0; this.i = 0; this.last = null; }

  stats() {
    const n = this.n;
    if (!n) return { frames: 0, fps: 0, avgMs: 0, p95Ms: 0, p99Ms: 0, longFrames: 0, ticksPerFrame: 0 };
    const arr = Array.from(this.buf.subarray(0, n)).sort((a, b) => a - b);
    const sum = arr.reduce((a, b) => a + b, 0);
    let t = 0;
    for (let k = 0; k < n; k++) t += this.ticks[k];
    const q = (p) => arr[Math.min(n - 1, Math.floor(p * n))];
    const r = (x) => Math.round(x * 100) / 100;
    return {
      frames: n,
      fps: r(1000 / (sum / n)),
      avgMs: r(sum / n),
      p95Ms: r(q(0.95)),
      p99Ms: r(q(0.99)),
      longFrames: arr.filter((x) => x > 20).length, // >20 ms ⇒ missed a 60 Hz vsync
      ticksPerFrame: r(t / n),
    };
  }
}
