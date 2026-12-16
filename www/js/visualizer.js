/**
 * LucaMusic Fluid Silk-Wave Audio Visualizer
 * On iOS, animates smoothly without hijacking <audio> via AudioContext so
 * direct YouTube CDN streams play without CORS restrictions and continue
 * playing reliably when the iPhone screen locks.
 */
class AudioVisualizer {
  constructor(audioElement, canvasElement) {
    this.audio = audioElement;
    this.canvas = canvasElement;
    this.ctx = canvasElement.getContext('2d');
    this.equalizerGains = { bass: 0, mid: 0, treble: 0 };
    this.animationId = null;
    this.isVisible = true;
    this.numPoints = 24;
    this.smoothedPrimary = new Float32Array(this.numPoints);
    this.smoothedSecondary = new Float32Array(this.numPoints);
    this.nativeSpectrum = null;
    this.lastNativeSpectrumAt = 0;
    this.lastRenderTime = performance.now();
    this.phase = 0;

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stop();
      } else if (!this.audio.paused) {
        this.start();
      }
    });
  }

  init() {}

  setEqualizerBand(name, gain) {
    if (name in this.equalizerGains) {
      this.equalizerGains[name] = Math.max(-12, Math.min(12, Number(gain) || 0));
    }
  }

  setNativeSpectrum(bins) {
    if (Array.isArray(bins) && bins.length > 0) {
      this.nativeSpectrum = bins;
      this.lastNativeSpectrumAt = performance.now();
    }
  }

  start() {
    if (!this.animationId && this.isVisible && !document.hidden) {
      this.lastRenderTime = performance.now();
      this.render();
    }
  }

  stop() {
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = null;
      this.clear();
    }
  }

  clear() {
    if (this.ctx) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  drawSmoothRibbon(points, baseY, strokeStyle, fillTopAlpha, lineWidth, glowBlur) {
    const ctx = this.ctx;
    const width = this.canvas.width;
    const height = this.canvas.height;
    if (points.length < 2) return;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);

    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const midX = (p0.x + p1.x) * 0.5;
      const midY = (p0.y + p1.y) * 0.5;
      ctx.quadraticCurveTo(p0.x, p0.y, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);

    if (glowBlur > 0) {
      ctx.shadowColor = 'rgba(255, 255, 255, 0.55)';
      ctx.shadowBlur = glowBlur;
    }
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.lineTo(width, height);
    ctx.lineTo(0, height);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, `rgba(255, 255, 255, ${fillTopAlpha})`);
    grad.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  }

  render(now = performance.now()) {
    this.animationId = requestAnimationFrame((t) => this.render(t));
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastRenderTime) / 1000));
    this.lastRenderTime = now;
    if (!this.ctx || !this.audio || this.audio.paused) return;

    const width = this.canvas.width;
    const height = this.canvas.height;
    this.ctx.clearRect(0, 0, width, height);

    const rate = Number(this.audio.playbackRate) || 1.0;
    this.phase += 3.9 * dt * rate;
    const baseY = height - 3;
    const maxAmp = height - 7;
    const n = this.numPoints;
    const useNative = Boolean(this.nativeSpectrum && (now - this.lastNativeSpectrumAt) < 400);
    const alpha1 = 1 - Math.exp(-(useNative ? 21.0 : 14.5) * dt);
    const alpha2 = 1 - Math.exp(-(useNative ? 14.5 : 10.5) * dt);

    const primaryPts = [];
    const secondaryPts = [];

    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const x = t * width;
      const edgeWindow = Math.pow(Math.sin(t * Math.PI), 0.55);

      let target1 = 0;
      let target2 = 0;

      if (useNative) {
        const bins = this.nativeSpectrum;
        const normPos = 1 - Math.abs(t * 2 - 1);
        const fIdx = normPos * (bins.length - 1);
        const i0 = Math.floor(fIdx);
        const i1 = Math.min(bins.length - 1, i0 + 1);
        const frac = fIdx - i0;
        const specVal = (Number(bins[i0]) || 0) * (1 - frac) + (Number(bins[i1]) || 0) * frac;

        const offsetIdx = (i * 5) % bins.length;
        const secSpec = Number(bins[offsetIdx]) || 0;
        const ripple = 0.85 + 0.15 * Math.sin(this.phase + t * Math.PI * 3);

        target1 = Math.min(1, specVal * 1.12 * ripple) * edgeWindow;
        target2 = Math.min(1, secSpec * 0.92 * (0.85 + 0.15 * Math.cos(this.phase * 1.3 - t * 4))) * edgeWindow;
      } else {
        const waveA = 0.5 + 0.5 * Math.sin(this.phase * 1.4 + t * Math.PI * 3.2);
        const waveB = 0.5 + 0.5 * Math.cos(this.phase * 2.1 - t * Math.PI * 4.5);
        const pulse = 0.72 + 0.28 * Math.sin(this.phase * 0.85);
        target1 = (0.34 + 0.52 * waveA * pulse) * edgeWindow;
        target2 = (0.28 + 0.44 * waveB * pulse) * edgeWindow;
      }

      this.smoothedPrimary[i] += (target1 - this.smoothedPrimary[i]) * alpha1;
      this.smoothedSecondary[i] += (target2 - this.smoothedSecondary[i]) * alpha2;

      primaryPts.push({
        x,
        y: baseY - Math.max(1.5, this.smoothedPrimary[i] * maxAmp)
      });
      secondaryPts.push({
        x,
        y: baseY - Math.max(1.0, this.smoothedSecondary[i] * maxAmp)
      });
    }

    this.drawSmoothRibbon(secondaryPts, baseY, 'rgba(255, 255, 255, 0.34)', 0.08, 1.25, 0);
    this.drawSmoothRibbon(primaryPts, baseY, 'rgba(255, 255, 255, 0.90)', 0.18, 1.75, 9);
  }
}

window.AudioVisualizer = AudioVisualizer;
