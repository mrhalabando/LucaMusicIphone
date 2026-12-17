/**
 * Frame-Rate-Independent Smooth Inertial Wheel Scroll Controller
 */
class SmoothScrollController {
  constructor(element) {
    this.el = element;
    if (!this.el) return;
    this.targetY = this.el.scrollTop;
    this.currentY = this.el.scrollTop;
    this.isAnimating = false;
    this.lastTime = 0;

    this.el.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.defaultPrevented) return;
      const maxScroll = this.el.scrollHeight - this.el.clientHeight;
      if (maxScroll <= 0) return;

      e.preventDefault();
      if (!this.isAnimating) {
        this.currentY = this.el.scrollTop;
        this.targetY = this.el.scrollTop;
      }

      const rawDelta = e.deltaMode === 1 ? e.deltaY * 36 : (e.deltaMode === 2 ? e.deltaY * 320 : e.deltaY);
      this.targetY = Math.max(0, Math.min(maxScroll, this.targetY + rawDelta * 0.88));

      if (!this.isAnimating) {
        this.isAnimating = true;
        this.lastTime = performance.now();
        requestAnimationFrame((now) => this.step(now));
      }
    }, { passive: false });

    this.el.addEventListener('scroll', () => {
      if (!this.isAnimating) {
        this.currentY = this.el.scrollTop;
        this.targetY = this.el.scrollTop;
      }
    }, { passive: true });
  }

  reset() {
    if (!this.el) return;
    this.isAnimating = false;
    this.currentY = 0;
    this.targetY = 0;
    this.el.scrollTop = 0;
  }

  step(now) {
    if (!this.el || !this.isAnimating) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
    this.lastTime = now;

    const maxScroll = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
    this.targetY = Math.min(this.targetY, maxScroll);

    const diff = this.targetY - this.currentY;
    if (Math.abs(diff) > 0.2) {
      // Smooth exponential decay (butter-smooth glide at 60Hz, 120Hz, or 240Hz)
      const factor = 1 - Math.exp(-10.5 * dt);
      this.currentY += diff * factor;
      this.el.scrollTop = this.currentY;
      requestAnimationFrame((t) => this.step(t));
    } else {
      this.currentY = this.targetY;
      this.el.scrollTop = this.targetY;
      this.isAnimating = false;
    }
  }
}

/**
 * Custom Curved Scrollbar Indicator That Bends Around Rounded Glass Island Corners
 */
class CurvedIslandScrollbar {
  constructor(shellEl, scrollEl, svgEl, pathEl) {
    this.shellEl = shellEl;
    this.scrollEl = scrollEl;
    this.svgEl = svgEl;
    this.pathEl = pathEl;
    this.totalLen = 0;
    this.lastW = 0;
    this.lastH = 0;
    this.lastR = 0;
    this.hideTimer = null;
    this.rafPending = false;
    if (!this.shellEl || !this.scrollEl || !this.svgEl || !this.pathEl) return;

    this.rebuildGeometry();
    this.update();

    const schedule = () => {
      if (this.rafPending) return;
      this.rafPending = true;
      requestAnimationFrame(() => {
        this.rafPending = false;
        this.update();
      });
    };

    const showTemporarily = () => {
      schedule();
      if (this.scrollEl.scrollHeight <= this.scrollEl.clientHeight + 4) {
        this.svgEl.classList.remove('visible');
        return;
      }
      this.svgEl.classList.add('visible');
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => {
        this.svgEl.classList.remove('visible');
      }, 850);
    };

    this.scrollEl.addEventListener('scroll', showTemporarily, { passive: true });
    this.scrollEl.addEventListener('touchstart', showTemporarily, { passive: true });
    this.scrollEl.addEventListener('touchmove', showTemporarily, { passive: true });
    window.addEventListener('resize', () => {
      this.rebuildGeometry();
      this.update();
    }, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        this.rebuildGeometry();
        this.update();
      });
      this.ro.observe(this.shellEl);
    }
  }

  rebuildGeometry() {
    if (!this.shellEl || !this.pathEl || !this.svgEl) return;
    const w = this.shellEl.clientWidth || 0;
    const h = this.shellEl.clientHeight || 0;
    const cornerR = (typeof window !== 'undefined' && window.innerWidth <= 860) ? 22 : 18;
    if (w < 40 || h < 60) return;
    if (w === this.lastW && h === this.lastH && cornerR === this.lastR) return;
    this.lastW = w;
    this.lastH = h;
    this.lastR = cornerR;

    this.svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);
    const inset = 4.5;
    const r = Math.max(4, cornerR - inset);
    const arcTheta = 0.22 * (Math.PI / 2); // curve into both top-right and bottom-right corners
    const cx = w - inset - r;
    const topCy = inset + r;
    const botCy = h - inset - r;

    const topStartX = cx + r * Math.sin(arcTheta);
    const topStartY = topCy - r * Math.cos(arcTheta);
    const rightX = w - inset;

    const botEndX = cx + r * Math.sin(arcTheta);
    const botEndY = botCy + r * Math.cos(arcTheta);

    const d = [
      `M ${topStartX.toFixed(2)} ${topStartY.toFixed(2)}`,
      `A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${rightX.toFixed(2)} ${topCy.toFixed(2)}`,
      `L ${rightX.toFixed(2)} ${botCy.toFixed(2)}`,
      `A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${botEndX.toFixed(2)} ${botEndY.toFixed(2)}`
    ].join(' ');

    this.pathEl.setAttribute('d', d);
    try {
      this.totalLen = this.pathEl.getTotalLength();
    } catch (_) {
      this.totalLen = Math.max(40, h - inset * 2);
    }
  }

  refresh() {
    this.rebuildGeometry();
    this.update();
  }

  update() {
    if (!this.scrollEl || !this.pathEl || !this.svgEl) return;
    const ch = this.scrollEl.clientHeight || 0;
    const sh = this.scrollEl.scrollHeight || 0;
    if (sh <= ch + 4 || ch <= 0) {
      this.svgEl.classList.remove('visible');
      this.pathEl.style.opacity = '0';
      return;
    }
    if (this.totalLen <= 0) this.rebuildGeometry();
    const total = this.totalLen;
    if (total <= 0) return;

    this.pathEl.style.opacity = '1';
    const maxScroll = Math.max(1, sh - ch);
    const rawScroll = this.scrollEl.scrollTop;
    const overscrollTop = rawScroll < 0 ? -rawScroll : 0;
    const overscrollBot = rawScroll > maxScroll ? (rawScroll - maxScroll) : 0;
    const clampedRatio = Math.max(0, Math.min(1, rawScroll / maxScroll));

    const baseThumbLen = Math.max(36, Math.min(total * 0.42, (ch / sh) * total));
    const shrink = Math.min(baseThumbLen * 0.48, (overscrollTop + overscrollBot) * 0.35);
    const thumbLen = Math.max(22, baseThumbLen - shrink);
    const travel = Math.max(0, total - thumbLen);
    const offset = overscrollBot > 0 ? travel : (overscrollTop > 0 ? 0 : clampedRatio * travel);

    this.pathEl.style.strokeDasharray = `${thumbLen.toFixed(2)} ${(total + 20).toFixed(2)}`;
    this.pathEl.style.strokeDashoffset = `${(-offset).toFixed(2)}`;
  }
}

