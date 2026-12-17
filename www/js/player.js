/**
 * Native Swift AVPlayer + 3-Band EQ + Hardware Volume Proxy for iOS Capacitor
 * Exposes HTMLAudioElement-compatible events & properties so LyricsEngine, Seekbar,
 * Visualizer, and MusicVideoBackdrop work seamlessly without WKWebView restrictions.
 */
class NativeAudioProxy {
  constructor(plugin) {
    this.plugin = plugin;
    this.listeners = new Map();
    this._currentTime = 0;
    this._lastSyncAt = performance.now();
    this._duration = 0;
    this._paused = true;
    this._volume = 0.8;
    this._playbackRate = 1.0;
    this._preservesPitch = false;
    this._src = '';

    this.onRemoteCommand = null;
    this.onVolumeChange = null;
    this.onSpectrum = null;

    const listen = (event, handler) => {
      if (this.plugin && typeof this.plugin.addListener === 'function') {
        this.plugin.addListener(event, handler);
      } else if (window.Capacitor && typeof window.Capacitor.addListener === 'function') {
        window.Capacitor.addListener('LucaAudio', event, handler);
      }
    };

    listen('timeUpdate', (d) => {
      if (!d) return;
      this._currentTime = Math.max(0, Number(d.currentTime) || 0);
      this._lastSyncAt = performance.now();
      if (Number.isFinite(Number(d.duration)) && Number(d.duration) > 0) {
        this._duration = Number(d.duration);
      }
      if (typeof d.isPlaying === 'boolean') {
        this._paused = !d.isPlaying;
      }
      if (Number.isFinite(Number(d.rate)) && Number(d.rate) > 0) {
        this._playbackRate = Number(d.rate);
      }
      this._emit('timeupdate', {});
    });

    listen('loadedmetadata', (d) => {
      if (d && Number.isFinite(Number(d.duration)) && Number(d.duration) > 0) {
        this._duration = Number(d.duration);
      }
      this._emit('loadedmetadata', {});
    });

    listen('play', () => {
      this._paused = false;
      this._lastSyncAt = performance.now();
      this._emit('play', {});
    });

    listen('pause', () => {
      this._paused = true;
      this._lastSyncAt = performance.now();
      this._emit('pause', {});
    });

    listen('seeked', (d) => {
      if (d && Number.isFinite(Number(d.currentTime))) {
        this._currentTime = Math.max(0, Number(d.currentTime));
        this._lastSyncAt = performance.now();
      }
      this._emit('seeked', {});
    });

    listen('ended', () => {
      this._paused = true;
      this._emit('ended', {});
    });

    listen('error', (d) => {
      this._paused = true;
      this._emit('error', d || {});
    });

    listen('remoteCommand', (d) => {
      if (this.onRemoteCommand && d?.action) this.onRemoteCommand(d.action);
    });

    listen('volumeChange', (d) => {
      if (d && Number.isFinite(Number(d.volume))) {
        this._volume = Math.max(0, Math.min(1, Number(d.volume)));
        if (this.onVolumeChange) this.onVolumeChange(this._volume);
      }
    });

    listen('spectrum', (d) => {
      if (this.onSpectrum && Array.isArray(d?.bins)) {
        this.onSpectrum(d.bins);
      }
    });
  }

  _invoke(method, args = {}) {
    try {
      if (this.plugin && typeof this.plugin[method] === 'function') {
        return Promise.resolve(this.plugin[method](args));
      }
      if (window.Capacitor && typeof window.Capacitor.nativePromise === 'function') {
        return Promise.resolve(window.Capacitor.nativePromise('LucaAudio', method, args));
      }
      return Promise.resolve({});
    } catch (e) {
      return Promise.reject(e);
    }
  }

  _withTimeout(promise, ms, label = 'operation') {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`${label} timed out`));
        }
      }, ms);
      Promise.resolve(promise).then(
        (val) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(val);
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      );
    });
  }

  _emit(event, payload) {
    const list = this.listeners.get(event);
    if (!list) return;
    list.forEach(fn => {
      try { fn(payload); } catch (e) { console.warn('Audio listener error:', e); }
    });
  }

  addEventListener(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(fn);
  }

  get src() { return this._src; }
  set src(v) { this._src = v || ''; }
  get paused() { return this._paused; }
  get duration() { return this._duration; }
  get volume() { return this._volume; }
  set volume(v) {
    const clamped = Math.max(0, Math.min(1, Number(v) || 0));
    this._volume = clamped;
    this._invoke('setVolume', { volume: clamped }).catch(() => {});
  }
  get playbackRate() { return this._playbackRate; }
  set playbackRate(r) {
    const clamped = Math.max(0.5, Math.min(2.0, Number(r) || 1.0));
    this._playbackRate = clamped;
    this._invoke('setRate', { rate: clamped }).catch(() => {});
  }
  get preservesPitch() { return this._preservesPitch; }
  set preservesPitch(v) { this._preservesPitch = Boolean(v); }
  get currentTime() {
    if (this._paused) return this._currentTime;
    const elapsedSec = Math.max(0, (performance.now() - this._lastSyncAt) / 1000) * (this._playbackRate || 1.0);
    const est = this._currentTime + elapsedSec;
    return this._duration > 0 ? Math.min(est, this._duration) : est;
  }
  set currentTime(sec) {
    const dur = this._duration;
    const clamped = Math.max(0, dur > 0 ? Math.min(Number(sec) || 0, dur) : (Number(sec) || 0));
    this._currentTime = clamped;
    this._lastSyncAt = performance.now();
    this._invoke('seek', { time: clamped }).catch(() => {});
  }

  load() {}

  async loadTrack(options) {
    this._currentTime = 0;
    this._lastSyncAt = performance.now();
    this._duration = Number(options.duration) || 0;
    this._src = options.url || '';
    const payload = { ...options, useCookies: Boolean(options?.useCookies) };
    const res = await this._withTimeout(this._invoke('loadTrack', payload), 8000, 'loadTrack');
    if (res && Number.isFinite(Number(res.duration)) && Number(res.duration) > 0) {
      this._duration = Number(res.duration);
    }
    return res;
  }

  prefetchTrack(options) {
    return this._invoke('prefetchTrack', options).catch(() => {});
  }

  stop() {
    this._paused = true;
    this._currentTime = 0;
    this._lastSyncAt = performance.now();
    return this._invoke('stop', {}).catch(() => {});
  }

  setVisualizerActive(active) {
    return this._invoke('setVisualizerActive', { active: Boolean(active) }).catch(() => {});
  }

  setEqualizer(gains) {
    return this._invoke('setEqualizer', {
      bass: Number(gains?.bass) || 0,
      mid: Number(gains?.mid) || 0,
      treble: Number(gains?.treble) || 0
    }).catch(() => {});
  }

  setVolumeDirect(val, isDragging = false) {
    const clamped = Math.max(0, Math.min(1, Number(val) || 0));
    this._volume = clamped;
    return this._invoke('setVolume', { volume: clamped, isDragging: Boolean(isDragging) }).catch(() => {});
  }

  hasCachedTrack(videoId) {
    return this._invoke('hasCachedTrack', { videoId: String(videoId || '') })
      .then(r => Boolean(r?.cached))
      .catch(() => false);
  }

  getState() {
    return this._invoke('getState', {});
  }

  haptic(style = 'light') {
    return this._invoke('haptic', { style }).catch(() => {});
  }

  play() {
    this._paused = false;
    this._lastSyncAt = performance.now();
    return this._invoke('play', {});
  }

  pause() {
    this._paused = true;
    this._lastSyncAt = performance.now();
    return this._invoke('pause', {}).catch(() => {});
  }
}

/**
 * LucaMusic HTML5 + Native iOS Audio Engine, Blurred Music Video Backdrop & State Controller
 */
class MusicPlayer {
  constructor() {
    const htmlAudio = document.getElementById('audioEngine');
    const nativePlugin = (window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.LucaAudio)
      ? window.Capacitor.Plugins.LucaAudio
      : null;
    this.nativeAudio = nativePlugin ? new NativeAudioProxy(nativePlugin) : null;
    this.htmlAudio = htmlAudio;
    this.audio = this.nativeAudio || htmlAudio;
    this.expectedTrackDuration = 0;
    this.currentTrack = null;
    this.queue = [];
    this.originalQueue = [];
    this.currentIndex = -1;
    this.isPlaying = false;
    this.isLoadingTrack = false;
    this.pausedByUserDuringLoad = false;
    this.isShuffle = false;
    this.repeatMode = 'none'; // 'none' | 'all' | 'one'
    this.volume = 0.8;
    this.isMuted = false;
    this.visualizer = null;
    this.lyricsEngine = null;

    // Blurred Music Video Background State (On by Default)
    this.videoBgEnabled = true;
    this.currentVideoSession = 0;

    // Dragging & 120Hz smooth control state
    this.isSeeking = false;
    this.seekPreviewTime = 0;
    this.seekLockUntil = 0;
    this.lastFormattedTimeSec = -1;
    this.progressRafId = null;
    this.isChangingVolume = false;
    this.volumeSyncIgnoreUntil = 0;
    this.mvDelayTimer = null;
    this.prefetchTimer = null;
    this._retriedFreshForSession = false;
    this._rateThrottleAt = 0;
    this._ratePendingTimer = null;
    this._eqThrottleAt = 0;
    this._eqPendingTimer = null;
    this._lastRateDetentSnap = false;
    this._eqDetentSnap = { bass: false, mid: false, treble: false };
    this.currentPlaySession = 0;
    this.consecutiveFailures = 0;
    this.isFetchingRadio = false;

    this.initElements();
    this.bindEvents();
    this.setupSliders();
    this.initMiniplayerSwipe();
    if (this.nativeAudio) {
      this.syncInitialHardwareVolume();
    } else {
      this.setVolume(this.volume);
    }
    this.initVideoBgControls();
    this.initMiniplayerControls();
    this.initSpeedControls();
    this.initEqualizerControls();
    this.setupWindowControls();
    this.setupMediaSession();
  }

