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

  start() {
    if (!this.animationId && this.isVisible && !document.hidden) {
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

  render() {
    this.animationId = requestAnimationFrame(() => this.render());
    if (!this.ctx || !this.audio || this.audio.paused) return;

    const width = this.canvas.width;
    const height = this.canvas.height;
    this.ctx.clearRect(0, 0, width, height);

    const rate = Number(this.audio.playbackRate) || 1.0;
    this.phase += 0.065 * rate;
    const baseY = height - 3;
    const maxAmp = height - 7;
    const n = this.numPoints;

    const primaryPts = [];
    const secondaryPts = [];

    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const x = t * width;
      const edgeWindow = Math.pow(Math.sin(t * Math.PI), 0.55);

      const waveA = 0.5 + 0.5 * Math.sin(this.phase * 1.4 + t * Math.PI * 3.2);
      const waveB = 0.5 + 0.5 * Math.cos(this.phase * 2.1 - t * Math.PI * 4.5);
      const pulse = 0.72 + 0.28 * Math.sin(this.phase * 0.85);

      const target1 = (0.34 + 0.52 * waveA * pulse) * edgeWindow;
      const target2 = (0.28 + 0.44 * waveB * pulse) * edgeWindow;

      this.smoothedPrimary[i] += (target1 - this.smoothedPrimary[i]) * 0.22;
      this.smoothedSecondary[i] += (target2 - this.smoothedSecondary[i]) * 0.16;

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