/**
 * LucaMusic Main Application Controller
 */
class App {
  constructor() {
    this.player = new MusicPlayer();
    this.lyricsEngine = new LyricsEngine(
      document.getElementById('lyricsContent'),
      document.getElementById('lyricsSongTitle'),
      document.getElementById('lyricsSongArtist')
    );
    this.lyricsEngine.setAudioElement(this.player.audio);
    this.player.lyricsEngine = this.lyricsEngine;

    this.currentView = 'liked';
    this.lastMainView = 'liked';
    this.viewHistory = ['liked'];
    this.historyPos = 0;
    this.searchDebounceTimer = null;
    this.likedTracks = [];
    this.likedIds = new Set();
    this._renderedSignatures = new WeakMap();
    this.searchRequestId = 0;
    this.linkLookups = new Map();

    this.initElements();
    this.player.setVisualizerActive(false);
    this.initSmoothScrolling();
    this.bindEvents();
    this.loadInitialData();
    this.bindKeyboardShortcuts();
  }

  initElements() {
    this.contentArea = document.getElementById('contentArea');
    this.navItems = document.querySelectorAll('.nav-item');
    this.viewPanels = document.querySelectorAll('.view-panel');
    this.brandBtn = document.getElementById('brandBtn');
    this.navBackBtn = document.getElementById('navBackBtn');
    this.navForwardBtn = document.getElementById('navForwardBtn');
    this.likedCountBadge = document.getElementById('likedCountBadge');

    // Search
    this.searchInput = document.getElementById('searchInput');
    this.searchClearBtn = document.getElementById('searchClearBtn');
    this.searchSuggestions = document.getElementById('searchSuggestions');
    this.searchEmptyState = document.getElementById('searchEmptyState');
    this.searchResultsContainer = document.getElementById('searchResultsContainer');
    this.searchResultsList = document.getElementById('searchResultsList');
    this.searchQueryTitle = document.getElementById('searchQueryTitle');

    // Liked Songs View
    this.likedSongsStats = document.getElementById('likedSongsStats');
    this.likedSongsList = document.getElementById('likedSongsList');
    this.playAllLikedBtn = document.getElementById('playAllLikedBtn');
    this.shuffleLikedBtn = document.getElementById('shuffleLikedBtn');
    this.likedBannerImg = document.getElementById('likedBannerImg');
    this.likedBannerPlaceholder = document.getElementById('likedBannerPlaceholder');

    // Cloud Sync Modal
    this.cloudSyncBtn = document.getElementById('cloudSyncBtn');
    this.cloudSyncBtnLabel = document.getElementById('cloudSyncBtnLabel');
    this.syncModalBackdrop = document.getElementById('syncModalBackdrop');
    this.syncModalCloseBtn = document.getElementById('syncModalCloseBtn');
    this.syncStatusPill = document.getElementById('syncStatusPill');
    this.syncMetaRow = document.getElementById('syncMetaRow');
    this.syncMetaText = document.getElementById('syncMetaText');
    this.syncTokenInput = document.getElementById('syncTokenInput');
    this.syncErrorMsg = document.getElementById('syncErrorMsg');
    this.syncSaveBtn = document.getElementById('syncSaveBtn');
    this.syncNowBtn = document.getElementById('syncNowBtn');
    this.syncDisconnectBtn = document.getElementById('syncDisconnectBtn');
    this.syncConfigured = false;
    this.syncBusy = false;
    this.syncLastAt = null;
    this.syncGistId = '';

    // YouTube Sign-In Modal (5G / Flagged IP Permanent Access)
    this.ytAuthBtn = document.getElementById('ytAuthBtn');
    this.ytAuthBtnLabel = document.getElementById('ytAuthBtnLabel');
    this.ytAuthDot = document.getElementById('ytAuthDot');
    this.ytAuthModalBackdrop = document.getElementById('ytAuthModalBackdrop');
    this.ytAuthModalCloseBtn = document.getElementById('ytAuthModalCloseBtn');
    this.ytAuthStatusPill = document.getElementById('ytAuthStatusPill');
    this.ytAuthModalDesc = document.getElementById('ytAuthModalDesc');
    this.ytAuthErrorMsg = document.getElementById('ytAuthErrorMsg');
    this.ytAuthPrimaryBtn = document.getElementById('ytAuthPrimaryBtn');
    this.ytAuthLaterBtn = document.getElementById('ytAuthLaterBtn');
    this.ytAuthModalFooter = document.getElementById('ytAuthModalFooter');
    this.ytAuthSignOutBtn = document.getElementById('ytAuthSignOutBtn');
    this.ytSignedIn = false;
    this.ytAuthBusy = false;
    this.pendingAuthTrack = null;

    // History View
    this.historySongsStats = document.getElementById('historySongsStats');
    this.historySongsList = document.getElementById('historySongsList');
    this.playAllHistoryBtn = document.getElementById('playAllHistoryBtn');
    this.historyBannerImg = document.getElementById('historyBannerImg');
    this.historyBannerPlaceholder = document.getElementById('historyBannerPlaceholder');

    // Tool toggles
    this.lyricsBtn = document.getElementById('lyricsBtn');
    this.queueToggleBtn = document.getElementById('queueToggleBtn');
    this.queueDrawer = document.getElementById('queueDrawer');
    this.queueList = document.getElementById('queueList');
  }

  initSmoothScrolling() {
    this.contentScroller = new SmoothScrollController(this.contentArea);
    this.queueScroller = new SmoothScrollController(this.queueList);
    this.curvedScrollbar = new CurvedIslandScrollbar(
      document.getElementById('contentStageShell'),
      this.contentArea,
      document.getElementById('contentCurvedScrollbar'),
      document.getElementById('contentCurvedScrollbarThumb')
    );
  }