  initElements() {
    this.appRoot = document.getElementById('app');
    this.miniplayerBtn = document.getElementById('miniplayerBtn');
    this.videoBgBtn = document.getElementById('videoBgBtn');
    this.artBackdropWrap = document.getElementById('artBackdropWrap');
    this.bgArtImg = document.getElementById('bgArtImg');
    this.videoBackdropWrap = document.getElementById('videoBackdropWrap');
    this.bgMusicVideo = document.getElementById('bgMusicVideo');

    // Player bar elements
    this.playPauseBtn = document.getElementById('playPauseBtn');
    this.playIcon = document.getElementById('playIcon');
    this.pauseIcon = document.getElementById('pauseIcon');
    this.playPauseMorphSvg = document.getElementById('playPauseMorphSvg');
    this.playPauseLiquidGroup = document.getElementById('playPauseLiquidGroup');
    this.playPauseLiquidBlur = document.getElementById('playPauseLiquidBlur');
    this.playPauseMorphLeft = document.getElementById('playPauseMorphLeft');
    this.playPauseMorphRight = document.getElementById('playPauseMorphRight');
    this.playPauseLiquidRipple = document.getElementById('playPauseLiquidRipple');
    this._ppMorphPos = 0;
    this._ppMorphVel = 0;
    this._ppMorphTarget = 0;
    this._ppMorphDir = 1;
    this._ppMorphRaf = null;
    this._ppMorphLastTs = 0;
    this._ppMorphInitialized = true;
    this._ppRippleTimer = null;
    this.renderPlayPauseMorph(0, 0, 1);
    this.shuffleBtn = document.getElementById('shuffleBtn');
    this.prevBtn = document.getElementById('prevBtn');
    this.nextBtn = document.getElementById('nextBtn');
    this.repeatBtn = document.getElementById('repeatBtn');

    this.playerThumb = document.getElementById('playerThumb');
    this.playerTitle = document.getElementById('playerTitle');
    this.playerArtist = document.getElementById('playerArtist');
    this.playerLikeBtn = document.getElementById('playerLikeBtn');

    // Drawer elements
    this.drawerArt = document.getElementById('drawerAlbumArt');
    this.drawerTitle = document.getElementById('drawerTrackTitle');
    this.drawerArtist = document.getElementById('drawerTrackArtist');
    this.queueList = document.getElementById('queueList');
    this.clearQueueBtn = document.getElementById('clearQueueBtn');

    // Sliders
    this.currentTimeElem = document.getElementById('currentTime');
    this.totalDurationElem = document.getElementById('totalDuration');
    this.seekWrapper = document.getElementById('seekWrapper');
    this.seekTrack = document.getElementById('seekTrack');
    this.seekFill = document.getElementById('seekFill');
    this.seekThumb = document.getElementById('seekThumb');
    this.seekTooltip = document.getElementById('seekTooltip');

    this.muteBtn = document.getElementById('muteBtn');
    this.volHighIcon = document.getElementById('volHighIcon');
    this.volMuteIcon = document.getElementById('volMuteIcon');
    this.volumeWrapper = document.getElementById('volumeWrapper');
    this.volumeTrack = document.getElementById('volumeTrack');
    this.volumeFill = document.getElementById('volumeFill');
    this.volumeThumb = document.getElementById('volumeThumb');

    // Visualizer canvas
    const canvas = document.getElementById('visualizerCanvas');
    if (canvas) {
      this.visualizer = new AudioVisualizer(this.audio, canvas);
    }
  }

  updateRangeInputFill(input) {
    if (!input) return;
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const val = parseFloat(input.value || '0');
    const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    input._pendingPct = pct;
    if (input._fillRafPending) return;
    input._fillRafPending = true;
    requestAnimationFrame(() => {
      input._fillRafPending = false;
      const p = input._pendingPct ?? pct;
      input.style.backgroundImage = `linear-gradient(90deg, rgba(255, 255, 255, 0.92) 0%, rgba(255, 255, 255, 0.92) ${p}%, rgba(255, 255, 255, 0.16) ${p}%, rgba(255, 255, 255, 0.16) 100%)`;
    });
  }

  initVideoBgControls() {
    if (this.videoBgBtn) {
      this.videoBgBtn.classList.toggle('active', Boolean(this.videoBgEnabled));

      this.videoBgBtn.addEventListener('click', () => {
        this.videoBgEnabled = !this.videoBgEnabled;
        this.videoBgBtn.classList.toggle('active', this.videoBgEnabled);

        if (!this.videoBgEnabled) {
          this.stopVideoBackground();
          window.app?.showToast("Music video background disabled");
          return;
        }

        if (this.currentTrack) {
          this.loadMusicVideoForTrack(this.currentTrack, true);
        } else {
          window.app?.showToast("Music video background enabled");
        }
      });
    }

    if (this.bgMusicVideo) {
      this.bgMusicVideo.addEventListener('error', () => {
        if (!this.videoBgEnabled) return;
        const fallbackHls = this.bgMusicVideo.dataset.fallbackHls || '';
        if (fallbackHls && this.bgMusicVideo.src !== fallbackHls) {
          this.bgMusicVideo.dataset.fallbackHls = '';
          this.bgMusicVideo.src = fallbackHls;
          this.bgMusicVideo.load();
          return;
        }
        this.stopVideoBackground();
        window.app?.showToast("This song has no music video");
      });
    }
  }

  stopVideoBackground() {
    this.currentVideoSession++;
    this.videoBackdropWrap?.classList.remove('active');
    this.appRoot?.classList.remove('video-bg-active');
    if (this.bgMusicVideo) {
      try {
        this.bgMusicVideo.pause();
        this.bgMusicVideo.removeAttribute('src');
        this.bgMusicVideo.load();
      } catch (e) {}
    }
    this.syncMiniplayerState();
  }

  initMiniplayerControls() {
    if (this.miniplayerBtn) {
      this.miniplayerBtn.addEventListener('click', () => {
        if (window.electronAPI?.toggleMiniplayer) {
          window.electronAPI.toggleMiniplayer();
        }
      });
    }

    if (window.electronAPI?.onMiniplayerVisibility) {
      window.electronAPI.onMiniplayerVisibility((isOpen) => {
        if (this.miniplayerBtn) {
          this.miniplayerBtn.classList.toggle('active', Boolean(isOpen));
        }
        if (isOpen) {
          this.syncMiniplayerState();
        }
      });
    }

    if (window.electronAPI?.onMiniplayerAction) {
      window.electronAPI.onMiniplayerAction((payload) => {
        if (!payload || !payload.action) return;
        if (payload.action === 'togglePlay') {
          this.togglePlay();
        } else if (payload.action === 'prev') {
          this.playPrevious();
        } else if (payload.action === 'next') {
          this.playNext();
        } else if (payload.action === 'seek' && typeof payload.time === 'number') {
          this.audio.currentTime = payload.time;
          this.syncMiniplayerState();
        } else if (payload.action === 'requestState') {
          this.syncMiniplayerState();
        }
      });
    }
  }

  syncMiniplayerState() {
    if (!window.electronAPI?.sendMiniplayerState) return;
    const track = this.currentTrack;
    const vId = track ? (track.id || track.video_id) : '';
    const thumb = track
      ? (this.playerThumb?.src && this.playerThumb.style.display !== 'none'
          ? this.playerThumb.src
          : (track.thumbnail || track.thumbnail_url || (vId ? `https://i.ytimg.com/vi/${vId}/hqdefault.jpg` : '')))
      : '';
    const videoActive = Boolean(this.videoBgEnabled && this.videoBackdropWrap?.classList.contains('active') && this.bgMusicVideo?.src);
    window.electronAPI.sendMiniplayerState({
      title: track ? track.title : 'Not Playing',
      artist: track ? track.artist : 'Select a track',
      thumbnail: thumb,
      isPlaying: Boolean(this.isPlaying),
      currentTime: Number(this.audio?.currentTime) || 0,
      duration: Number(this.audio?.duration) || (track?.duration || 0),
      playbackRate: Number(this.playbackRate) || 1.0,
      videoBgActive: videoActive,
      videoUrl: videoActive ? this.bgMusicVideo.src : ''
    });
  }

  async loadMusicVideoForTrack(track, notifyWhenEnabled = false) {
    if (!this.videoBgEnabled || !track || !this.bgMusicVideo) return;
    const vSession = ++this.currentVideoSession;
    const videoId = track.id || track.video_id || '';
    const title = encodeURIComponent(track.title || '');
    const artist = encodeURIComponent(track.artist || '');

    this.videoBackdropWrap?.classList.remove('active');
    this.appRoot?.classList.remove('video-bg-active');

    if (notifyWhenEnabled) {
      window.app?.showToast("Loading music video background...");
    }

    try {
      const resp = await fetch(`/api/music_video/${encodeURIComponent(videoId)}?title=${title}&artist=${artist}`);
      const data = await resp.json();
      if (vSession !== this.currentVideoSession || !this.videoBgEnabled) return;

      if (!data || !data.found || !data.stream_url) {
        this.stopVideoBackground();
        window.app?.showToast("This song has no music video");
        return;
      }

      this.bgMusicVideo.muted = true;
      this.bgMusicVideo.defaultMuted = true;
      this.bgMusicVideo.volume = 0;
      this.bgMusicVideo.dataset.fallbackHls = (data.hls_url && data.hls_url !== data.stream_url) ? data.hls_url : '';
      this.bgMusicVideo.src = data.stream_url;
      this.bgMusicVideo.playbackRate = this.playbackRate || 1.0;
      this.bgMusicVideo.onloadeddata = () => {
        if (vSession !== this.currentVideoSession || !this.videoBgEnabled) return;
        try {
          if (this.audio.currentTime > 0 && this.bgMusicVideo.duration) {
            this.bgMusicVideo.currentTime = this.audio.currentTime % this.bgMusicVideo.duration;
          }
        } catch (e) {}
        this.videoBackdropWrap?.classList.add('active');
        this.appRoot?.classList.add('video-bg-active');
        if (!this.audio.paused && !document.hidden) {
          this.bgMusicVideo.muted = true;
          this.bgMusicVideo.volume = 0;
          this.bgMusicVideo.play().catch(() => {});
        }
        this.syncMiniplayerState();
      };
      this.bgMusicVideo.load();
    } catch (e) {
      if (vSession !== this.currentVideoSession) return;
      this.stopVideoBackground();
      window.app?.showToast("This song has no music video");
    }
  }

  setupWindowControls() {
    const topHeader = document.getElementById('topHeader');
    const minBtn = document.getElementById('winMinBtn');
    const maxBtn = document.getElementById('winMaxBtn');
    const closeBtn = document.getElementById('winCloseBtn');

    // Custom 240Hz spring-tethered window drag & throw physics on topbar
    if (topHeader) {
      let isDraggingWindow = false;
      let activePointerId = null;

      const finishWindowDrag = () => {
        if (!isDraggingWindow) return;
        isDraggingWindow = false;
        if (activePointerId !== null) {
          try {
            if (topHeader.hasPointerCapture(activePointerId)) {
              topHeader.releasePointerCapture(activePointerId);
            }
          } catch (_) {}
          activePointerId = null;
        }
        window.electronAPI?.stopWindowDrag?.();
      };

      topHeader.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.no-drag')) return;
        isDraggingWindow = true;
        activePointerId = e.pointerId;
        try {
          topHeader.setPointerCapture(e.pointerId);
        } catch (_) {}
        window.electronAPI?.startWindowDrag?.();
      });

      topHeader.addEventListener('pointerup', finishWindowDrag);
      topHeader.addEventListener('pointercancel', finishWindowDrag);
      topHeader.addEventListener('lostpointercapture', finishWindowDrag);

      topHeader.addEventListener('dblclick', (e) => {
        if (e.target.closest('.no-drag')) return;
        finishWindowDrag();
        window.electronAPI?.maximize?.();
      });

