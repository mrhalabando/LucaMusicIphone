/**
 * LucaMusic Real-Time Synchronized Lyrics Engine
 * Features 60fps continuous camera glide, natural vocal phrase timing,
 * instrumental break detection, and smooth word-by-word progressive fade
 */
class LyricsEngine {
  constructor(containerElement, songTitleElement, songArtistElement) {
    this.container = containerElement;
    this.viewport = document.getElementById('lyricsViewport') || containerElement?.parentElement;
    this.titleElem = songTitleElement;
    this.artistElem = songArtistElement;
    this.lyricsData = null;
    this.activeLineIndex = -2;
    this.audioElement = null;
    this.lineRecords = [];
    this.currentSongKey = '';

    // Smooth camera glide state
    this.currentScrollY = 0;
    this.targetScrollY = 0;
    this.userScrollOverrideUntil = 0;
    this.lastTickTime = performance.now();
    this.rafId = null;

    this.initWheelSupport();
    this.startLoop();

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (this.rafId) {
          cancelAnimationFrame(this.rafId);
          this.rafId = null;
        }
      } else {
        this.startLoop();
      }
    });
  }

  initWheelSupport() {
    if (!this.viewport) return;
    this.viewport.addEventListener('wheel', (e) => {
      if (!this.lyricsData || !this.lyricsData.synced) return;
      e.preventDefault();
      e.stopPropagation();
      this.userScrollOverrideUntil = performance.now() + 2600;
      const maxScroll = Math.max(0, this.container.scrollHeight - this.viewport.clientHeight);
      this.targetScrollY = Math.max(0, Math.min(maxScroll, this.targetScrollY + e.deltaY * 0.75));
    }, { passive: false });

    // Touch swipe scrolling for iPhone lyrics view
    let touchStartY = 0;
    let touchStartTarget = 0;
    this.viewport.addEventListener('touchstart', (e) => {
      if (!this.lyricsData || !this.lyricsData.synced || !e.touches.length) return;
      touchStartY = e.touches[0].clientY;
      touchStartTarget = this.targetScrollY;
      this.userScrollOverrideUntil = performance.now() + 3000;
    }, { passive: true });

    this.viewport.addEventListener('touchmove', (e) => {
      if (!this.lyricsData || !this.lyricsData.synced || !e.touches.length) return;
      const dy = touchStartY - e.touches[0].clientY;
      const maxScroll = Math.max(0, this.container.scrollHeight - this.viewport.clientHeight);
      this.targetScrollY = Math.max(0, Math.min(maxScroll, touchStartTarget + dy));
      this.userScrollOverrideUntil = performance.now() + 3000;
    }, { passive: true });
  }

  setAudioElement(audio) {
    this.audioElement = audio;
    audio.addEventListener('seeked', () => {
      this.userScrollOverrideUntil = 0;
      this.activeLineIndex = -2;
    });
  }

  startLoop() {
    if (this.rafId || document.hidden) return;
    this.lastTickTime = performance.now();
    const step = (now) => {
      if (document.hidden) {
        this.rafId = null;
        return;
      }
      this.tick(now);
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  async loadLyrics(song) {
    if (!song) return;
    const songKey = `${song.title || ''}__${song.artist || ''}`;
    if (this.currentSongKey === songKey && this.lyricsData) {
      return;
    }
    this.currentSongKey = songKey;

    if (this.titleElem) this.titleElem.textContent = song.title;
    if (this.artistElem) this.artistElem.textContent = song.artist;
    this.container.style.transform = 'translate3d(0, 0, 0)';
    this.container.innerHTML = '<div class="spinner"></div>';
    this.lyricsData = null;
    this.lineRecords = [];
    this.activeLineIndex = -2;
    this.currentScrollY = 0;
    this.targetScrollY = 0;

    try {
      const songDur = Number(song.duration);
      const actualDur = Math.round(
        Number.isFinite(songDur) && songDur > 0
          ? songDur
          : ((this.audioElement && this.audioElement.duration && isFinite(this.audioElement.duration))
              ? this.audioElement.duration
              : 0)
      );
      const resp = await fetch(`/api/lyrics?title=${encodeURIComponent(song.title)}&artist=${encodeURIComponent(song.artist)}&duration=${actualDur}`);
      const data = await resp.json();
      if (this.currentSongKey !== songKey) return;
      this.lyricsData = data;
      this.render();
    } catch (e) {
      console.warn("Failed to load lyrics:", e);
      this.container.innerHTML = '<div class="lyrics-empty-state">No lyrics available for this track.</div>';
    }
  }

  estimateWordWeight(wordText) {
    const clean = wordText.replace(/[^a-zA-Z0-9']/g, '');
    const vowelGroups = (clean.match(/[aeiouyAEIOUY]+/g) || []).length;
    const syllables = Math.max(1, vowelGroups);
    let weight = 0.8 + syllables * 0.65 + clean.length * 0.12;
    // Account for natural micro-pauses after punctuation inside a line
    if (/[,;:\-—]$/.test(wordText)) {
      weight += 1.15;
    } else if (/[.!?]$/.test(wordText)) {
      weight += 0.75;
    }
    return weight;
  }

  render() {
    this.lineRecords = [];
    this.activeLineIndex = -2;
    this.currentScrollY = 0;
    this.targetScrollY = 0;
    this.container.style.transform = 'translate3d(0, 0, 0)';

    if (!this.lyricsData || !this.lyricsData.found) {
      this.container.innerHTML = '<div class="lyrics-empty-state">No lyrics found for this song.</div>';
      return;
    }

    if (this.lyricsData.instrumental) {
      this.container.innerHTML = '<div class="lyrics-empty-state">Instrumental Track</div>';
      return;
    }

    // Synced Lyrics (LRC) with syllable-weighted & instrumental-aware word fade
    if (this.lyricsData.synced && this.lyricsData.synced.length > 0) {
      this.container.innerHTML = '';
      const synced = this.lyricsData.synced;

      synced.forEach((line, index) => {
        const lineDiv = document.createElement('div');
        lineDiv.className = 'lyric-line';
        lineDiv.dataset.index = index;
        lineDiv.dataset.time = line.time;

        const rawText = (line.text || '').trim();
        const words = rawText ? rawText.split(/\s+/) : ['...'];
        const nextLineTime = (index + 1 < synced.length)
          ? synced[index + 1].time
          : (line.time + 4.0);
        const gapToNext = Math.max(0.5, nextLineTime - line.time);

        // Estimate realistic vocal phrase duration so words never crawl across instrumental breaks
        const cleanCharCount = rawText.replace(/\s+/g, '').length;
        const naturalVocalDur = Math.max(
          0.75,
          Math.min(4.4, 0.22 + words.length * 0.28 + cleanCharCount * 0.032)
        );

        let vocalDur;
        if (typeof line.end_time === 'number' && line.end_time > line.time) {
          vocalDur = Math.min(line.end_time - line.time, naturalVocalDur * 1.35, gapToNext * 0.92);
        } else {
          vocalDur = Math.min(gapToNext * 0.86, naturalVocalDur);
        }
        vocalDur = Math.max(0.45, vocalDur);
        const vocalEndTime = line.time + vocalDur;

        const wordSpans = [];
        const hasInlineWordTimes = Array.isArray(line.words) && line.words.length === words.length;

        let totalWeight = 0;
        const weights = words.map(w => {
          const wt = this.estimateWordWeight(w);
          totalWeight += wt;
          return wt;
        });

        let cumulative = 0;
        words.forEach((wordText, wIdx) => {
          const span = document.createElement('span');
          span.className = 'lyric-word';
          span.textContent = wordText;
          lineDiv.appendChild(span);
          if (wIdx < words.length - 1) {
            lineDiv.appendChild(document.createTextNode(' '));
          }

          let startFrac = cumulative / totalWeight;
          cumulative += weights[wIdx];
          let endFrac = cumulative / totalWeight;

          if (hasInlineWordTimes) {
            const wStart = Math.max(0, line.words[wIdx].time - line.time);
            const wEnd = (wIdx + 1 < line.words.length)
              ? Math.max(wStart + 0.08, line.words[wIdx + 1].time - line.time)
              : vocalDur;
            startFrac = Math.min(0.96, wStart / vocalDur);
            endFrac = Math.min(1.0, Math.max(startFrac + 0.04, wEnd / vocalDur));
          }

          wordSpans.push({
            el: span,
            startFrac,
            endFrac
          });
        });

        lineDiv.addEventListener('click', () => {
          if (this.audioElement) {
            this.userScrollOverrideUntil = 0;
            this.audioElement.currentTime = line.time;
          }
        });

        this.container.appendChild(lineDiv);

        this.lineRecords.push({
          el: lineDiv,
          startTime: line.time,
          endTime: vocalEndTime,
          nextLineTime,
          words: wordSpans
        });
      });
      return;
    }

    // Plain Lyrics fallback
    if (this.lyricsData.plain) {
      this.container.innerHTML = `<div class="lyric-plain">${this.escapeHtml(this.lyricsData.plain)}</div>`;
      return;
    }

    this.container.innerHTML = '<div class="lyrics-empty-state">No lyrics found for this song.</div>';
  }

  setWordFade(wordEl, alpha, liftPx = 0, glowAlpha = 0) {
    wordEl.style.color = `rgba(255, 255, 255, ${alpha})`;
    wordEl.style.transform = `translateY(${liftPx}px)`;
    wordEl.style.textShadow = glowAlpha > 0.02
      ? `0 0 14px rgba(255, 255, 255, ${glowAlpha})`
      : 'none';
  }

  syncImmediately() {
    this.userScrollOverrideUntil = 0;
    this.activeLineIndex = -2;
    this.tick();
    if (Math.abs(this.targetScrollY - this.currentScrollY) > 0.5) {
      this.currentScrollY = this.targetScrollY;
      this.container.style.transform = `translate3d(0, ${-this.currentScrollY.toFixed(2)}px, 0)`;
    }
  }

  tick(now = performance.now()) {
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTickTime) / 1000));
    this.lastTickTime = now;
    if (!this.lineRecords.length || !this.audioElement) return;
    if (!this.viewport || this.viewport.offsetParent === null) return;

    const currentTime = this.audioElement.currentTime;
    let currentIdx = -1;

    for (let i = 0; i < this.lineRecords.length; i++) {
      if (currentTime >= this.lineRecords[i].startTime) {
        currentIdx = i;
      } else {
        break;
      }
    }

    // Update active line and reset non-active lines
    if (currentIdx !== this.activeLineIndex) {
      this.activeLineIndex = currentIdx;
      this.lineRecords.forEach((rec, idx) => {
        const isIntroUpcoming = currentIdx === -1 && idx === 0;
        const isActive = idx === currentIdx || isIntroUpcoming;
        const isPast = currentIdx !== -1 && idx < currentIdx;

        rec.el.classList.toggle('active', isActive);
        rec.el.classList.toggle('past', isPast);

        if (!isActive) {
          const fillAlpha = isPast ? '0.32' : '0.22';
          for (let w = 0; w < rec.words.length; w++) {
            this.setWordFade(rec.words[w].el, fillAlpha, 0, 0);
          }
        } else if (isIntroUpcoming) {
          for (let w = 0; w < rec.words.length; w++) {
            this.setWordFade(rec.words[w].el, '0.42', 0, 0);
          }
        }
      });
    }

    // Smooth word-by-word fade inside the active line
    if (currentIdx !== -1) {
      const activeRec = this.lineRecords[currentIdx];
      const spanDur = Math.max(0.35, activeRec.endTime - activeRec.startTime);
      const elapsed = currentTime - activeRec.startTime;
      const lineProgress = Math.max(0, Math.min(1, elapsed / spanDur));

      // Detect if the vocal phrase has finished and the song is now in an instrumental gap
      const postVocalIdle = Math.max(0, currentTime - activeRec.endTime);
      const idleFade = postVocalIdle > 0.6
        ? Math.max(0.35, 1 - (postVocalIdle - 0.6) * 0.45)
        : 1.0;

      for (let w = 0; w < activeRec.words.length; w++) {
        const wordObj = activeRec.words[w];
        const wordSpan = Math.max(0.05, wordObj.endFrac - wordObj.startFrac);
        // Tighter, crisp syllable-matched feather window so words highlight right as spoken
        const raw = (lineProgress - wordObj.startFrac + wordSpan * 0.12) / (wordSpan * 1.12);
        const p = Math.max(0, Math.min(1, raw));
        const eased = p * p * (3 - 2 * p);

        const baseAlpha = 0.26 + eased * 0.74 * idleFade;
        const alpha = baseAlpha.toFixed(3);
        const lift = (-eased * 1.4 * idleFade).toFixed(2);
        const glow = (eased * 0.30 * idleFade).toFixed(3);
        this.setWordFade(wordObj.el, alpha, lift, Number(glow));
      }

      // Compute target camera Y so active line glides smoothly to the upper-middle of viewport
      if (this.viewport && performance.now() > this.userScrollOverrideUntil) {
        const viewportH = this.viewport.clientHeight || 420;
        const lineCenter = activeRec.el.offsetTop + activeRec.el.offsetHeight * 0.5;
        const desiredY = Math.max(0, lineCenter - viewportH * 0.34);
        this.targetScrollY = desiredY;
      }
    }

    // Continuous frame-rate-independent damped spring interpolation (60Hz/120Hz ProMotion)
    const diff = this.targetScrollY - this.currentScrollY;
    if (Math.abs(diff) > 0.1) {
      const factor = 1 - Math.exp(-6.5 * dt);
      this.currentScrollY += diff * factor;
      this.container.style.transform = `translate3d(0, ${-this.currentScrollY.toFixed(2)}px, 0)`;
    }
  }

  escapeHtml(str) {
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
}

window.LyricsEngine = LyricsEngine;