  bindEvents() {
    this.navItems.forEach(item => {
      item.addEventListener('click', () => {
        const view = item.dataset.view;
        this.switchView(view);
        if (view === 'search' && window.innerWidth > 860) {
          this.searchInput.focus();
        }
      });
    });

    this.brandBtn?.addEventListener('click', () => {
      this.switchView('liked');
    });

    this.navBackBtn?.addEventListener('click', () => {
      if (this.historyPos > 0) {
        this.historyPos--;
        this.switchView(this.viewHistory[this.historyPos], false);
      }
    });

    this.navForwardBtn?.addEventListener('click', () => {
      if (this.historyPos < this.viewHistory.length - 1) {
        this.historyPos++;
        this.switchView(this.viewHistory[this.historyPos], false);
      }
    });

    // Search input & debouncing
    this.searchInput.addEventListener('input', (e) => {
      const q = e.target.value;
      this.updateSearchClearState();

      if (!q.trim()) {
        this.searchSuggestions.style.display = 'none';
        this.searchResultsContainer.style.display = 'none';
        if (this.searchEmptyState) this.searchEmptyState.style.display = 'flex';
        clearTimeout(this.searchDebounceTimer);
        if (this.currentView === 'search') {
          this.switchView(this.lastMainView || 'liked');
        }
        return;
      }

      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = setTimeout(() => {
        if (q.trim().length >= 2) {
          if (this.extractYouTubeId(q)) {
            // Pasted a YouTube link: skip suggestions and look up that exact video
            this.searchSuggestions.style.display = 'none';
            this.performSearch(q.trim(), true);
          } else {
            this.fetchSuggestions(q.trim());
            this.performSearch(q.trim(), false);
          }
        }
      }, 240);
    });

    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const q = this.searchInput.value.trim();
        if (q) {
          this.searchSuggestions.style.display = 'none';
          this.performSearch(q, true);
        }
      }
    });

    this.searchClearBtn?.addEventListener('click', () => {
      this.searchInput.value = '';
      this.updateSearchClearState();
      this.searchSuggestions.style.display = 'none';
      this.searchResultsContainer.style.display = 'none';
      if (this.searchEmptyState) this.searchEmptyState.style.display = 'flex';
      if (this.currentView === 'search') {
        this.switchView(this.lastMainView || 'liked');
      }
      if (window.innerWidth > 860) {
        this.searchInput.focus();
      } else {
        this.searchInput.blur();
      }
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-container')) {
        this.searchSuggestions.style.display = 'none';
      }
    });

    // Toggle lyrics view from bottom bar button
    this.lyricsBtn?.addEventListener('click', () => {
      if (this.currentView === 'lyrics') {
        this.switchView(this.lastMainView || 'liked');
      } else {
        this.switchView('lyrics');
        if (this.player.currentTrack) {
          this.lyricsEngine.loadLyrics(this.player.currentTrack);
        }
      }
    });

    // Toggle queue drawer with smooth animation
    this.queueToggleBtn?.addEventListener('click', () => {
      this.queueDrawer.classList.toggle('hidden');
      const isOpen = !this.queueDrawer.classList.contains('hidden');
      this.queueToggleBtn.classList.toggle('active', isOpen);
      document.getElementById('app')?.classList.toggle('queue-open', isOpen);
      this.player.setVisualizerActive(isOpen);
    });

    document.getElementById('queueCloseBtn')?.addEventListener('click', () => {
      this.queueDrawer?.classList.add('hidden');
      this.queueToggleBtn?.classList.remove('active');
      document.getElementById('app')?.classList.remove('queue-open');
      this.player.setVisualizerActive(false);
    });

    // Import desktop library JSON onto iPhone
    const importBtn = document.getElementById('importLibraryBtn');
    const importInput = document.getElementById('importLibraryInput');
    if (importBtn && importInput) {
      importBtn.addEventListener('click', () => importInput.click());
      importInput.addEventListener('change', async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          const res = window.LucaMobileLibrary?.importJson(text);
          await this.updateLikedCount();
          await this.loadLikedSongs();
          this.showToast(`Imported ${res?.added || 0} songs (${res?.total || 0} total)`);
          if (this.syncConfigured) {
            this.runCloudSync({ silent: true });
          }
        } catch (err) {
          this.showToast('Invalid library file');
        } finally {
          importInput.value = '';
        }
      });
    }

    // Cloud Sync modal controls
    this.cloudSyncBtn?.addEventListener('click', () => this.openSyncModal());
    this.syncModalCloseBtn?.addEventListener('click', () => this.closeSyncModal());
    this.syncModalBackdrop?.addEventListener('click', (e) => {
      if (e.target === this.syncModalBackdrop) this.closeSyncModal();
    });
    this.syncSaveBtn?.addEventListener('click', () => this.handleSyncSave());
    this.syncNowBtn?.addEventListener('click', () => this.runCloudSync({ silent: false }));
    this.syncDisconnectBtn?.addEventListener('click', () => this.handleSyncDisconnect());
    this.syncTokenInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.handleSyncSave();
    });

    // YouTube account sign-in controls (permanent 5G playback)
    this.ytAuthBtn?.addEventListener('click', () => {
      if (!this.ytSignedIn) {
        this.startYouTubeSignIn();
      } else {
        this.openYouTubeAuthModal();
      }
    });
    this.ytAuthPrimaryBtn?.addEventListener('click', () => this.startYouTubeSignIn());
    this.ytAuthSignOutBtn?.addEventListener('click', () => this.handleYouTubeSignOut());
    this.ytAuthLaterBtn?.addEventListener('click', () => this.closeYouTubeAuthModal());
    this.ytAuthModalCloseBtn?.addEventListener('click', () => this.closeYouTubeAuthModal());
    this.ytAuthModalBackdrop?.addEventListener('click', (e) => {
      if (e.target === this.ytAuthModalBackdrop) this.closeYouTubeAuthModal();
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.syncConfigured && !this.syncBusy) {
        this.runCloudSync({ silent: true });
      }
      if (!document.hidden) {
        this.refreshYouTubeAuthStatus();
      }
    });
    window.addEventListener('pageshow', () => {
      if (this.syncConfigured && !this.syncBusy) {
        this.runCloudSync({ silent: true });
      }
    });
  }

  updateSearchClearState() {
    const hasText = this.searchInput.value.length > 0;
    if (this.searchClearBtn) {
      this.searchClearBtn.style.display = hasText ? 'inline-flex' : 'none';
    }
  }

  bindKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
        if (e.key === 'Escape') {
          document.activeElement.blur();
          this.searchSuggestions.style.display = 'none';
        }
        return;
      }

      if ((e.ctrlKey && e.key.toLowerCase() === 'k') || e.key === '/') {
        e.preventDefault();
        this.switchView('search');
        this.searchInput.focus();
      } else if (e.key === ' ') {
        e.preventDefault();
        this.player.togglePlay();
      } else if (e.key === 'k' || e.key === 'K') {
        this.player.playNext();
      } else if (e.key === 'j' || e.key === 'J') {
        this.player.playPrevious();
      } else if (e.key === 's' || e.key === 'S') {
        this.player.toggleShuffle();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.player.audio.currentTime += 5;
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.player.audio.currentTime = Math.max(0, this.player.audio.currentTime - 5);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.player.setVolume(Math.min(1, this.player.volume + 0.05));
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.player.setVolume(Math.max(0, this.player.volume - 0.05));
      } else if (e.key === 'm' || e.key === 'M') {
        this.player.toggleMute();
      } else if (e.key === 'r' || e.key === 'R') {
        this.player.toggleRepeat();
      } else if (e.key === 'l' || e.key === 'L') {
        this.lyricsBtn?.click();
      }
    });
  }

  async loadInitialData() {
    await this.updateLikedCount();
    await this.loadLikedSongs();
    await this.refreshYouTubeAuthStatus();
    await this.initCloudSync();
  }

  async initCloudSync() {
    await this.refreshSyncStatus();
    if (this.syncConfigured) {
      this.runCloudSync({ silent: true });
    }
    if (!this.syncInterval) {
      this.syncInterval = setInterval(() => {
        if (this.syncConfigured && !this.syncBusy && !document.hidden) {
          this.runCloudSync({ silent: true });
        }
      }, 90000);
    }
  }

  formatRelativeSyncTime(tsSeconds) {
    if (!tsSeconds) return 'Not synced yet';
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
    if (diff < 15) return 'Synced just now';
    if (diff < 60) return `Synced ${diff}s ago`;
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `Synced ${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `Synced ${hrs}h ago`;
    return `Synced ${Math.floor(hrs / 24)}d ago`;
  }

  updateSyncUI() {
    if (this.cloudSyncBtn) {
      this.cloudSyncBtn.classList.toggle('connected', this.syncConfigured);
      this.cloudSyncBtn.classList.toggle('syncing', this.syncBusy);
    }
    if (this.cloudSyncBtnLabel) {
      this.cloudSyncBtnLabel.textContent = this.syncBusy ? 'Syncing' : 'Sync';
    }
    if (this.syncStatusPill) {
      this.syncStatusPill.textContent = this.syncBusy
        ? 'Syncing...'
        : (this.syncConfigured ? 'Connected' : 'Not connected');
      this.syncStatusPill.classList.toggle('connected', this.syncConfigured);
    }
    if (this.syncMetaRow && this.syncMetaText) {
      if (this.syncConfigured) {
        const shortId = this.syncGistId ? ` - Gist ${this.syncGistId.slice(0, 8)}` : '';
        this.syncMetaText.textContent = `${this.formatRelativeSyncTime(this.syncLastAt)}${shortId}`;
        this.syncMetaRow.style.display = 'block';
      } else {
        this.syncMetaRow.style.display = 'none';
      }
    }
    if (this.syncSaveBtn) {
      this.syncSaveBtn.textContent = this.syncConfigured ? 'Update Token' : 'Connect & Sync';
      this.syncSaveBtn.disabled = this.syncBusy;
    }
    if (this.syncNowBtn) {
      this.syncNowBtn.style.display = this.syncConfigured ? 'inline-flex' : 'none';
      this.syncNowBtn.disabled = this.syncBusy;
    }
    if (this.syncDisconnectBtn) {
      this.syncDisconnectBtn.style.display = this.syncConfigured ? 'inline-flex' : 'none';
      this.syncDisconnectBtn.disabled = this.syncBusy;
    }
    if (this.syncTokenInput) {
      this.syncTokenInput.placeholder = this.syncConfigured
        ? 'Token saved (paste new token to replace)'
        : 'ghp_... or github_pat_...';
    }
  }

  async refreshSyncStatus() {
    try {
      const resp = await fetch('/api/sync/status');
      if (!resp.ok) return;
      const data = await resp.json();
      this.syncConfigured = Boolean(data.configured);
      this.syncGistId = data.gist_id || '';
      this.syncLastAt = data.last_sync_at || null;
      this.updateSyncUI();
    } catch (e) {}
  }

  openSyncModal() {
    if (!this.syncModalBackdrop) return;
    if (this.syncErrorMsg) {
      this.syncErrorMsg.style.display = 'none';
      this.syncErrorMsg.textContent = '';
    }
    if (this.syncTokenInput) this.syncTokenInput.value = '';
    this.syncModalBackdrop.classList.remove('hidden');
    this.refreshSyncStatus();
  }

  closeSyncModal() {
    if (!this.syncModalBackdrop) return;
    this.syncModalBackdrop.classList.add('hidden');
  }

  async handleSyncSave() {
    const token = (this.syncTokenInput?.value || '').trim();
    if (!token) {
      if (this.syncConfigured) {
        return this.runCloudSync({ silent: false });
      }
      if (this.syncErrorMsg) {
        this.syncErrorMsg.textContent = 'Paste a GitHub token with the gist scope first.';
        this.syncErrorMsg.style.display = 'block';
      }
      return;
    }
    await this.runCloudSync({ silent: false, token });
  }

  async runCloudSync({ silent = false, token = null } = {}) {
    if (this.syncBusy) return;
    this.syncBusy = true;
    if (this.syncErrorMsg) {
      this.syncErrorMsg.style.display = 'none';
      this.syncErrorMsg.textContent = '';
    }
    this.updateSyncUI();
    try {
      const endpoint = token ? '/api/sync/config' : '/api/sync/now';
      const opts = token
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }
        : { method: 'POST' };
      const resp = await fetch(endpoint, opts);
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        const msg = data.detail || data.error || 'Sync failed';
        if (!silent) {
          if (this.syncErrorMsg) {
            this.syncErrorMsg.textContent = msg;
            this.syncErrorMsg.style.display = 'block';
          }
          this.showToast(msg);
        }
        return;
      }

      const prevCount = this.likedTracks.length;
      this.syncConfigured = true;
      this.syncGistId = data.gist_id || this.syncGistId;
      this.syncLastAt = data.last_sync_at || Math.floor(Date.now() / 1000);
      if (this.syncTokenInput && token) this.syncTokenInput.value = '';

      await this.updateLikedCount();
      if (!silent || prevCount !== data.count || this.currentView === 'liked') {
        await this.loadLikedSongs();
      }
      if (this.player?.currentTrack && typeof this.player.checkIfLiked === 'function') {
        this.player.checkIfLiked(this.player.currentTrack.id || this.player.currentTrack.video_id);
      }

      if (!silent) {
        this.showToast(`Synced ${data.count} liked song${data.count === 1 ? '' : 's'}`);
      }
    } catch (e) {
      if (!silent) {
        const msg = 'Could not reach GitHub Gist. Check your connection.';
        if (this.syncErrorMsg) {
          this.syncErrorMsg.textContent = msg;
          this.syncErrorMsg.style.display = 'block';
        }
        this.showToast(msg);
      }
    } finally {
      this.syncBusy = false;
      this.updateSyncUI();
    }
  }

  async handleSyncDisconnect() {
    if (this.syncBusy) return;
    try {
      await fetch('/api/sync/disconnect', { method: 'POST' });
      this.syncConfigured = false;
      this.syncGistId = '';
      this.syncLastAt = null;
      if (this.syncTokenInput) this.syncTokenInput.value = '';
      this.updateSyncUI();
      this.showToast('Cloud sync disconnected');
    } catch (e) {
      this.showToast('Failed to disconnect cloud sync');
    }
  }

  updateYouTubeAuthUI(customDesc = null) {
    if (this.ytAuthBtn) {
      this.ytAuthBtn.classList.toggle('connected', this.ytSignedIn);
    }
    if (this.ytAuthStatusPill) {
      this.ytAuthStatusPill.textContent = this.ytSignedIn ? 'Connected' : 'Not signed in';
      this.ytAuthStatusPill.classList.toggle('connected', this.ytSignedIn);
    }
    if (this.ytAuthModalDesc) {
      this.ytAuthModalDesc.textContent = customDesc || (this.ytSignedIn
        ? 'Your YouTube account is connected. Songs play automatically on both 5G and Wi-Fi.'
        : 'Sign in once with your YouTube or Google account to keep playback working permanently on 5G and Wi-Fi.');
    }
    if (this.ytAuthPrimaryBtn) {
      this.ytAuthPrimaryBtn.textContent = this.ytSignedIn ? 'Reconnect' : 'Sign in to YouTube';
      this.ytAuthPrimaryBtn.disabled = this.ytAuthBusy;
    }
    if (this.ytAuthModalFooter) {
      this.ytAuthModalFooter.style.display = this.ytSignedIn ? 'flex' : 'none';
    }
    if (this.ytAuthSignOutBtn) {
      this.ytAuthSignOutBtn.disabled = this.ytAuthBusy;
    }
  }

  async refreshYouTubeAuthStatus() {
    try {
      const authApi = window.LucaMobileAuth;
      if (authApi && typeof authApi.getStatus === 'function') {
        const res = await authApi.getStatus(true);
        this.ytSignedIn = Boolean(res?.signedIn);
      } else {
        const resp = await fetch('/api/youtube/status?fresh=1');
        if (resp.ok) {
          const data = await resp.json();
          this.ytSignedIn = Boolean(data?.signedIn);
        }
      }
      this.updateYouTubeAuthUI();
    } catch (_) {}
  }

  openYouTubeAuthModal(customDesc = null) {
    if (!this.ytAuthModalBackdrop) return;
    if (this.ytAuthErrorMsg) {
      this.ytAuthErrorMsg.style.display = 'none';
      this.ytAuthErrorMsg.textContent = '';
    }
    this.updateYouTubeAuthUI(customDesc);
    this.ytAuthModalBackdrop.classList.remove('hidden');
    this.refreshYouTubeAuthStatus();
  }

  closeYouTubeAuthModal() {
    if (!this.ytAuthModalBackdrop) return;
    this.ytAuthModalBackdrop.classList.add('hidden');
  }

  promptYouTubeSignIn(failedTrack = null) {
    this.pendingAuthTrack = failedTrack || this.player?.currentTrack || null;
    this.openYouTubeAuthModal(
      this.ytSignedIn
        ? 'Your YouTube session expired on 5G. Tap Reconnect once to keep playback working permanently.'
        : '5G requires a one-time YouTube sign-in to verify your device. Sign in once and playback stays unlocked permanently.'
    );
  }

  async startYouTubeSignIn() {
    if (this.ytAuthBusy) return;
    if (!window.Capacitor?.isNativePlatform?.()) {
      this.showToast('YouTube sign-in is only needed in the iPhone app');
      return;
    }
    this.ytAuthBusy = true;
    if (this.ytAuthErrorMsg) {
      this.ytAuthErrorMsg.style.display = 'none';
      this.ytAuthErrorMsg.textContent = '';
    }
    this.updateYouTubeAuthUI();
    try {
      const authApi = window.LucaMobileAuth;
      const res = authApi && typeof authApi.signIn === 'function'
        ? await authApi.signIn()
        : await fetch('/api/youtube/signin', { method: 'POST' }).then(r => r.json());
      this.ytSignedIn = Boolean(res?.signedIn);
      this.updateYouTubeAuthUI();

      if (this.ytSignedIn) {
        this.closeYouTubeAuthModal();
        this.showToast('YouTube signed in for 5G');
        const replay = this.pendingAuthTrack;
        this.pendingAuthTrack = null;
        if (replay && this.player) {
          this.player.playTrack(replay, this.player.queue, { forceFresh: true });
        }
      } else if (!res?.cancelled) {
        const msg = 'Finish signing in to YouTube inside the popup, then tap Done.';
        if (this.ytAuthErrorMsg) {
          this.ytAuthErrorMsg.textContent = msg;
          this.ytAuthErrorMsg.style.display = 'block';
        } else {
          this.showToast(msg);
        }
      }
    } catch (e) {
      const msg = 'Could not open YouTube sign-in. Try again.';
      if (this.ytAuthErrorMsg) {
        this.ytAuthErrorMsg.textContent = msg;
        this.ytAuthErrorMsg.style.display = 'block';
      } else {
        this.showToast(msg);
      }
    } finally {
      this.ytAuthBusy = false;
      this.updateYouTubeAuthUI();
    }
  }

  async handleYouTubeSignOut() {
    if (this.ytAuthBusy) return;
    this.ytAuthBusy = true;
    this.updateYouTubeAuthUI();
    try {
      const authApi = window.LucaMobileAuth;
      if (authApi && typeof authApi.signOut === 'function') {
        await authApi.signOut();
      } else {
        await fetch('/api/youtube/signout', { method: 'POST' });
      }
      this.ytSignedIn = false;
      this.pendingAuthTrack = null;
      this.closeYouTubeAuthModal();
      this.showToast('Signed out of YouTube');
    } catch (_) {
      this.showToast('Could not sign out');
    } finally {
      this.ytAuthBusy = false;
      this.updateYouTubeAuthUI();
    }
  }

  switchView(viewName, recordHistory = true) {
    if (!viewName) return;
    const prevView = this.currentView;
    if (prevView === viewName) return;

    if (window.innerWidth <= 860 && this.queueDrawer && !this.queueDrawer.classList.contains('hidden')) {
      this.queueDrawer.classList.add('hidden');
      this.queueToggleBtn?.classList.remove('active');
      document.getElementById('app')?.classList.remove('queue-open');
      this.player.setVisualizerActive(false);
    }
    if (viewName !== 'lyrics' && viewName !== 'search') {
      this.lastMainView = viewName;
    }
    this.currentView = viewName;

    if (recordHistory && this.viewHistory[this.historyPos] !== viewName) {
      this.viewHistory = this.viewHistory.slice(0, this.historyPos + 1);
      this.viewHistory.push(viewName);
      this.historyPos = this.viewHistory.length - 1;
    }

    const tabOrder = { liked: 0, history: 1, search: 2 };
    let enterClass = 'view-enter-up';
    if (viewName in tabOrder && prevView in tabOrder) {
      enterClass = tabOrder[viewName] >= tabOrder[prevView] ? 'view-enter-right' : 'view-enter-left';
    } else if (viewName === 'lyrics') {
      enterClass = 'view-enter-up';
    } else {
      enterClass = 'view-enter-fade';
    }

    this.navItems.forEach(item => {
      item.classList.toggle('active', item.dataset.view === viewName);
    });

    this.viewPanels.forEach(panel => {
      panel.classList.remove('active', 'view-enter-right', 'view-enter-left', 'view-enter-up', 'view-enter-fade');
      panel.style.display = 'none';
    });

    const target = document.getElementById(`${viewName}View`);
    if (target) {
      target.style.display = 'flex';
      target.classList.add('active', enterClass);
    }

    if (this.contentScroller) {
      this.contentScroller.reset();
    }

    if (this.lyricsBtn) {
      this.lyricsBtn.classList.toggle('active', viewName === 'lyrics');
    }
    document.getElementById('app')?.classList.toggle('lyrics-active', viewName === 'lyrics');
    requestAnimationFrame(() => this.curvedScrollbar?.refresh());

    // Refresh data after the transition frame starts so the animation runs at a locked 60/120fps
    if (viewName === 'liked') {
      requestAnimationFrame(() => this.loadLikedSongs());
    } else if (viewName === 'history') {
      requestAnimationFrame(() => this.loadHistory());
    } else if (viewName === 'lyrics') {
      if (this.player.currentTrack) {
        this.lyricsEngine.loadLyrics(this.player.currentTrack);
      }
      if (typeof this.lyricsEngine.syncImmediately === 'function') {
        requestAnimationFrame(() => this.lyricsEngine.syncImmediately());
      }
    }
  }

  async fetchSuggestions(query) {
    try {
      const resp = await fetch(`/api/suggestions?q=${encodeURIComponent(query)}`);
      const data = await resp.json();
      const list = data.suggestions || [];
      if (list.length === 0 || document.activeElement !== this.searchInput || this.extractYouTubeId(this.searchInput.value)) {
        this.searchSuggestions.style.display = 'none';
        return;
      }

      this.searchSuggestions.innerHTML = '';
      list.slice(0, 6).forEach(itemText => {
        const div = document.createElement('div');
        div.className = 'search-suggestion-item';
        div.innerHTML = `
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <circle cx="11" cy="11" r="7"/><path d="m16.2 16.2 4.3 4.3"/>
          </svg>
          <span>${itemText}</span>
        `;
        div.addEventListener('click', () => {
          this.searchInput.value = itemText;
          this.updateSearchClearState();
          this.searchSuggestions.style.display = 'none';
          this.performSearch(itemText, true);
        });
        this.searchSuggestions.appendChild(div);
      });
      this.searchSuggestions.style.display = 'block';
    } catch (e) {
      this.searchSuggestions.style.display = 'none';
    }
  }

  async performSearch(query, isExplicit = false) {
    const requestId = ++this.searchRequestId;
    const linkVideoId = this.extractYouTubeId(query);
    if (linkVideoId) {
      return this.performLinkLookup(linkVideoId, requestId);
    }

    if (this.currentView !== 'search') this.switchView('search');
    if (this.searchEmptyState) this.searchEmptyState.style.display = 'none';
    this.searchResultsContainer.style.display = 'block';
    this.searchQueryTitle.textContent = `Results for "${query}"`;

    if (isExplicit) {
      this.searchResultsList.innerHTML = '<div class="spinner"></div>';
    }

    try {
      const resp = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
      const data = await resp.json();
      if (requestId !== this.searchRequestId) return;
      this.renderTrackList(this.searchResultsList, data.results || []);
    } catch (e) {
      if (requestId !== this.searchRequestId) return;
      this.searchResultsList.innerHTML = '<div style="color: var(--text-muted); padding: 20px;">Search request failed. Please try again.</div>';
    }
  }

  /**
   * Returns the 11-character video ID if `text` is a YouTube / YouTube Music link, otherwise null.
   * Handles youtube.com/watch?v=, youtu.be/, music.youtube.com, m.youtube.com, /shorts/, /embed/, /live/.
   */
  extractYouTubeId(text) {
    if (!text) return null;
    let raw = String(text).trim();
    if (!/youtu\.?be/i.test(raw)) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;

    let url;
    try {
      url = new URL(raw);
    } catch (e) {
      return null;
    }

    const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
    let id = null;
    if (host === 'youtu.be') {
      id = url.pathname.split('/')[1];
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      id = url.searchParams.get('v');
      if (!id) {
        const m = url.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([^/?#]+)/);
        if (m) id = m[1];
      }
    }
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }

  /**
   * Looks up the exact video from a pasted YouTube link and shows it as the only result.
   */
  async performLinkLookup(videoId, requestId) {
    if (this.currentView !== 'search') this.switchView('search');
    if (this.searchEmptyState) this.searchEmptyState.style.display = 'none';
    this.searchResultsContainer.style.display = 'block';
    this.searchQueryTitle.textContent = 'From YouTube link';
    this.searchResultsList.innerHTML = '<div class="spinner"></div>';

    // Reuse an in-flight/finished lookup so typing + Enter don't extract the same video twice
    let lookup = this.linkLookups.get(videoId);
    if (!lookup) {
      lookup = fetch(`/api/stream/${encodeURIComponent(videoId)}`).then(resp => {
        if (!resp.ok) throw new Error(`Link lookup failed (${resp.status})`);
        return resp.json();
      });
      this.linkLookups.set(videoId, lookup);
      lookup.catch(() => this.linkLookups.delete(videoId));
    }

    try {
      const info = await lookup;
      if (requestId !== this.searchRequestId) return;
      this.renderTrackList(this.searchResultsList, [this.buildTrackFromLinkInfo(videoId, info)]);
    } catch (e) {
      if (requestId !== this.searchRequestId) return;
      this.searchResultsList.innerHTML = '<div style="color: var(--text-muted); padding: 20px;">Couldn\'t load that YouTube link. Check the link and try again.</div>';
    }
  }

  buildTrackFromLinkInfo(videoId, info) {
    let title = String(info.title || '').trim() || 'Unknown Title';
    let artist = String(info.artist || '').trim()
      .replace(/\s+-\s+topic$/i, '')
      .replace(/\s*vevo$/i, '')
      .trim();

    // Music videos are usually titled "Artist - Song"; split that into artist + title.
    // Skip titles like "Song - Remastered 2009" where the right side is just a version tag.
    const parts = title.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const left = norm(parts[0]);
      const channel = norm(artist);
      const leftIsChannel = left.length >= 3 && channel.length >= 3 && (left.includes(channel) || channel.includes(left));
      const rightOutsideBrackets = parts.slice(1).join(' ').replace(/[(\[][^)\]]*[)\]]/g, '');
      const rightIsVersionTag = /\b(?:remaster(?:ed)?|remix|live|version|edit|mix|acoustic|mono|stereo|radio|demo|instrumental|bonus|extended|reprise|sped up|slowed)\b/i.test(rightOutsideBrackets);
      if (leftIsChannel || (parts.length === 2 && !rightIsVersionTag)) {
        artist = parts[0].trim();
        title = parts.slice(1).join(' - ').trim();
      }
    }

    // Drop video-only tags like "(Official Music Video)" or "[Lyrics]"
    const cleanedTitle = title
      .replace(/\s*[(\[][^)\]]*\b(?:official|lyrics?|audio|video|visuali[sz]er|hd|hq|4k|mv)\b[^)\]]*[)\]]/gi, '')
      .trim();
    if (cleanedTitle) title = cleanedTitle;

    const duration = parseInt(info.duration, 10) || 0;
    return {
      id: videoId,
      title,
      artist: artist || 'Unknown Artist',
      album: '',
      duration,
      duration_formatted: info.duration_formatted || '0:00',
      thumbnail: window.upgradeThumbnailUrl
        ? window.upgradeThumbnailUrl(info.thumbnail || '', videoId, 800)
        : (info.thumbnail || `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`),
    };
  }

  renderTrackList(container, tracks, { force = false } = {}) {
    if (!container) return;
    if (!tracks || tracks.length === 0) {
      this._renderedSignatures.set(container, '__empty__');
      container.innerHTML = '<div style="color: var(--text-muted); padding: 24px 12px;">No tracks found.</div>';
      return;
    }

    const signature = tracks.map(t => t.id || t.video_id || '').join('|');
    const curId = this.player.currentTrack ? (this.player.currentTrack.id || this.player.currentTrack.video_id) : '';
    const isLikedList = container === this.likedSongsList;

    // Fast path: list unchanged -> update playing/liked classes in <1ms instead of destroying 131 DOM nodes
    if (!force && this._renderedSignatures.get(container) === signature && container.children.length === tracks.length) {
      for (let i = 0; i < container.children.length; i++) {
        const row = container.children[i];
        const rId = row.dataset.trackId;
        row.classList.toggle('playing', Boolean(curId && rId === curId));
        const btn = row.querySelector('.like-btn');
        if (btn) {
          const liked = isLikedList || this.likedIds.has(rId);
          if (btn.classList.contains('liked') !== liked) {
            btn.classList.toggle('liked', liked);
            btn.innerHTML = liked
              ? `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>`
              : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>`;
          }
        }
      }
      return;
    }

    this._renderedSignatures.set(container, signature);
    const fragment = document.createDocumentFragment();

    tracks.forEach((track, index) => {
      const trackId = track.id || track.video_id;
      const rawThumb = track.thumbnail || track.thumbnail_url || track.cover_url || '';
      const thumb = window.upgradeThumbnailUrl
        ? window.upgradeThumbnailUrl(rawThumb, trackId, 240)
        : (rawThumb || (trackId ? `https://i.ytimg.com/vi/${trackId}/hqdefault.jpg` : 'assets/logo.png'));
      track.id = trackId;
      track.thumbnail = rawThumb
        ? (window.upgradeThumbnailUrl ? window.upgradeThumbnailUrl(rawThumb, trackId, 800) : rawThumb)
        : thumb;

      const isPlaying = Boolean(curId && curId === trackId);
      const isLikedNow = isLikedList || this.likedIds.has(trackId);

      const row = document.createElement('div');
      row.className = `track-row ${isPlaying ? 'playing' : ''}`;
      row.dataset.trackId = trackId;
      row.innerHTML = `
        <div class="row-index">${index + 1}</div>
        <img src="${thumb}" referrerpolicy="no-referrer" class="row-thumb" decoding="async" onerror="window.applyHiResThumbFallback?.(this,'${trackId || ''}')">
        <div class="row-info">
          <div class="row-title">${track.title}</div>
          <div class="row-artist">${track.artist}</div>
        </div>
        <div class="row-album">${track.album || track.artist || '-'}</div>
        <div class="row-duration">${track.duration_formatted || '0:00'}</div>
        <div class="row-actions">
          <button class="like-btn${isLikedNow ? ' liked' : ''}" type="button" data-action="like">
            ${isLikedNow
              ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>'
              : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>'}
          </button>
        </div>
      `;

      const setRowLikedState = (liked) => {
        const btn = row.querySelector('.like-btn');
        if (!btn) return;
        btn.classList.toggle('liked', liked);
        btn.innerHTML = liked
          ? `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>`
          : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.4s-7.5-4.7-7.5-10.3A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.5 3c0 5.6-7.5 10.3-7.5 10.3Z"/></svg>`;
      };

      row.addEventListener('click', async (e) => {
        const likeBtn = e.target.closest('[data-action="like"]');
        if (likeBtn) {
          e.stopPropagation();
          const isLiked = likeBtn.classList.contains('liked');
          if (isLiked) {
            await fetch(`/api/likes/${track.id}`, { method: 'DELETE' });
            this.likedIds.delete(track.id);
            setRowLikedState(false);
            this.showToast("Removed from Liked Songs");
          } else {
            await fetch('/api/likes', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(track)
            });
            this.likedIds.add(track.id);
            setRowLikedState(true);
            this.showToast("Added to Liked Songs");
          }
          if (this.player.currentTrack && (this.player.currentTrack.id === track.id || this.player.currentTrack.video_id === track.id)) {
            this.player.checkIfLiked(track.id);
          }
          this.updateLikedCount();
          return;
        }

        document.querySelectorAll('.track-row.playing').forEach(r => r.classList.remove('playing'));
        row.classList.add('playing');
        if (container === this.searchResultsList) {
          this.player.playSearchTrack(track);
        } else {
          this.player.playTrack(track, tracks);
        }
      });

      fragment.appendChild(row);
    });

    container.innerHTML = '';
    container.appendChild(fragment);
    requestAnimationFrame(() => this.curvedScrollbar?.refresh());
  }

  async loadLikedSongs() {
    if (!this.likedSongsList.hasChildNodes() || this.likedSongsList.children.length === 0) {
      this.likedSongsList.innerHTML = '<div class="spinner"></div>';
    }
    try {
      const resp = await fetch('/api/likes');
      const data = await resp.json();
      const likes = data.likes || [];
      this.likedTracks = likes;
      this.likedIds = new Set(likes.map(t => t.id || t.video_id).filter(Boolean));

      if (this.likedSongsStats) {
        this.likedSongsStats.textContent = `${likes.length} song${likes.length === 1 ? '' : 's'}`;
      }

      if (likes.length > 0 && this.likedBannerImg) {
        const firstId = likes[0].id || likes[0].video_id;
        const rawThumb = likes[0].thumbnail || likes[0].thumbnail_url || '';
        const thumb = window.upgradeThumbnailUrl
          ? window.upgradeThumbnailUrl(rawThumb, firstId, 1200)
          : (rawThumb || (firstId ? `https://i.ytimg.com/vi/${firstId}/maxresdefault.jpg` : ''));
        if (thumb && !thumb.includes('logo.png')) {
          this.likedBannerImg.classList.remove('yt-letterbox');
          if (this.likedBannerImg.dataset) this.likedBannerImg.dataset.thumbStage = '0';
          this.likedBannerImg.onerror = () => {
            if (window.applyHiResThumbFallback) {
              window.applyHiResThumbFallback(this.likedBannerImg, firstId, () => {
                this.likedBannerImg.style.display = 'none';
                if (this.likedBannerPlaceholder) this.likedBannerPlaceholder.style.display = 'flex';
              });
            } else {
              this.likedBannerImg.onerror = null;
              this.likedBannerImg.style.display = 'none';
              if (this.likedBannerPlaceholder) this.likedBannerPlaceholder.style.display = 'flex';
            }
          };
          this.likedBannerImg.src = thumb;
          this.likedBannerImg.style.display = 'block';
          if (this.likedBannerPlaceholder) this.likedBannerPlaceholder.style.display = 'none';
        }
      }

      this.renderTrackList(this.likedSongsList, likes);

      if (this.playAllLikedBtn) {
        this.playAllLikedBtn.onclick = () => {
          if (likes.length > 0) this.player.playTrack(likes[0], likes);
        };
      }
      if (this.shuffleLikedBtn) {
        this.shuffleLikedBtn.onclick = () => {
          if (likes.length > 0) {
            const shuffled = [...likes];
            for (let i = shuffled.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
            }
            this.player.playTrack(shuffled[0], shuffled);
          }
        };
      }
    } catch (e) {
      this.likedSongsList.innerHTML = '<div style="color: var(--text-muted); padding: 20px;">Failed to load liked songs.</div>';
    }
  }

  async updateLikedCount() {
    try {
      const resp = await fetch('/api/likes');
      const data = await resp.json();
      const count = data.likes ? data.likes.length : 0;
      if (this.likedCountBadge) this.likedCountBadge.textContent = count;
    } catch (e) {}
  }

  async loadHistory() {
    if (!this.historySongsList.hasChildNodes() || this.historySongsList.children.length === 0) {
      this.historySongsList.innerHTML = '<div class="spinner"></div>';
    }
    try {
      const resp = await fetch('/api/history');
      const data = await resp.json();
      const history = data.history || [];

      if (this.historySongsStats) {
        this.historySongsStats.textContent = `${history.length} track${history.length === 1 ? '' : 's'}`;
      }

      if (history.length > 0 && this.historyBannerImg) {
        const firstId = history[0].id || history[0].video_id;
        const rawThumb = history[0].thumbnail || history[0].thumbnail_url || '';
        const thumb = window.upgradeThumbnailUrl
          ? window.upgradeThumbnailUrl(rawThumb, firstId, 1200)
          : (rawThumb || (firstId ? `https://i.ytimg.com/vi/${firstId}/maxresdefault.jpg` : ''));
        if (thumb && !thumb.includes('logo.png')) {
          this.historyBannerImg.classList.remove('yt-letterbox');
          if (this.historyBannerImg.dataset) this.historyBannerImg.dataset.thumbStage = '0';
          this.historyBannerImg.onerror = () => {
            if (window.applyHiResThumbFallback) {
              window.applyHiResThumbFallback(this.historyBannerImg, firstId, () => {
                this.historyBannerImg.style.display = 'none';
                if (this.historyBannerPlaceholder) this.historyBannerPlaceholder.style.display = 'flex';
              });
            } else {
              this.historyBannerImg.onerror = null;
              this.historyBannerImg.style.display = 'none';
              if (this.historyBannerPlaceholder) this.historyBannerPlaceholder.style.display = 'flex';
            }
          };
          this.historyBannerImg.src = thumb;
          this.historyBannerImg.style.display = 'block';
          if (this.historyBannerPlaceholder) this.historyBannerPlaceholder.style.display = 'none';
        }
      }

      this.renderTrackList(this.historySongsList, history);

      if (this.playAllHistoryBtn) {
        this.playAllHistoryBtn.onclick = () => {
          if (history.length > 0) this.player.playTrack(history[0], history);
        };
      }
    } catch (e) {
      this.historySongsList.innerHTML = '<div style="color: var(--text-muted); padding: 20px;">Failed to load history.</div>';
    }
  }

  showToast(message) {
    const container = document.getElementById('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 2600);
  }
}

function sendWinMessage(msg) {
  if (window.electronAPI) {
    if (msg === 'minimize') window.electronAPI.minimize();
    if (msg === 'maximize') window.electronAPI.maximize();
    if (msg === 'close') window.electronAPI.close();
  } else if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
    window.chrome.webview.postMessage(msg);
  } else if (window.pywebview && window.pywebview.api) {
    if (msg === 'drag' && window.pywebview.api.start_drag) window.pywebview.api.start_drag();
    if (msg === 'minimize' && window.pywebview.api.minimize) window.pywebview.api.minimize();
    if (msg === 'maximize' && window.pywebview.api.toggle_maximize) window.pywebview.api.toggle_maximize();
    if (msg === 'close' && window.pywebview.api.close) window.pywebview.api.close();
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.app = new App();

  // Only allow dragging from the top bar
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('input, button, a, .search-container, .window-controls')) {
      return;
    }
    if (e.target.closest('.top-header')) {
      sendWinMessage('drag');
    }
  });
});