      window.addEventListener('mouseup', finishWindowDrag);
      window.addEventListener('blur', finishWindowDrag);
    }

    if (minBtn) {
      minBtn.addEventListener('click', () => {
        if (window.electronAPI) {
          window.electronAPI.minimize();
        } else if (window.pywebview && window.pywebview.api) {
          window.pywebview.api.minimize();
        }
      });
    }

    if (maxBtn) {
      maxBtn.addEventListener('click', () => {
        if (window.electronAPI) {
          window.electronAPI.maximize();
        } else if (window.pywebview && window.pywebview.api) {
          window.pywebview.api.toggle_maximize();
        }
      });
    }

    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        if (window.electronAPI) {
          window.electronAPI.close();
        } else if (window.pywebview && window.pywebview.api) {
          window.pywebview.api.close();
        } else {
          window.close();
        }
      });
    }
  }

  syncInitialHardwareVolume() {
    if (!this.nativeAudio) return;
    this.nativeAudio.getState().then((st) => {
      if (st && Number.isFinite(Number(st.volume))) {
        this.applyVolumeUIOnly(Number(st.volume));
      }
    }).catch(() => {});
  }

  renderSliderTrack(track, fill, thumb, ratio) {
    const p = Math.max(0, Math.min(1, Number(ratio) || 0));
    if (fill) {
      fill.style.transform = `scaleX(${p.toFixed(4)})`;
    }
    if (thumb) {
      const trackW = track ? (track.offsetWidth || track.getBoundingClientRect?.().width || 0) : 0;
      if (trackW > 0) {
        thumb.style.left = '';
        thumb.style.setProperty('--thumb-x', `${(trackW * p).toFixed(2)}px`);
      } else {
        thumb.style.left = `${(p * 100).toFixed(2)}%`;
        thumb.style.setProperty('--thumb-x', '0px');
      }
    }
  }

  applyVolumeUIOnly(val, { skipSliderTransform = false } = {}) {
    const clamped = Math.max(0, Math.min(1, Number(val) || 0));
    this.volume = clamped;
    this.volumeWrapper?.classList.toggle('volume-boosted', clamped > 0.675);
    if (!skipSliderTransform) {
      if (this.volumeSliderCtrl) {
        this.volumeSliderCtrl.sync(clamped);
      } else {
        this.renderSliderTrack(this.volumeTrack, this.volumeFill, this.volumeThumb, clamped);
      }
    }
    if (clamped <= 0.004) {
      this.isMuted = true;
      if (this.volHighIcon) this.volHighIcon.style.display = 'none';
      if (this.volMuteIcon) this.volMuteIcon.style.display = 'block';
    } else {
      this.isMuted = false;
      if (this.volHighIcon) this.volHighIcon.style.display = 'block';
      if (this.volMuteIcon) this.volMuteIcon.style.display = 'none';
    }
  }

  getEffectiveDuration() {
    const raw = Number(this.audio?.duration) || 0;
    const exp = Number(this.expectedTrackDuration) || 0;
    if (exp > 1) {
      if (!Number.isFinite(raw) || raw <= 0 || raw > exp * 1.35 || raw < exp * 0.65) {
        return exp;
      }
    }
    return (Number.isFinite(raw) && raw > 0) ? raw : exp;
  }

  startProgressLoop() {
    if (this.progressRafId || !this.isPlaying || document.hidden) return;
    const step = () => {
      if (!this.isPlaying || document.hidden) {
        this.progressRafId = null;
        return;
      }
      if (!this.isSeeking && performance.now() >= this.seekLockUntil) {
        const dur = this.getEffectiveDuration();
        if (dur > 0) {
          const cur = Math.min(dur, Math.max(0, Number(this.audio?.currentTime) || 0));
          this.renderSliderTrack(this.seekTrack, this.seekFill, this.seekThumb, cur / dur);
          const wholeSec = Math.floor(cur);
          if (wholeSec !== this.lastFormattedTimeSec && this.currentTimeElem) {
            this.lastFormattedTimeSec = wholeSec;
            this.currentTimeElem.textContent = this.formatTime(cur);
          }
        }
      }
      this.progressRafId = requestAnimationFrame(step);
    };
    this.progressRafId = requestAnimationFrame(step);
  }

  stopProgressLoop() {
    if (this.progressRafId) {
      cancelAnimationFrame(this.progressRafId);
      this.progressRafId = null;
    }
  }

  attachSmoothSlider({ wrapper, track, fill, thumb, getInitialRatio, canDrag, onDragStart, onPreview, onCommit, onDragEnd }) {
    if (!wrapper || !track) return null;
    let active = false;
    let mode = null; // 'touch' | 'mouse'
    let pointerId = null;
    let cachedRect = null;
    let targetRatio = Math.max(0, Math.min(1, Number(getInitialRatio?.() || 0)));
    let currentRatio = targetRatio;
    let rafId = null;
    let lastFrame = 0;

    const getRect = () => {
      if (cachedRect && cachedRect.width > 0) return cachedRect;
      return track.getBoundingClientRect();
    };

    const ratioFromX = (clientX) => {
      const rect = getRect();
      const width = Math.max(1, rect.width || track.offsetWidth || 1);
      return Math.max(0, Math.min(1, (clientX - rect.left) / width));
    };

    const step = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
      lastFrame = now;
      const follow = 1 - Math.exp(-44 * dt);
      currentRatio += (targetRatio - currentRatio) * follow;
      if (Math.abs(targetRatio - currentRatio) < 0.0008) {
        currentRatio = targetRatio;
      }
      this.renderSliderTrack(track, fill, thumb, currentRatio);
      if (active || Math.abs(targetRatio - currentRatio) >= 0.0008) {
        rafId = requestAnimationFrame(step);
      } else {
        rafId = null;
      }
    };

    const startAnim = () => {
      if (!rafId) {
        lastFrame = performance.now();
        rafId = requestAnimationFrame(step);
      }
    };

    const begin = (clientX, sourceMode, pId) => {
      if (canDrag && !canDrag()) return false;
      active = true;
      mode = sourceMode;
      pointerId = pId;
      cachedRect = track.getBoundingClientRect();
      wrapper.classList.add('dragging');
      if (typeof getInitialRatio === 'function') {
        currentRatio = Math.max(0, Math.min(1, Number(getInitialRatio()) || 0));
      }
      targetRatio = ratioFromX(clientX);
      onDragStart?.(targetRatio, getRect());
      onPreview?.(targetRatio, getRect(), clientX);
      startAnim();
      return true;
    };

    const update = (clientX) => {
      if (!active) return;
      targetRatio = ratioFromX(clientX);
      onPreview?.(targetRatio, getRect(), clientX);
      startAnim();
    };

    const finish = (clientX) => {
      if (!active) return;
      const finalRatio = typeof clientX === 'number' ? ratioFromX(clientX) : targetRatio;
      targetRatio = finalRatio;
      active = false;
      mode = null;
      if (pointerId !== null && pointerId !== undefined) {
        try {
          if (wrapper.hasPointerCapture?.(pointerId)) {
            wrapper.releasePointerCapture(pointerId);
          }
        } catch (_) {}
      }
      pointerId = null;
      wrapper.classList.remove('dragging');
      onCommit?.(finalRatio);
      onDragEnd?.(finalRatio);
      cachedRect = null;
      startAnim();
    };

    wrapper.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      e.stopPropagation();
      begin(e.touches[0].clientX, 'touch', null);
    }, { passive: false });

    wrapper.addEventListener('touchmove', (e) => {
      if (!active || mode !== 'touch' || !e.touches || !e.touches.length) return;
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
      update(e.touches[0].clientX);
    }, { passive: false });

    const onTouchEnd = (e) => {
      if (!active || mode !== 'touch') return;
      e.stopPropagation();
      const t = e.changedTouches && e.changedTouches[0];
      finish(t ? t.clientX : undefined);
    };
    wrapper.addEventListener('touchend', onTouchEnd, { passive: true });
    wrapper.addEventListener('touchcancel', onTouchEnd, { passive: true });

    wrapper.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      if (e.button !== undefined && e.button !== 0) return;
      e.stopPropagation();
      if (!begin(e.clientX, 'mouse', e.pointerId)) return;
      try { wrapper.setPointerCapture?.(e.pointerId); } catch (_) {}
    });

    wrapper.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      if (active && mode === 'mouse') {
        update(e.clientX);
      } else if (!active && canDrag?.()) {
        onPreview?.(ratioFromX(e.clientX), track.getBoundingClientRect(), e.clientX, true);
      }
    });

    window.addEventListener('pointermove', (e) => {
      if (!active || mode !== 'mouse' || e.pointerType === 'touch') return;
      update(e.clientX);
    });

    const onMouseEnd = (e) => {
      if (!active || mode !== 'mouse' || e.pointerType === 'touch') return;
      finish(typeof e.clientX === 'number' ? e.clientX : undefined);
    };
    window.addEventListener('pointerup', onMouseEnd);
    window.addEventListener('pointercancel', onMouseEnd);

    return {
      sync: (ratio) => {
        if (active) return;
        const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
        currentRatio = clamped;
        targetRatio = clamped;
        this.renderSliderTrack(track, fill, thumb, clamped);
      }
    };
  }

  setupSliders() {
    this.seekSliderCtrl = this.attachSmoothSlider({
      wrapper: this.seekWrapper,
      track: this.seekTrack,
      fill: this.seekFill,
      thumb: this.seekThumb,
      getInitialRatio: () => {
        const dur = this.getEffectiveDuration();
        return dur > 0 ? Math.min(1, Math.max(0, (Number(this.audio?.currentTime) || 0) / dur)) : 0;
      },
      canDrag: () => this.getEffectiveDuration() > 0,
      onDragStart: () => {
        this.isSeeking = true;
        this.stopProgressLoop();
        this.triggerHaptic('selection');
      },
      onPreview: (ratio, rect, clientX, isHoverOnly = false) => {
        const dur = this.getEffectiveDuration();
        if (!dur) return;
        const time = ratio * dur;
        if (this.seekTooltip && rect) {
          const x = typeof clientX === 'number' ? (clientX - rect.left) : (ratio * rect.width);
          this.seekTooltip.style.left = `${x}px`;
          this.seekTooltip.textContent = this.formatTime(time);
          this.seekTooltip.style.opacity = '1';
        }
        if (!isHoverOnly && this.isSeeking) {
          this.seekPreviewTime = time;
          this.lastFormattedTimeSec = Math.floor(time);
          if (this.currentTimeElem) {
            this.currentTimeElem.textContent = this.formatTime(time);
          }
        }
      },
      onCommit: (ratio) => {
        const dur = this.getEffectiveDuration();
        if (dur > 0) {
          const target = Math.max(0, Math.min(ratio * dur, Math.max(0, dur - 0.25)));
          this.seekLockUntil = performance.now() + 500;
          this.lastFormattedTimeSec = Math.floor(target);
          if (this.currentTimeElem) {
            this.currentTimeElem.textContent = this.formatTime(target);
          }
          this.audio.currentTime = target;
        }
        this.isSeeking = false;
        if (this.seekTooltip) this.seekTooltip.style.opacity = '0';
        if (this.isPlaying) {
          this.startProgressLoop();
        }
      }
    });

    this.seekWrapper?.addEventListener('mouseleave', () => {
      if (!this.isSeeking && this.seekTooltip) {
        this.seekTooltip.style.opacity = '0';
      }
    });

    let lastVolIpcAt = 0;
    let wasBoosted = this.volume > 0.675;
    this.volumeSliderCtrl = this.attachSmoothSlider({
      wrapper: this.volumeWrapper,
      track: this.volumeTrack,
      fill: this.volumeFill,
      thumb: this.volumeThumb,
      getInitialRatio: () => this.volume,
      canDrag: () => true,
      onDragStart: () => {
        wasBoosted = this.volume > 0.675;
        this.isChangingVolume = true;
        this.volumeSyncIgnoreUntil = performance.now() + 1200;
        this.triggerHaptic('selection');
      },
      onPreview: (ratio) => {
        this.volumeSyncIgnoreUntil = performance.now() + 1200;
        const isBoosted = ratio > 0.675;
        if (isBoosted !== wasBoosted) {
          wasBoosted = isBoosted;
          this.triggerHaptic('selection');
        }
        this.applyVolumeUIOnly(ratio, { skipSliderTransform: true });
        if (this.nativeAudio) {
          const now = performance.now();
          if (now - lastVolIpcAt >= 50) {
            lastVolIpcAt = now;
            this.nativeAudio.setVolumeDirect(ratio, true);
          }
        } else {
          try { this.audio.volume = this.sliderToGain(ratio); } catch (_) {}
        }
      },
      onCommit: (ratio) => {
        this.isChangingVolume = false;
        this.volumeSyncIgnoreUntil = performance.now() + 950;
        this.applyVolumeUIOnly(ratio, { skipSliderTransform: true });
        if (this.nativeAudio) {
          this.nativeAudio.setVolumeDirect(ratio, false);
        } else {
          try { this.audio.volume = this.sliderToGain(ratio); } catch (_) {}
        }
      }
    });

    const resyncThumbPositions = () => {
      const dur = this.getEffectiveDuration();
      const seekRatio = dur > 0 ? Math.min(1, Math.max(0, (Number(this.audio?.currentTime) || 0) / dur)) : 0;
      this.renderSliderTrack(this.seekTrack, this.seekFill, this.seekThumb, seekRatio);
      this.renderSliderTrack(this.volumeTrack, this.volumeFill, this.volumeThumb, this.isMuted ? 0 : this.volume);
    };
    requestAnimationFrame(resyncThumbPositions);
    window.addEventListener('resize', resyncThumbPositions, { passive: true });
  }

  triggerHaptic(style = 'light') {
    this.nativeAudio?.haptic(style);
  }

  setVisualizerActive(isOpen) {
    const active = Boolean(isOpen);
    if (this.visualizer) {
      this.visualizer.isVisible = active;
      if (active && this.isPlaying) {
        this.visualizer.start();
      } else if (!active) {
        this.visualizer.stop();
      }
    }
    this.nativeAudio?.setVisualizerActive(active);
  }

  initMiniplayerSwipe() {
    const playerBar = document.querySelector('.player-bar');
    const trackInfo = playerBar?.querySelector('.player-track-info');
    if (!playerBar || !trackInfo) return;

    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastTime = 0;
    let vx = 0;
    let barW = 360;
    let intent = 'idle'; // 'idle' | 'pending' | 'swipe' | 'cancel'
    let startedOnButton = false;
    let deadzone = 12;
    let crossedThreshold = false;
    let suppressClickUntil = 0;
    let lastSwipeCommitAt = 0;

    // 120Hz rAF critically-damped spring state for .player-track-info (playerBar stays stationary)
    let currentX = 0;
    let targetX = 0;
    let animVx = 0;
    let animRafId = null;
    let lastAnimTime = 0;

    const EXCLUDED_SELECTORS = '#seekWrapper, #seekTrack, .seekbar-container, #volumeWrapper, #volumeTrack, .volume-container, .speed-popup, .tuner-popup, input';
    const normalizeElement = (node) => (node && node.nodeType === 1 ? node : node?.parentElement || null);

    // Suppress ghost click ONLY when a deliberate swipe gesture actually engaged
    playerBar.addEventListener('click', (e) => {
      if (performance.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    const stepAnim = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastAnimTime) / 1000));
      lastAnimTime = now;

      if (intent === 'swipe') {
        const follow = 1 - Math.exp(-36 * dt);
        currentX += (targetX - currentX) * follow;
        animVx = 0;
      } else {
        const force = -340 * (currentX - targetX) - 34 * animVx;
        animVx += force * dt;
        currentX += animVx * dt;
      }

      const prog = Math.min(1, Math.abs(currentX) / 92);
      const opacity = Math.max(0.18, 1 - prog * 0.65);
      const scale = 1 - prog * 0.032;
      trackInfo.style.transform = `translate3d(${currentX.toFixed(2)}px, 0, 0) scale(${scale.toFixed(4)})`;
      trackInfo.style.opacity = opacity.toFixed(3);

      if (intent !== 'swipe' && Math.abs(currentX - targetX) < 0.2 && Math.abs(animVx) < 2) {
        animRafId = null;
        currentX = 0;
        targetX = 0;
        animVx = 0;
        trackInfo.style.transform = '';
        trackInfo.style.opacity = '';
        trackInfo.style.willChange = '';
        return;
      }

      animRafId = requestAnimationFrame(stepAnim);
    };

    const startAnim = () => {
      trackInfo.style.willChange = 'transform, opacity';
      if (!animRafId) {
        lastAnimTime = performance.now();
        animRafId = requestAnimationFrame(stepAnim);
      }
    };

    playerBar.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) {
        intent = 'cancel';
        return;
      }
      const targetEl = normalizeElement(e.target);
      if (targetEl?.closest(EXCLUDED_SELECTORS)) {
        intent = 'cancel';
        return;
      }
      const touch = e.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = startX;
      lastTime = performance.now();
      vx = 0;
      barW = playerBar.offsetWidth || 360;
      crossedThreshold = false;
      startedOnButton = Boolean(targetEl?.closest('button'));
      deadzone = startedOnButton ? 26 : 12;
      intent = 'pending';
    }, { passive: true });

    playerBar.addEventListener('touchmove', (e) => {
      if (intent === 'idle' || intent === 'cancel') return;
      if (e.touches.length !== 1) {
        if (intent === 'swipe') {
          targetX = 0;
          animVx = Math.max(-360, Math.min(360, vx * 260));
          startAnim();
        }
        intent = 'cancel';
        return;
      }

      const touch = e.touches[0];
      const x = touch.clientX;
      const y = touch.clientY;
      const dx = x - startX;
      const dy = y - startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (intent === 'pending') {
        if (absY > 14 && absY > absX * 1.1) {
          intent = 'cancel';
          return;
        }
        const angleOk = startedOnButton ? (absX > absY * 1.85) : (absX > absY * 1.45);
        if (absX >= deadzone && angleOk) {
          intent = 'swipe';
          startAnim();
        } else {
          return;
        }
      }

      if (intent === 'swipe') {
        if (e.cancelable) e.preventDefault();
        const now = performance.now();
        const dtMs = Math.max(1, now - lastTime);
        const instVx = (x - lastX) / dtMs;
        vx = vx * 0.45 + instVx * 0.55;
        lastX = x;
        lastTime = now;

        targetX = 82 * Math.tanh((dx - Math.sign(dx) * deadzone) / 115);

        const distCommit = absX >= Math.max(72, barW * 0.22);
        if (distCommit && !crossedThreshold) {
          crossedThreshold = true;
          this.triggerHaptic('selection');
        }
        startAnim();
      }
    }, { passive: false });

    const finishSwipe = (e) => {
      const prevIntent = intent;
      intent = 'idle';
      if (prevIntent !== 'swipe') return;

      suppressClickUntil = performance.now() + 360;
      const touch = (e.changedTouches && e.changedTouches[0]) || null;
      const endX = touch ? touch.clientX : lastX;
      const endY = touch ? touch.clientY : startY;
      const dx = endX - startX;
      const dy = endY - startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      const byDistance = absX >= Math.max(72, barW * 0.22);
      const byFlick = absX >= 44 && Math.abs(vx) >= 0.44 && absX > absY * 1.9;
      const shouldSwitch = (e.type === 'touchend') && (byDistance || byFlick) && Boolean(this.currentTrack || this.queue.length > 0);

      targetX = 0;

      const now = performance.now();
      if (shouldSwitch && (now - lastSwipeCommitAt) > 260) {
        lastSwipeCommitAt = now;
        this.triggerHaptic('light');
        if (dx < 0) {
          currentX = 52;
          animVx = -220;
          startAnim();
          setTimeout(() => this.playNext(), 0);
        } else {
          if ((Number(this.audio?.currentTime) || 0) <= 3 && this.currentIndex > 0) {
            currentX = -52;
            animVx = 220;
          } else {
            animVx = Math.max(-320, Math.min(320, vx * 240));
          }
          startAnim();
          setTimeout(() => this.playPrevious(), 0);
        }
      } else {
        animVx = Math.max(-360, Math.min(360, vx * 260));
        startAnim();
      }
    };

    playerBar.addEventListener('touchend', finishSwipe, { passive: true });
    playerBar.addEventListener('touchcancel', finishSwipe, { passive: true });
  }

  bindEvents() {
    if (this.nativeAudio) {
      this.nativeAudio.onRemoteCommand = (action) => {
        if (action === 'next') this.playNext();
        else if (action === 'previous') this.playPrevious();
      };
      this.nativeAudio.onVolumeChange = (vol) => {
        if (!this.isChangingVolume && performance.now() > this.volumeSyncIgnoreUntil) {
          this.applyVolumeUIOnly(vol);
        }
      };
      this.nativeAudio.onSpectrum = (bins) => {
        this.visualizer?.setNativeSpectrum(bins);
      };
    }

    this.audio.addEventListener('play', () => {
      this.isPlaying = true;
      this.consecutiveFailures = 0;
      if (!this.nativeAudio) {
        this.applyPlaybackRate();
      }
      this.updatePlayState();
      this.startProgressLoop();
      if (this.visualizer) this.visualizer.start();
      if (this.videoBgEnabled && this.bgMusicVideo && this.bgMusicVideo.src && !document.hidden) {
        this.bgMusicVideo.play().catch(() => {});
      }
    });

    this.audio.addEventListener('loadedmetadata', () => {
      if (!this.nativeAudio) {
        this.applyPlaybackRate();
      }
      const dur = this.getEffectiveDuration();
      if (dur > 0 && this.totalDurationElem) {
        this.totalDurationElem.textContent = this.formatTime(dur);
      }
    });

    this.audio.addEventListener('pause', () => {
      this.isPlaying = false;
      this.stopProgressLoop();
      this.updatePlayState();
      if (this.visualizer) this.visualizer.stop();
      if (this.bgMusicVideo) {
        this.bgMusicVideo.pause();
      }
    });

    this.audio.addEventListener('seeked', () => {
      this.seekLockUntil = 0;
      const dur = this.getEffectiveDuration();
      if (dur > 0 && !this.isSeeking) {
        const cur = Math.min(dur, Math.max(0, Number(this.audio?.currentTime) || 0));
        this.renderSliderTrack(this.seekTrack, this.seekFill, this.seekThumb, cur / dur);
        if (this.currentTimeElem) {
          this.lastFormattedTimeSec = Math.floor(cur);
          this.currentTimeElem.textContent = this.formatTime(cur);
        }
      }
      if (this.videoBgEnabled && this.bgMusicVideo && this.bgMusicVideo.readyState >= 1) {
        try {
          const vDur = this.bgMusicVideo.duration || 9999;
          this.bgMusicVideo.currentTime = this.audio.currentTime % vDur;
        } catch (e) {}
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stopProgressLoop();
        if (this.bgMusicVideo) {
          try { this.bgMusicVideo.pause(); } catch (_) {}
        }
      } else {
        if (this.isPlaying) {
          this.startProgressLoop();
        }
        if (this.isPlaying && this.videoBgEnabled && this.bgMusicVideo && this.bgMusicVideo.src) {
          this.bgMusicVideo.muted = true;
          this.bgMusicVideo.volume = 0;
          this.bgMusicVideo.play().catch(() => {});
        }
      }
    });

    this.audio.addEventListener('timeupdate', () => this.onTimeUpdate());
    this.audio.addEventListener('ended', () => this.onTrackEnded());
    this.audio.addEventListener('error', (e) => this.onAudioError(e));

    this.playPauseBtn.addEventListener('click', () => {
      this.nativeAudio?.haptic?.('light');
      this.triggerPlayPauseRipple();
      this.togglePlay();
    });
    if (this.shuffleBtn) {
      this.shuffleBtn.addEventListener('click', () => this.toggleShuffle());
    }
    this.prevBtn.addEventListener('click', () => this.playPrevious());
    this.nextBtn.addEventListener('click', () => this.playNext());
    this.repeatBtn?.addEventListener('click', () => this.toggleRepeat());
    this.playerLikeBtn?.addEventListener('click', () => this.toggleLikeCurrent());
    this.clearQueueBtn?.addEventListener('click', () => this.clearQueue());
    this.muteBtn?.addEventListener('click', () => this.toggleMute());
  }

  setupMediaSession() {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.setActionHandler('play', () => this.play());
      navigator.mediaSession.setActionHandler('pause', () => this.pause());
      navigator.mediaSession.setActionHandler('previoustrack', () => this.playPrevious());
      navigator.mediaSession.setActionHandler('nexttrack', () => this.playNext());
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime && this.audio.duration) {
          this.audio.currentTime = details.seekTime;
        }
      });
    }
  }

  updateMediaSessionMetadata() {
    if ('mediaSession' in navigator && this.currentTrack) {
      const vId = this.currentTrack.id || this.currentTrack.video_id || '';
      const hiThumb = window.upgradeThumbnailUrl
        ? window.upgradeThumbnailUrl(this.currentTrack.thumbnail || this.currentTrack.thumbnail_url || '', vId, 1200)
        : (this.currentTrack.thumbnail || 'assets/logo.png');
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.currentTrack.title,
        artist: this.currentTrack.artist,
        album: this.currentTrack.album || 'LucaMusic',
        artwork: [
          { src: hiThumb, sizes: '1200x1200', type: 'image/jpeg' }
        ]
      });
    }
  }

  async playTrack(track, queue = null, { forceFresh = false } = {}) {
    if (!track) return;
    const videoId = track.video_id || track.id;
    if (!videoId) return;
    track.id = videoId;
    track.video_id = videoId;

    if (queue && queue.length > 0) {
      this.originalQueue = [...queue];
      if (this.isShuffle) {
        const others = queue.filter(t => (t.id || t.video_id) !== videoId);
        for (let i = others.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [others[i], others[j]] = [others[j], others[i]];
        }
        this.queue = [track, ...others];
        this.currentIndex = 0;
      } else {
        this.queue = [...queue];
        this.currentIndex = this.queue.findIndex(t => (t.id || t.video_id) === videoId);
        if (this.currentIndex === -1) {
          this.queue.unshift(track);
          this.currentIndex = 0;
        }
      }
    } else if (this.currentIndex === -1 || !this.queue.some(t => (t.id || t.video_id) === videoId)) {
      this.queue.push(track);
      this.originalQueue.push(track);
      this.currentIndex = this.queue.length - 1;
    } else {
      this.currentIndex = this.queue.findIndex(t => (t.id || t.video_id) === videoId);
    }

    const titleParam = encodeURIComponent(track.title || '');
    const artistParam = encodeURIComponent(track.artist || '');
    const currentSession = ++this.currentPlaySession;

    if (this.mvDelayTimer) {
      clearTimeout(this.mvDelayTimer);
      this.mvDelayTimer = null;
    }
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    if (!forceFresh) {
      this._retriedFreshForSession = false;
    }

    // Stop previous track & background video IMMEDIATELY so audio stream gets 100% priority
    this.isLoadingTrack = true;
    this.pausedByUserDuringLoad = false;
    this.isSeeking = false;
    this.seekLockUntil = 0;
    this.lastFormattedTimeSec = 0;
    this.stopProgressLoop();
    this.seekWrapper?.classList.remove('dragging');
    this.renderSliderTrack(this.seekTrack, this.seekFill, this.seekThumb, 0);
    if (this.currentTimeElem) this.currentTimeElem.textContent = '0:00';
    this.stopVideoBackground();

    if (this.nativeAudio) {
      this.nativeAudio.stop();
    } else {
      try { this.audio.pause(); } catch (_) {}
    }
    if (this.htmlAudio && this.htmlAudio !== this.audio) {
      try { this.htmlAudio.pause(); } catch (_) {}
    }
    this.isPlaying = false;
    this.updatePlayState();

    this.currentTrack = track;
    this.updateTrackUI(track);
    this.renderQueue();
    this.checkIfLiked(videoId);

    fetch('/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(track)
    }).catch(() => {});

    if (this.lyricsEngine) {
      this.lyricsEngine.loadLyrics(track);
    }

    try {
      const freshQuery = forceFresh ? '&fresh=1' : '';
      const streamUrl = `/api/stream/${encodeURIComponent(videoId)}?title=${titleParam}&artist=${artistParam}${freshQuery}`;
      let data = null;
      let streamResolveErr = '';
      try {
        const resp = await new Promise((resolve, reject) => {
          let done = false;
          const timer = setTimeout(() => {
            if (!done) {
              done = true;
              reject(new Error('Stream resolution timed out'));
            }
          }, 20000);
          fetch(streamUrl).then(
            (r) => {
              if (!done) {
                done = true;
                clearTimeout(timer);
                resolve(r);
              }
            },
            (err) => {
              if (!done) {
                done = true;
                clearTimeout(timer);
                reject(err);
              }
            }
          );
        });
        if (!resp.ok) {
          let errDetail = `HTTP ${resp.status}`;
          try {
            const errJson = await resp.json();
            if (errJson?.detail) errDetail = errJson.detail;
          } catch (_) {}
          throw new Error(errDetail);
        }
        data = await resp.json();
      } catch (resolveErr) {
        streamResolveErr = resolveErr?.message || 'Stream resolution failed';
        if (this.nativeAudio && !forceFresh) {
          const hasLocal = await this.nativeAudio.hasCachedTrack(videoId);
          if (hasLocal) {
            data = {
              id: videoId,
              stream_url: 'cached://local',
              hls_url: '',
              user_agent: '',
              contentLength: 0,
              duration: Number(track.duration) || 0,
              title: track.title,
              artist: track.artist,
              thumbnail: track.thumbnail || track.thumbnail_url || ''
            };
          }
        }
        if (!data) {
          throw new Error(streamResolveErr);
        }
      }

      if (currentSession !== this.currentPlaySession) return;
      if (!data || !data.stream_url) throw new Error('No stream URL found');

      const resolvedDur = Number(data.duration) || Number(track.duration) || 0;
      this.expectedTrackDuration = resolvedDur;
      if (resolvedDur > 0 && this.totalDurationElem) {
        this.totalDurationElem.textContent = this.formatTime(resolvedDur);
      }

      const hiArtwork = window.upgradeThumbnailUrl
        ? window.upgradeThumbnailUrl(track.thumbnail || track.thumbnail_url || data.thumbnail || '', videoId, 1200)
        : (track.thumbnail || data.thumbnail || '');

      if (this.nativeAudio) {
        await this.nativeAudio.loadTrack({
          url: data.stream_url,
          hlsUrl: data.hls_url || '',
          userAgent: data.user_agent || '',
          useCookies: Boolean(data.use_cookies),
          bypassCache: Boolean(forceFresh),
          videoId: data.id || videoId,
          contentLength: Number(data.contentLength) || 0,
          duration: resolvedDur,
          title: track.title || data.title || 'Unknown Title',
          artist: track.artist || data.artist || 'Unknown Artist',
          album: track.album || 'LucaMusic',
          artworkUrl: hiArtwork,
          autoPlay: !this.pausedByUserDuringLoad,
          rate: this.playbackRate || 1.0,
          bass: Number(this.equalizerGains?.bass) || 0,
          mid: Number(this.equalizerGains?.mid) || 0,
          treble: Number(this.equalizerGains?.treble) || 0
        });
        if (currentSession !== this.currentPlaySession) return;
      } else {
        this.audio.src = data.stream_url;
        this.audio.load();

        if (!this.pausedByUserDuringLoad) {
          try {
            const playPromise = this.audio.play();
            if (playPromise !== undefined) {
              await playPromise;
            }
          } catch (primaryErr) {
            if (primaryErr?.name === 'AbortError' || currentSession !== this.currentPlaySession) {
              throw primaryErr;
            }
            if (data.hls_url && data.hls_url !== data.stream_url) {
              console.warn('Primary MP4 audio failed, retrying native iOS HLS:', primaryErr);
              this.audio.src = data.hls_url;
              this.audio.load();
              if (!this.pausedByUserDuringLoad) {
                const hlsPromise = this.audio.play();
                if (hlsPromise !== undefined) {
                  await hlsPromise;
                }
              }
            } else {
              throw primaryErr;
            }
          }
        }
      }

      if (currentSession !== this.currentPlaySession) return;
      this.updateMediaSessionMetadata();

      // Defer music video lookup slightly so the primary audio file gets full bandwidth first
      if (this.videoBgEnabled) {
        const mvDelay = window.LucaMobileAuth?.isDirectVisionBlocked?.() ? 1400 : 350;
        this.mvDelayTimer = setTimeout(() => {
          this.mvDelayTimer = null;
          if (currentSession === this.currentPlaySession && this.videoBgEnabled) {
            this.loadMusicVideoForTrack(track, false);
          }
        }, mvDelay);
      }

      // Background-prefetch the next queued track into LucaAudioCache so skips/swipes start instantly
      this.prefetchTimer = setTimeout(() => {
        this.prefetchTimer = null;
        if (currentSession === this.currentPlaySession) {
          this.prefetchNextTrack(currentSession);
        }
      }, 1800);
    } catch (err) {
      if (err?.name === 'AbortError' || currentSession !== this.currentPlaySession) {
        return;
      }

      console.error("Stream play failed for track:", track, err);
      const errMsg = String(err?.message || '');
      if (errMsg.includes('YT_LOGIN_REQUIRED')) {
        this.consecutiveFailures = 0;
        window.app?.promptYouTubeSignIn?.(track);
        return;
      }
      this.consecutiveFailures = (this.consecutiveFailures || 0) + 1;
      const shortReason = errMsg.replace(/\s+/g, ' ').trim().slice(0, 48);

      if (this.consecutiveFailures <= 2) {
        window.app?.showToast(shortReason ? `Unable to play (${shortReason}), trying next...` : "Unable to play track, trying next...");
        setTimeout(() => {
          if (currentSession === this.currentPlaySession) {
            this.playNext();
          }
        }, 1200);
      } else {
        window.app?.showToast("Playback paused. Please check connection.");
        this.consecutiveFailures = 0;
      }
    } finally {
      if (currentSession === this.currentPlaySession) {
        this.isLoadingTrack = false;
      }
    }
  }

  async prefetchNextTrack(expectedSession) {
    if (!this.nativeAudio || this.currentIndex + 1 >= this.queue.length) return;
    if (window.LucaMobileAuth?.isDirectVisionBlocked?.()) return;
    const nextTrack = this.queue[this.currentIndex + 1];
    const nextId = nextTrack?.id || nextTrack?.video_id;
    if (!nextId) return;
    try {
      const tP = encodeURIComponent(nextTrack.title || '');
      const aP = encodeURIComponent(nextTrack.artist || '');
      const resp = await fetch(`/api/stream/${encodeURIComponent(nextId)}?title=${tP}&artist=${aP}`);
      if (!resp.ok || expectedSession !== this.currentPlaySession) return;
      const data = await resp.json();
      if (expectedSession !== this.currentPlaySession || !data?.stream_url) return;
      this.nativeAudio.prefetchTrack({
        url: data.stream_url,
        userAgent: data.user_agent || '',
        videoId: data.id || nextId,
        contentLength: Number(data.contentLength) || 0
      });
    } catch (_) {}
  }

  playSearchTrack(track) {
    if (!track) return;
    this.queue = [track];
    this.originalQueue = [track];
    this.currentIndex = 0;
    this.playTrack(track);
  }

  togglePlay() {
    if (!this.currentTrack && this.queue.length > 0) {
      this.playTrack(this.queue[0]);
      return;
    }
    if (this.isLoadingTrack) {
      this.pausedByUserDuringLoad = !this.pausedByUserDuringLoad;
      if (this.pausedByUserDuringLoad) {
        this.audio.pause();
        if (this.htmlAudio && this.htmlAudio !== this.audio) {
          try { this.htmlAudio.pause(); } catch (_) {}
        }
        this.isPlaying = false;
        this.updatePlayState();
      } else {
        this.audio.play().catch(() => {});
      }
      return;
    }
    const shouldPause = Boolean(this.isPlaying || !this.audio.paused);
    if (shouldPause) {
      this.isPlaying = false;
      this.updatePlayState();
      this.audio.pause();
      if (this.htmlAudio && this.htmlAudio !== this.audio) {
        try { this.htmlAudio.pause(); } catch (_) {}
      }
    } else {
      if (this.currentTrack && !this.audio.src) {
        this.playTrack(this.currentTrack);
        return;
      }
      this.audio.play().catch(e => {
        if (e.name !== 'AbortError') console.warn(e);
      });
    }
  }

  play() {
    this.audio.play().catch(e => {
      if (e.name !== 'AbortError') console.warn(e);
    });
  }

  pause() {
    this.audio.pause();
  }

  toggleShuffle() {
    this.isShuffle = !this.isShuffle;
    if (this.shuffleBtn) {
      this.shuffleBtn.classList.toggle('active', this.isShuffle);
    }

    if (this.queue.length > 1) {
      const currentId = this.currentTrack ? (this.currentTrack.id || this.currentTrack.video_id) : null;
      if (this.isShuffle) {
        const remaining = this.queue.filter(t => (t.id || t.video_id) !== currentId);
        for (let i = remaining.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
        }
        this.queue = this.currentTrack ? [this.currentTrack, ...remaining] : remaining;
        this.currentIndex = 0;
      } else if (this.originalQueue.length > 0) {
        this.queue = [...this.originalQueue];
        this.currentIndex = Math.max(0, this.queue.findIndex(t => (t.id || t.video_id) === currentId));
      }
      this.renderQueue();
    }
    window.app?.showToast(this.isShuffle ? "Shuffle enabled" : "Shuffle disabled");
  }

  playNext() {
    if (this.repeatMode === 'one') {
      this.audio.currentTime = 0;
      this.audio.play().catch(() => {});
      return;
    }

    if (this.currentIndex + 1 < this.queue.length) {
      this.currentIndex++;
      this.playTrack(this.queue[this.currentIndex]);
    } else if (this.repeatMode === 'all' && this.queue.length > 0) {
      this.currentIndex = 0;
      this.playTrack(this.queue[0]);
    } else if (this.currentTrack) {
      const vId = this.currentTrack.id || this.currentTrack.video_id;
      this.fetchAutoRadio(vId);
    }
  }

  playPrevious() {
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      return;
    }
    if (this.currentIndex > 0) {
      this.currentIndex--;
      this.playTrack(this.queue[this.currentIndex]);
    } else if (this.currentTrack) {
      this.audio.currentTime = 0;
    }
  }

  async fetchAutoRadio(videoId) {
    if (!videoId || this.isFetchingRadio) return;
    const sourceTrackId = this.currentTrack?.id || this.currentTrack?.video_id;
    const sourceSession = this.currentPlaySession;
    this.isFetchingRadio = true;
    try {
      const title = encodeURIComponent(this.currentTrack?.title || '');
      const artist = encodeURIComponent(this.currentTrack?.artist || '');
      const resp = await fetch(`/api/related/${encodeURIComponent(videoId)}?title=${title}&artist=${artist}`);
      const data = await resp.json();
      const currentId = this.currentTrack?.id || this.currentTrack?.video_id;
      if (sourceSession !== this.currentPlaySession || sourceTrackId !== currentId) return;

      if (Array.isArray(data.tracks) && data.tracks.length > 0) {
        const knownIds = new Set(this.queue.map(track => track.id || track.video_id));
        const recommendations = data.tracks.filter(track => {
          const id = track.id || track.video_id;
          return id && !knownIds.has(id) && id !== sourceTrackId;
        });
        recommendations.forEach(track => knownIds.add(track.id || track.video_id));
        this.queue.push(...recommendations);
        this.originalQueue.push(...recommendations);
        this.renderQueue();
        if (this.currentIndex + 1 < this.queue.length) {
          this.currentIndex++;
          this.playTrack(this.queue[this.currentIndex]);
        } else {
          window.app?.showToast('No related songs found.');
        }
      } else {
        window.app?.showToast('No related songs found.');
      }
    } catch (e) {
      console.warn("Auto-radio fetch error:", e);
    } finally {
      this.isFetchingRadio = false;
    }
  }

  toggleRepeat() {
    if (this.repeatMode === 'none') {
      this.repeatMode = 'all';
      this.repeatBtn?.classList.add('active');
    } else if (this.repeatMode === 'all') {
      this.repeatMode = 'one';
      this.repeatBtn?.classList.add('active');
      if (this.repeatBtn) {
        this.repeatBtn.innerHTML = `
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
            <path d="m17 3 4 4-4 4"></path>
            <path d="M3 11V9a2 2 0 0 1 2-2h16"></path>
            <path d="m7 21-4-4 4-4"></path>
            <path d="M21 13v2a2 2 0 0 1-2 2H3"></path>
            <text x="12" y="14.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none">1</text>
          </svg>
        `;
      }
    } else {
      this.repeatMode = 'none';
      this.repeatBtn?.classList.remove('active');
      if (this.repeatBtn) {
        this.repeatBtn.innerHTML = `
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
            <path d="m17 3 4 4-4 4M3 11V9a2 2 0 0 1 2-2h16M7 21l-4-4 4-4m14-2v2a2 2 0 0 1-2 2H3"/>
          </svg>
        `;
      }
    }
  }

  sliderToGain(val) {
    const clamped = Math.max(0, Math.min(1, Number(val) || 0));
    if (clamped <= 0.004) return 0;
    // Perceptual exponential curve: 1.0^2.8 === 1.0 (max volume untouched), whisper-quiet bottom range
    return Math.min(1, Math.pow(clamped, 2.8));
  }

  setVolume(val) {
    const clamped = Math.max(0, Math.min(1, Number(val) || 0));
    this.applyVolumeUIOnly(clamped);
    this.volumeSliderCtrl?.sync(clamped);
    if (this.nativeAudio) {
      this.nativeAudio.setVolumeDirect(clamped, false);
    } else {
      try { this.audio.volume = this.sliderToGain(clamped); } catch (_) {}
    }
  }

  toggleMute() {
    if (this.isMuted) {
      this.setVolume(this.volume > 0.02 ? this.volume : 0.5);
    } else {
      if (this.nativeAudio) {
        this.nativeAudio.setVolumeDirect(0, false);
      } else {
        try { this.audio.volume = 0; } catch (_) {}
      }
      this.renderSliderTrack(this.volumeTrack, this.volumeFill, this.volumeThumb, 0);
      this.volumeSliderCtrl?.sync(0);
      this.volumeWrapper?.classList.remove('volume-boosted');
      if (this.volHighIcon) this.volHighIcon.style.display = 'none';
      if (this.volMuteIcon) this.volMuteIcon.style.display = 'block';
      this.isMuted = true;
    }
  }

  onTimeUpdate() {
    if (this.nativeAudio && !this.isLoadingTrack && Boolean(this.isPlaying) !== Boolean(!this.audio.paused)) {
      this.isPlaying = !this.audio.paused;
      this.updatePlayState();
      if (this.isPlaying) this.startProgressLoop();
      else this.stopProgressLoop();
    }
    const dur = this.getEffectiveDuration();
    if (!dur || this.isSeeking || performance.now() < this.seekLockUntil) return;
    const rawCur = Number(this.audio.currentTime) || 0;
    const rawDur = Number(this.audio.duration) || 0;

    // Fallback fMP4 2x duration safeguard when running HTMLAudioElement
    if (!this.nativeAudio && this.expectedTrackDuration > 1 && rawDur > this.expectedTrackDuration * 1.25 && rawCur >= this.expectedTrackDuration - 0.15) {
      this.audio.pause();
      this.onTrackEnded();
      return;
    }

    const cur = Math.min(rawCur, dur);
    this.renderSliderTrack(this.seekTrack, this.seekFill, this.seekThumb, dur > 0 ? (cur / dur) : 0);
    const wholeSec = Math.floor(cur);
    if (wholeSec !== this.lastFormattedTimeSec && this.currentTimeElem) {
      this.lastFormattedTimeSec = wholeSec;
      this.currentTimeElem.textContent = this.formatTime(cur);
    }
    if (this.totalDurationElem) {
      this.totalDurationElem.textContent = this.formatTime(dur);
    }
    if (!this.nativeAudio && 'mediaSession' in navigator && typeof navigator.mediaSession.setPositionState === 'function') {
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: this.playbackRate || 1.0,
          position: Math.min(dur, cur)
        });
      } catch (_) {}
    }
    this.syncMiniplayerState();
  }

  onTrackEnded() {
    this.playNext();
  }

  onAudioError(e) {
    console.warn("Audio element error:", e);
    if (this.nativeAudio && this.currentTrack) {
      const errSession = this.currentPlaySession;
      if (!this._retriedFreshForSession) {
        this._retriedFreshForSession = true;
        this.playTrack(this.currentTrack, null, { forceFresh: true });
        return;
      }
      this.consecutiveFailures = (this.consecutiveFailures || 0) + 1;
      const shortReason = String(e?.message || '').replace(/\s+/g, ' ').trim().slice(0, 48);
      if (this.consecutiveFailures <= 2) {
        window.app?.showToast(shortReason ? `Unable to play (${shortReason}), trying next...` : "Unable to play track, trying next...");
        setTimeout(() => {
          if (errSession === this.currentPlaySession) {
            this.playNext();
          }
        }, 1200);
      } else {
        window.app?.showToast("Playback paused. Please check connection.");
        this.consecutiveFailures = 0;
      }
    }
  }

  triggerPlayPauseRipple() {
    const el = this.playPauseLiquidRipple;
    if (!el) return;
    el.classList.remove('pulsing');
    void el.offsetWidth;
    el.classList.add('pulsing');
    if (this._ppRippleTimer) clearTimeout(this._ppRippleTimer);
    this._ppRippleTimer = setTimeout(() => {
      el.classList.remove('pulsing');
      this._ppRippleTimer = null;
    }, 440);
  }

  renderPlayPauseMorph(t, vel = 0, dir = 1) {
    const left = this.playPauseMorphLeft;
    const right = this.playPauseMorphRight;
    const group = this.playPauseLiquidGroup;
    const blur = this.playPauseLiquidBlur;
    if (!left || !right || !group) return;

    const u = Math.max(0, Math.min(1, Number(t) || 0));
    const clampedT = Math.max(-0.08, Math.min(1.08, Number(t) || 0));
    const velAbs = Math.abs(Number(vel) || 0);

    // At exact rest, restore crisp zero-overhead native SVG vector geometry
    if (Math.abs(clampedT) < 0.002 && velAbs < 0.02) {
      left.setAttribute('d', 'M 7.5 5 L 18.5 12 L 7.5 19 Z');
      right.setAttribute('d', '');
      group.removeAttribute('filter');
      group.removeAttribute('transform');
      if (blur) blur.setAttribute('stdDeviation', '0');
      return;
    }

    if (Math.abs(clampedT - 1) < 0.002 && velAbs < 0.02) {
      left.setAttribute('d', 'M 7 5 L 10.5 5 L 10.5 19 L 7 19 Z');
      right.setAttribute('d', 'M 13.5 5 L 17 5 L 17 19 L 13.5 19 Z');
      group.removeAttribute('filter');
      group.removeAttribute('transform');
      if (blur) blur.setAttribute('stdDeviation', '0');
      return;
    }

    const lerp = (a, b, s) => a + (b - a) * s;
    const fmt = (n) => n.toFixed(2);
    const liquidPhase = Math.sin(Math.PI * u);

    // Left shape morphs from left half of Play triangle to left Pause bar
    const lTopLeftX = lerp(7.5, 7.0, clampedT);
    const lTopLeftY = lerp(5.0, 5.0, clampedT);
    const lTopRightX = lerp(13.15, 10.5, clampedT);
    const lTopRightY = lerp(8.6, 5.0, clampedT);
    const lBotRightX = lerp(13.15, 10.5, clampedT);
    const lBotRightY = lerp(15.4, 19.0, clampedT);
    const lBotLeftX = lerp(7.5, 7.0, clampedT);
    const lBotLeftY = lerp(19.0, 19.0, clampedT);

    // Right shape morphs from right half of Play triangle to right Pause bar
    const rTopLeftX = lerp(12.85, 13.5, clampedT);
    const rTopLeftY = lerp(8.4, 5.0, clampedT);
    const rTopRightX = lerp(18.5, 17.0, clampedT);
    const rTopRightY = lerp(12.0, 5.0, clampedT);
    const rBotRightX = lerp(18.5, 17.0, clampedT);
    const rBotRightY = lerp(12.0, 19.0, clampedT);
    const rBotLeftX = lerp(12.85, 13.5, clampedT);
    const rBotLeftY = lerp(15.6, 19.0, clampedT);

    // Viscous inner meniscus & spring velocity curvature
    const innerBridge = 1.35 * liquidPhase;
    const velBow = Math.max(-0.55, Math.min(0.55, vel * 0.055));
    const outerBow = 0.4 * liquidPhase;

    const buildQuadPath = (tlx, tly, trx, tryY, brx, bry, blx, bly, topCurve, rightCurve, botCurve, leftCurve) => {
      const topCx = (tlx + trx) * 0.5;
      const topCy = (tly + tryY) * 0.5 + topCurve;
      const rightCx = (trx + brx) * 0.5 + rightCurve;
      const rightCy = (tryY + bry) * 0.5;
      const botCx = (brx + blx) * 0.5;
      const botCy = (bry + bly) * 0.5 + botCurve;
      const leftCx = (blx + tlx) * 0.5 + leftCurve;
      const leftCy = (bly + tly) * 0.5;
      return `M ${fmt(tlx)} ${fmt(tly)} Q ${fmt(topCx)} ${fmt(topCy)} ${fmt(trx)} ${fmt(tryY)} Q ${fmt(rightCx)} ${fmt(rightCy)} ${fmt(brx)} ${fmt(bry)} Q ${fmt(botCx)} ${fmt(botCy)} ${fmt(blx)} ${fmt(bly)} Q ${fmt(leftCx)} ${fmt(leftCy)} ${fmt(tlx)} ${fmt(tly)} Z`;
    };

    left.setAttribute('d', buildQuadPath(
      lTopLeftX, lTopLeftY,
      lTopRightX, lTopRightY,
      lBotRightX, lBotRightY,
      lBotLeftX, lBotLeftY,
      -outerBow * 0.7,
      innerBridge + velBow * 0.4,
      outerBow * 0.7,
      -outerBow - velBow * 0.45
    ));

    right.setAttribute('d', buildQuadPath(
      rTopLeftX, rTopLeftY,
      rTopRightX, rTopRightY,
      rBotRightX, rBotRightY,
      rBotLeftX, rBotLeftY,
      -outerBow * 0.7,
      outerBow + velBow * 0.45,
      outerBow * 0.7,
      -innerBridge - velBow * 0.4
    ));

    if (liquidPhase >= 0.03) {
      if (blur) blur.setAttribute('stdDeviation', (liquidPhase * 1.35).toFixed(2));
      group.setAttribute('filter', 'url(#playPauseLiquidFilter)');
    } else {
      group.removeAttribute('filter');
      if (blur) blur.setAttribute('stdDeviation', '0');
    }

    const scaleX = 1 + 0.13 * liquidPhase;
    const scaleY = 1 - 0.10 * liquidPhase;
    const rotDeg = (dir >= 0 ? 1 : -1) * 6.5 * liquidPhase;
    group.setAttribute(
      'transform',
      `translate(12 12) rotate(${rotDeg.toFixed(2)}) scale(${scaleX.toFixed(3)} ${scaleY.toFixed(3)}) translate(-12 -12)`
    );
  }

  animatePlayPauseMorph(targetState, immediate = false) {
    const target = targetState ? 1 : 0;
    this._ppMorphTarget = target;

    if (!this.playPauseMorphLeft || !this.playPauseMorphRight) return;

    if (immediate) {
      if (this._ppMorphRaf) {
        cancelAnimationFrame(this._ppMorphRaf);
        this._ppMorphRaf = null;
      }
      this._ppMorphPos = target;
      this._ppMorphVel = 0;
      this.renderPlayPauseMorph(target, 0, 1);
      return;
    }

    if (Math.abs(target - this._ppMorphPos) < 0.002 && Math.abs(this._ppMorphVel) < 0.02) {
      this.renderPlayPauseMorph(target, 0, this._ppMorphDir);
      return;
    }

    this._ppMorphDir = target >= this._ppMorphPos ? 1 : -1;
    if (Math.abs(this._ppMorphVel) < 0.3) {
      this._ppMorphVel += this._ppMorphDir * 1.4;
    }

    if (this._ppMorphRaf) return;
    this._ppMorphLastTs = performance.now();

    const step = (now) => {
      const dt = Math.min(0.033, Math.max(0.001, (now - this._ppMorphLastTs) / 1000));
      this._ppMorphLastTs = now;

      const stiffness = 340;
      const damping = 22;
      const accel = (this._ppMorphTarget - this._ppMorphPos) * stiffness - this._ppMorphVel * damping;
      this._ppMorphVel += accel * dt;
      this._ppMorphPos += this._ppMorphVel * dt;

      if (Math.abs(this._ppMorphTarget - this._ppMorphPos) < 0.002 && Math.abs(this._ppMorphVel) < 0.02) {
        this._ppMorphPos = this._ppMorphTarget;
        this._ppMorphVel = 0;
        this._ppMorphRaf = null;
        this.renderPlayPauseMorph(this._ppMorphPos, 0, this._ppMorphDir);
        return;
      }

      this.renderPlayPauseMorph(this._ppMorphPos, this._ppMorphVel, this._ppMorphDir);
      this._ppMorphRaf = requestAnimationFrame(step);
    };

    this._ppMorphRaf = requestAnimationFrame(step);
  }

  updatePlayState() {
    if (this.playPauseBtn) {
      this.playPauseBtn.classList.toggle('active', Boolean(this.isPlaying));
    }
    if (this.playIcon && this.pauseIcon) {
      if (this.isPlaying) {
        this.playIcon.style.display = 'none';
        this.pauseIcon.style.display = 'block';
      } else {
        this.playIcon.style.display = 'block';
        this.pauseIcon.style.display = 'none';
      }
    }
    const immediateMorph = !this._ppMorphInitialized;
    this._ppMorphInitialized = true;
    this.animatePlayPauseMorph(Boolean(this.isPlaying), immediateMorph);
    this.syncMiniplayerState();
  }

  updateTrackUI(track) {
    this.playerTitle.textContent = track.title;
    this.playerArtist.textContent = track.artist;

    const vId = track.id || track.video_id;
    const rawThumb = track.thumbnail || track.thumbnail_url || '';
    const thumbSrc = window.upgradeThumbnailUrl
      ? window.upgradeThumbnailUrl(rawThumb, vId, 1200)
      : (rawThumb || (vId ? `https://i.ytimg.com/vi/${vId}/maxresdefault.jpg` : 'assets/logo.png'));

    const handleThumbErr = (imgEl) => {
      if (window.applyHiResThumbFallback) {
        window.applyHiResThumbFallback(imgEl, vId);
      } else if (vId && imgEl.src !== `https://i.ytimg.com/vi/${vId}/hqdefault.jpg`) {
        imgEl.src = `https://i.ytimg.com/vi/${vId}/hqdefault.jpg`;
      }
    };

    const drawerPlaceholder = document.getElementById('drawerPlaceholder');
    const playerPlaceholder = document.getElementById('playerPlaceholder');

    if (vId && thumbSrc && !thumbSrc.includes('logo.png')) {
      this.playerThumb.classList.remove('yt-letterbox');
      if (this.playerThumb.dataset) this.playerThumb.dataset.thumbStage = '0';
      this.playerThumb.onerror = () => handleThumbErr(this.playerThumb);
      this.playerThumb.style.display = 'block';
      this.playerThumb.src = thumbSrc;
      if (playerPlaceholder) playerPlaceholder.style.display = 'none';

      this.drawerArt.classList.remove('yt-letterbox');
      if (this.drawerArt.dataset) this.drawerArt.dataset.thumbStage = '0';
      this.drawerArt.onerror = () => handleThumbErr(this.drawerArt);
      this.drawerArt.style.display = 'block';
      this.drawerArt.src = thumbSrc;
      if (drawerPlaceholder) drawerPlaceholder.style.display = 'none';

      if (this.bgArtImg && this.artBackdropWrap) {
        if (this.bgArtImg.dataset) this.bgArtImg.dataset.thumbStage = '0';
        this.bgArtImg.onerror = () => handleThumbErr(this.bgArtImg);
        this.bgArtImg.src = thumbSrc;
        this.artBackdropWrap.classList.add('active');
      }
    } else {
      this.playerThumb.style.display = 'none';
      if (playerPlaceholder) playerPlaceholder.style.display = 'inline-flex';

      this.drawerArt.style.display = 'none';
      if (drawerPlaceholder) drawerPlaceholder.style.display = 'flex';
    }

    this.drawerTitle.textContent = track.title;
    this.drawerArtist.textContent = track.artist;

    document.querySelectorAll('.track-row').forEach(row => {
      row.classList.toggle('playing', row.dataset.trackId === vId);
    });

    this.extractArtworkColors(thumbSrc);
    this.syncMiniplayerState();
  }

  extractArtworkColors(imgSrc) {
    this.resetAuraColors();
  }

  resetAuraColors() {
    document.documentElement.style.setProperty('--aura-c1', 'rgba(255, 255, 255, 0.035)');
    document.documentElement.style.setProperty('--aura-c2', 'rgba(255, 255, 255, 0.025)');
  }

  renderQueue() {
    if (!this.queueList) return;
    if (this.queue.length === 0) {
      this.queueList.innerHTML = `
        <div class="queue-empty">
          <span>Queue is empty</span>
          <small>Tracks you play will appear here.</small>
        </div>
      `;
      return;
    }

    this.queueList.innerHTML = '';
    this.queue.forEach((track, idx) => {
      const isCurrent = idx === this.currentIndex;
      const vId = track.id || track.video_id;
      const rawThumb = track.thumbnail || track.thumbnail_url || '';
      const thumbSrc = window.upgradeThumbnailUrl
        ? window.upgradeThumbnailUrl(rawThumb, vId, 800)
        : (rawThumb || (vId ? `https://i.ytimg.com/vi/${vId}/maxresdefault.jpg` : 'assets/logo.png'));

      const item = document.createElement('div');
      item.className = `queue-item ${isCurrent ? 'active' : ''}`;
      item.innerHTML = `
        <img src="${thumbSrc}" referrerpolicy="no-referrer" class="queue-item-thumb" onerror="window.applyHiResThumbFallback?.(this,'${vId || ''}')">
        <div class="queue-item-details">
          <div class="queue-item-title">${track.title}</div>
          <div class="queue-item-artist">${track.artist}</div>
        </div>
      `;
      item.addEventListener('click', () => {
        this.currentIndex = idx;
        this.playTrack(track);
      });
      this.queueList.appendChild(item);
    });
  }

  clearQueue() {
    if (this.currentTrack) {
      this.queue = [this.currentTrack];
      this.originalQueue = [this.currentTrack];
      this.currentIndex = 0;
    } else {
      this.queue = [];
      this.originalQueue = [];
      this.currentIndex = -1;
    }
    this.renderQueue();
  }

  async checkIfLiked(videoId) {
    try {
      const resp = await fetch(`/api/likes/${videoId}`);
      const data = await resp.json();
      this.setPlayerLikeIcon(Boolean(data.liked));
    } catch (e) {}
  }

  setPlayerLikeIcon(isLiked) {
    if (!this.playerLikeBtn) return;
    this.playerLikeBtn.classList.toggle('liked', isLiked);
    this.playerLikeBtn.innerHTML = isLiked
      ? `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>`;
  }

  async toggleLikeCurrent() {
    if (!this.currentTrack) return;
    const isLiked = this.playerLikeBtn.classList.contains('liked');
    if (isLiked) {
      await fetch(`/api/likes/${this.currentTrack.id}`, { method: 'DELETE' });
      this.setPlayerLikeIcon(false);
      window.app?.showToast("Removed from Liked Songs");
    } else {
      await fetch('/api/likes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.currentTrack)
      });
      this.setPlayerLikeIcon(true);
      window.app?.showToast("Added to Liked Songs");
    }
    window.app?.updateLikedCount();
    if (window.app?.currentView === 'liked') {
      window.app?.loadLikedSongs();
    }
  }

  initSpeedControls() {
    this.playbackRate = 1.0;
    this.speedBtn = document.getElementById('speedBtn');
    this.speedPopup = document.getElementById('speedPopup');
    this.speedSlider = document.getElementById('speedSlider');
    this.speedValueLabel = document.getElementById('speedValueLabel');

    if (!this.speedBtn || !this.speedPopup) return;
    this.updateRangeInputFill(this.speedSlider);

    this.speedBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.equalizerPopup?.classList.add('hidden');
      this.updateEqualizerButtonState();
      this.speedPopup.classList.toggle('hidden');
      this.speedBtn.classList.toggle('active', !this.speedPopup.classList.contains('hidden') || this.playbackRate !== 1.0);
    });

    document.addEventListener('click', (e) => {
      if (!this.speedPopup.contains(e.target) && e.target !== this.speedBtn && !this.speedBtn.contains(e.target)) {
        this.speedPopup.classList.add('hidden');
        this.speedBtn.classList.toggle('active', this.playbackRate !== 1.0);
      }
    });

    if (this.speedSlider) {
      this.speedPopup.addEventListener('touchstart', e => e.stopPropagation(), { passive: true });
      this.speedPopup.addEventListener('touchmove', e => e.stopPropagation(), { passive: true });
      this.speedSlider.addEventListener('input', (e) => {
        this.setPlaybackRate(parseFloat(e.target.value), { isDragging: true });
      });
      this.speedSlider.addEventListener('change', (e) => {
        this.setPlaybackRate(parseFloat(e.target.value), { isDragging: false });
      });
    }

    if (this.speedValueLabel) {
      this.speedValueLabel.addEventListener('click', () => {
        this._lastRateDetentSnap = false;
        this.setPlaybackRate(1.0, { isDragging: false, skipDetent: true });
        this.triggerHaptic('selection');
      });
    }
  }

  initEqualizerControls() {
    this.equalizerBtn = document.getElementById('tunerBtn');
    this.equalizerPopup = document.getElementById('tunerPopup');
    this.equalizerResetBtn = document.getElementById('tunerResetBtn');
    this.equalizerGains = { bass: 0, mid: 0, treble: 0 };
    this.equalizerSliders = {};
    this.equalizerLabels = {};

    ['bass', 'mid', 'treble'].forEach((band) => {
      const slider = document.getElementById(`${band}Slider`);
      const label = document.getElementById(`${band}Value`);
      let saved = 0;
      try {
        const stored = Number.parseFloat(localStorage.getItem(`lucamusic-eq-${band}`));
        if (Number.isFinite(stored)) saved = Math.max(-12, Math.min(12, stored));
      } catch (e) {}

      this.equalizerSliders[band] = slider;
      this.equalizerLabels[band] = label;
      this.setEqualizerBand(band, saved, { isDragging: false, skipDetent: true });
      if (slider) {
        slider.value = String(saved);
        this.updateRangeInputFill(slider);
        slider.addEventListener('input', (event) => this.setEqualizerBand(band, event.target.value, { isDragging: true }));
        slider.addEventListener('change', (event) => this.setEqualizerBand(band, event.target.value, { isDragging: false }));
      }
    });

    if (!this.equalizerBtn || !this.equalizerPopup) return;
    this.equalizerPopup.addEventListener('touchstart', event => event.stopPropagation(), { passive: true });
    this.equalizerPopup.addEventListener('touchmove', event => event.stopPropagation(), { passive: true });
    this.equalizerBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.speedPopup?.classList.add('hidden');
      this.speedBtn?.classList.toggle('active', this.playbackRate !== 1.0);
      this.equalizerPopup.classList.toggle('hidden');
      this.updateEqualizerButtonState();
    });
    this.equalizerPopup.addEventListener('click', event => event.stopPropagation());
    document.addEventListener('click', (event) => {
      if (!this.equalizerPopup.contains(event.target) && !this.equalizerBtn.contains(event.target)) {
        this.equalizerPopup.classList.add('hidden');
        this.updateEqualizerButtonState();
      }
    });
    this.equalizerResetBtn?.addEventListener('click', () => {
      ['bass', 'mid', 'treble'].forEach(band => this.setEqualizerBand(band, 0, { isDragging: false, skipDetent: true }));
      this.triggerHaptic('selection');
    });
    this.updateEqualizerButtonState();
  }

  setEqualizerBand(band, gain, { isDragging = false, skipDetent = false } = {}) {
    if (!this.equalizerGains || !(band in this.equalizerGains)) return;
    let value = Math.max(-12, Math.min(12, Math.round((Number(gain) || 0) * 2) / 2));
    if (!skipDetent && Math.abs(value) <= 0.45) {
      if (!this._eqDetentSnap[band]) {
        this._eqDetentSnap[band] = true;
        this.triggerHaptic('selection');
      }
      value = 0;
    } else if (Math.abs(value) > 0.6) {
      this._eqDetentSnap[band] = false;
    }

    this.equalizerGains[band] = value;
    this.visualizer?.setEqualizerBand(band, value);

    if (this.nativeAudio) {
      const pushEq = () => {
        this._eqThrottleAt = performance.now();
        this.nativeAudio?.setEqualizer(this.equalizerGains);
      };
      if (!isDragging) {
        if (this._eqPendingTimer) {
          clearTimeout(this._eqPendingTimer);
          this._eqPendingTimer = null;
        }
        pushEq();
      } else {
        const now = performance.now();
        if (now - this._eqThrottleAt >= 24) {
          pushEq();
        } else if (!this._eqPendingTimer) {
          this._eqPendingTimer = setTimeout(() => {
            this._eqPendingTimer = null;
            pushEq();
          }, 24);
        }
      }
    }

    if (this.equalizerSliders?.[band]) {
      this.equalizerSliders[band].value = String(value);
      this.updateRangeInputFill(this.equalizerSliders[band]);
    }
    if (this.equalizerLabels?.[band]) {
      const formatted = Number.isInteger(value) ? String(value) : value.toFixed(1);
      this.equalizerLabels[band].textContent = `${value > 0 ? '+' : ''}${formatted} dB`;
    }
    try { localStorage.setItem(`lucamusic-eq-${band}`, String(value)); } catch (e) {}
    this.updateEqualizerButtonState();
  }

  updateEqualizerButtonState() {
    if (!this.equalizerBtn) return;
    const adjusted = Object.values(this.equalizerGains || {}).some(value => Math.abs(value) > 0.01);
    const open = this.equalizerPopup && !this.equalizerPopup.classList.contains('hidden');
    this.equalizerBtn.classList.toggle('active', Boolean(adjusted || open));
  }

  applyPlaybackRate(isDragging = false) {
    const rate = this.playbackRate || 1.0;
    if (this.nativeAudio) {
      const pushRate = () => {
        this._rateThrottleAt = performance.now();
        this.nativeAudio.playbackRate = rate;
      };
      if (!isDragging) {
        if (this._ratePendingTimer) {
          clearTimeout(this._ratePendingTimer);
          this._ratePendingTimer = null;
        }
        pushRate();
      } else {
        const now = performance.now();
        if (now - this._rateThrottleAt >= 24) {
          pushRate();
        } else if (!this._ratePendingTimer) {
          this._ratePendingTimer = setTimeout(() => {
            this._ratePendingTimer = null;
            pushRate();
          }, 24);
        }
      }
    } else if (this.audio) {
      this.audio.preservesPitch = false;
      this.audio.mozPreservesPitch = false;
      this.audio.webkitPreservesPitch = false;
      this.audio.playbackRate = rate;
    }
    if (this.bgMusicVideo) {
      this.bgMusicVideo.playbackRate = rate;
    }
  }

  setPlaybackRate(rate, { isDragging = false, skipDetent = false } = {}) {
    let nextRate = Math.max(0.5, Math.min(2.0, Math.round((Number(rate) || 1.0) * 100) / 100));
    if (!skipDetent && Math.abs(nextRate - 1.0) <= 0.025) {
      if (!this._lastRateDetentSnap) {
        this._lastRateDetentSnap = true;
        this.triggerHaptic('selection');
      }
      nextRate = 1.0;
    } else if (Math.abs(nextRate - 1.0) > 0.03) {
      this._lastRateDetentSnap = false;
    }
    this.playbackRate = nextRate;
    this.applyPlaybackRate(isDragging);

    if (this.speedSlider) {
      this.speedSlider.value = this.playbackRate;
      this.updateRangeInputFill(this.speedSlider);
    }
    if (this.speedValueLabel) this.speedValueLabel.textContent = `${this.playbackRate.toFixed(2)}x`;
    if (this.speedBtn) {
      this.speedBtn.classList.toggle('active', this.playbackRate !== 1.0 || !this.speedPopup?.classList.contains('hidden'));
    }
  }

  formatTime(seconds) {
    if (isNaN(seconds) || seconds === null) return "0:00";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }
}

window.MusicPlayer = MusicPlayer;
