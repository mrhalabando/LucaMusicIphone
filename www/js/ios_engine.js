/**
 * LucaMusic On-Device iOS Engine
 * Replaces the local Python FastAPI server with direct client-side InnerTube,
 * lrclib.net synced lyrics, and persistent on-device storage using CapacitorHttp.
 */
(() => {
  const rawFetch = window.fetch.bind(window);
  const STREAM_CACHE = new Map();
  const VIDEO_CACHE = new Map();
  const CACHE_TTL_MS = 25 * 60 * 1000;
  const VISITOR_TTL_MS = 30 * 60 * 1000;

  const STORAGE_KEYS = {
    LIKES: 'lucamusic_ios_likes_v1',
    HISTORY: 'lucamusic_ios_history_v1',
    SETTINGS: 'lucamusic_ios_settings_v1',
    DELETED_LIKES: 'lucamusic_ios_deleted_likes_v1',
    SYNC_TOKEN: 'lucamusic_ios_gist_token_v1',
    SYNC_GIST_ID: 'lucamusic_ios_gist_id_v1',
    LAST_SYNC_AT: 'lucamusic_ios_last_sync_at_v1'
  };

  const SYNC_FILENAME = 'lucamusic_sync.json';
  const GIST_DESCRIPTION = 'LucaMusic Private Cloud Sync (Liked Songs)';
  const GITHUB_API = 'https://api.github.com';

  function safeJsonParse(str, fallback) {
    try {
      return str ? JSON.parse(str) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  }

  function parseDurationStr(durationStr) {
    if (!durationStr) return 0;
    const parts = String(durationStr).trim().split(':').map(Number);
    if (parts.some(isNaN)) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  function upgradeThumbnailUrl(rawUrl, videoId = '', size = 800) {
    let u = String(rawUrl || '').trim();
    if (!u || u.includes('logo.png') || u.includes('icon.')) {
      return videoId ? `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg` : 'assets/logo.png';
    }
    if (u.startsWith('//')) u = 'https:' + u;
    if (/googleusercontent\.com|ggpht\.com/i.test(u)) {
      if (/=w\d+-h\d+/i.test(u)) {
        u = u.replace(/=w\d+-h\d+[^&?]*$/, `=w${size}-h${size}-l90-rj`);
      } else if (/=s\d+/i.test(u)) {
        u = u.replace(/=s\d+[^&?]*$/, `=w${size}-h${size}-l90-rj`);
      }
      return u;
    }
    const ytMatch = u.match(/^(https?:\/\/i\d*\.ytimg\.com\/vi(?:_webp)?\/[^/]+)\/(?:default|mqdefault|hqdefault|sddefault)\.(jpg|webp)(\?.*)?$/i);
    if (ytMatch) {
      return `${ytMatch[1]}/maxresdefault.jpg`;
    }
    return u;
  }

  function applyHiResThumbFallback(imgEl, videoId = '', onTotalFailure = null) {
    if (!imgEl) return;
    if (imgEl.dataset) imgEl.dataset.thumbStage = String((Number(imgEl.dataset.thumbStage) || 0) + 1);
    const cur = imgEl.src || '';
    const vId = String(videoId || '').trim();
    if (vId) {
      if (cur.includes('maxresdefault.jpg')) {
        imgEl.src = `https://i.ytimg.com/vi/${vId}/sddefault.jpg`;
        return;
      }
      if (cur.includes('sddefault.jpg')) {
        imgEl.classList?.add('yt-letterbox');
        imgEl.src = `https://i.ytimg.com/vi/${vId}/hqdefault.jpg`;
        return;
      }
      if (!cur.includes('hqdefault.jpg') && Number(imgEl.dataset?.thumbStage || 0) <= 1) {
        imgEl.src = `https://i.ytimg.com/vi/${vId}/maxresdefault.jpg`;
        return;
      }
    }
    imgEl.onerror = null;
    if (typeof onTotalFailure === 'function') {
      onTotalFailure();
    } else {
      imgEl.classList?.remove('yt-letterbox');
      imgEl.src = 'assets/logo.png';
    }
  }

  window.upgradeThumbnailUrl = upgradeThumbnailUrl;
  window.applyHiResThumbFallback = applyHiResThumbFallback;

  function cleanThumbnail(thumbnails, videoId = '', size = 800) {
    if (Array.isArray(thumbnails) && thumbnails.length > 0) {
      let best = thumbnails[thumbnails.length - 1]?.url || '';
      if (best) {
        return upgradeThumbnailUrl(best, videoId, size);
      }
    }
    if (videoId) return `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
    return 'assets/logo.png';
  }

  function normalizeTrack(track) {
    if (!track) return null;
    const vId = track.id || track.video_id;
    if (!vId) return null;
    const thumb = upgradeThumbnailUrl(track.thumbnail || track.thumbnail_url || '', String(vId), 800);
    const dur = Math.max(0, parseInt(track.duration, 10) || parseDurationStr(track.duration_formatted));
    const parsedAdded = Number(track.added_at);
    const addedAt = Number.isFinite(parsedAdded) && parsedAdded > 0 ? parsedAdded : (Date.now() / 1000);
    return {
      id: String(vId),
      video_id: String(vId),
      title: String(track.title || 'Unknown Title'),
      artist: String(track.artist || 'Unknown Artist'),
      album: String(track.album || ''),
      duration: dur,
      duration_formatted: String(track.duration_formatted || formatDuration(dur)),
      thumbnail: thumb,
      thumbnail_url: thumb,
      added_at: addedAt
    };
  }

  // Native HTTP wrapper via CapacitorHttp so WKWebView never blocks cross-origin YouTube/LRCLIB calls
  // and never strips User-Agent / Origin / Referer headers on iOS.
  async function nativeRequest(url, options = {}) {
    const cap = window.Capacitor;
    const method = (options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    const bodyString = options.data !== undefined
      ? (typeof options.data === 'string' ? options.data : JSON.stringify(options.data))
      : undefined;

    const reqPayload = {
      url,
      method,
      headers,
      connectTimeout: options.timeoutMs || 10000,
      readTimeout: options.timeoutMs || 12000
    };
    if (bodyString !== undefined) {
      reqPayload.data = bodyString;
    }

    const wrapEphemeralResponse = (res) => ({
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => (typeof res.data === 'string' ? JSON.parse(res.data) : res.data),
      text: async () => (typeof res.data === 'string' ? res.data : JSON.stringify(res.data))
    });

    // Prefer cookie-free ephemeral native URLSession inside LucaAudio so poisoned shared cookies never break YouTube
    const lucaPlugin = cap?.Plugins?.LucaAudio;
    if (cap?.isNativePlatform?.()) {
      const ephPayload = {
        url,
        method,
        headers,
        timeoutMs: options.timeoutMs || 10000
      };
      if (bodyString !== undefined) {
        ephPayload.data = bodyString;
      }
      if (lucaPlugin && typeof lucaPlugin.httpRequest === 'function') {
        const res = await lucaPlugin.httpRequest(ephPayload);
        return wrapEphemeralResponse(res);
      }
      if (typeof cap.nativePromise === 'function') {
        try {
          const res = await cap.nativePromise('LucaAudio', 'httpRequest', ephPayload);
          return wrapEphemeralResponse(res);
        } catch (err) {
          if (!/not implemented|unimplemented/i.test(String(err?.message || ''))) {
            throw err;
          }
        }
      }
    }

    const wrapCapResponse = wrapEphemeralResponse;

    if (cap && typeof cap.nativePromise === 'function' && cap.isNativePlatform?.()) {
      const res = await cap.nativePromise('CapacitorHttp', 'request', reqPayload);
      return wrapCapResponse(res);
    }

    const capHttp = cap?.Plugins?.CapacitorHttp;
    if (capHttp && typeof capHttp.request === 'function') {
      const res = await capHttp.request(reqPayload);
      return wrapCapResponse(res);
    }

    const fetchOpts = { method, headers };
    if (bodyString !== undefined) {
      fetchOpts.body = bodyString;
    }
    const resp = await rawFetch(url, fetchOpts);
    return {
      ok: resp.ok,
      status: resp.status,
      json: () => resp.json(),
      text: () => resp.text()
    };
  }

  // =========================================================================
  // On-Device Library Storage (Likes, History, Settings)
  // =========================================================================
  function upgradeTrackThumb(t) {
    if (!t || typeof t !== 'object') return t;
    const vId = t.id || t.video_id || '';
    const hi = upgradeThumbnailUrl(t.thumbnail || t.thumbnail_url || '', vId, 800);
    return { ...t, thumbnail: hi, thumbnail_url: hi };
  }

  function getLikes() {
    const list = safeJsonParse(localStorage.getItem(STORAGE_KEYS.LIKES), []);
    return Array.isArray(list) ? list.map(upgradeTrackThumb) : [];
  }

  function saveLikes(list) {
    localStorage.setItem(STORAGE_KEYS.LIKES, JSON.stringify(list));
  }

  function isLiked(videoId) {
    return getLikes().some(t => (t.id || t.video_id) === videoId);
  }

  function getDeletedLikes() {
    const raw = safeJsonParse(localStorage.getItem(STORAGE_KEYS.DELETED_LIKES), {});
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const ts = Number(v);
        if (Number.isFinite(ts) && ts > 0) out[String(k)] = ts;
      }
    }
    return out;
  }

  function saveDeletedLikes(map) {
    localStorage.setItem(STORAGE_KEYS.DELETED_LIKES, JSON.stringify(map || {}));
  }

  function recordLikeTombstone(videoId) {
    if (!videoId) return;
    const deleted = getDeletedLikes();
    deleted[String(videoId)] = Date.now() / 1000;
    saveDeletedLikes(deleted);
  }

  function clearLikeTombstone(videoId) {
    if (!videoId) return;
    const deleted = getDeletedLikes();
    if (String(videoId) in deleted) {
      delete deleted[String(videoId)];
      saveDeletedLikes(deleted);
    }
  }

  function addLike(track) {
    const norm = normalizeTrack(track);
    if (!norm) return false;
    norm.added_at = Date.now() / 1000;
    const list = getLikes().filter(t => (t.id || t.video_id) !== norm.id);
    list.unshift(norm);
    saveLikes(list);
    clearLikeTombstone(norm.id);
    scheduleBackgroundSync(1500);
    return true;
  }

  function removeLike(videoId) {
    const list = getLikes().filter(t => (t.id || t.video_id) !== videoId);
    saveLikes(list);
    recordLikeTombstone(videoId);
    scheduleBackgroundSync(1500);
    return true;
  }

  function getHistory() {
    const list = safeJsonParse(localStorage.getItem(STORAGE_KEYS.HISTORY), []);
    return Array.isArray(list) ? list.map(upgradeTrackThumb) : [];
  }

  function addHistory(track) {
    const norm = normalizeTrack(track);
    if (!norm) return;
    norm.played_at = Date.now() / 1000;
    const list = getHistory().filter(t => (t.id || t.video_id) !== norm.id);
    list.unshift(norm);
    if (list.length > 100) list.length = 100;
    localStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(list));
  }

  function getSetting(key) {
    const all = safeJsonParse(localStorage.getItem(STORAGE_KEYS.SETTINGS), {});
    return key in all ? all[key] : null;
  }

  function setSetting(key, value) {
    const all = safeJsonParse(localStorage.getItem(STORAGE_KEYS.SETTINGS), {});
    all[key] = value;
    localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(all));
  }

  // =========================================================================
  // YouTube Music & InnerTube Track Search / Suggestions / Radio
  // =========================================================================
  const WEB_REMIX_CTX = {
    client: {
      clientName: 'WEB_REMIX',
      clientVersion: '1.20250212.01.00',
      hl: 'en',
      gl: 'US'
    }
  };

  async function getSuggestions(query) {
    if (!query || !query.trim()) return [];
    const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(query.trim())}`;
    try {
      const resp = await nativeRequest(url, { timeoutMs: 4000 });
      if (!resp.ok) return [];
      const data = await resp.json();
      if (Array.isArray(data) && Array.isArray(data[1])) {
        return data[1].slice(0, 8);
      }
    } catch (_) {}
    return [];
  }

  function parseYtmShelfItem(item) {
    const renderer = item?.musicResponsiveListItemRenderer;
    if (!renderer) return null;

    const flex = renderer.flexColumns || [];
    const col0Runs = flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
    const col1Runs = flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];

    let videoId = col0Runs[0]?.navigationEndpoint?.watchEndpoint?.videoId
      || renderer.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
      || renderer.playlistItemData?.videoId
      || '';
    if (!videoId) return null;

    const title = col0Runs.map(r => r.text || '').join('').trim() || 'Unknown Title';

    const artists = [];
    let album = '';
    let durationFormatted = '';

    for (const run of col1Runs) {
      const txt = (run.text || '').trim();
      if (!txt || txt === '•' || txt === ',') continue;
      const pageType = run.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
      if (pageType === 'MUSIC_PAGE_TYPE_ARTIST') {
        artists.push(txt);
      } else if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') {
        album = txt;
      } else if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt)) {
        durationFormatted = txt;
      } else if (artists.length === 0 && !/^(song|video|single|ep|album)$/i.test(txt) && !/\bplays?\b/i.test(txt)) {
        artists.push(txt);
      }
    }

    const duration = parseDurationStr(durationFormatted);
    const thumbs = renderer.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];

    return {
      id: videoId,
      video_id: videoId,
      title,
      artist: artists.join(', ') || 'Unknown Artist',
      album,
      duration,
      duration_formatted: durationFormatted || formatDuration(duration),
      thumbnail: cleanThumbnail(thumbs, videoId)
    };
  }

  async function searchTracks(query, filterParam = 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D') {
    if (!query || !query.trim()) return [];
    const results = [];

    try {
      const resp = await nativeRequest('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Origin': 'https://music.youtube.com',
          'Referer': 'https://music.youtube.com/'
        },
        data: {
          context: WEB_REMIX_CTX,
          query: query.trim(),
          params: filterParam
        },
        timeoutMs: 9000
      });

      if (resp.ok) {
        const data = await resp.json();
        const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs || [];
        const sections = tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
        for (const sec of sections) {
          const items = sec?.musicShelfRenderer?.contents || [];
          for (const item of items) {
            const parsed = parseYtmShelfItem(item);
            if (parsed && !results.some(r => r.id === parsed.id)) {
              results.push(parsed);
            }
          }
        }
      }
    } catch (e) {
      console.warn('YTM search error:', e);
    }

    // Fallback: standard YouTube WEB search if Music search returns fewer than 3 tracks
    if (results.length < 3) {
      try {
        const ytResp = await nativeRequest('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          data: {
            context: { client: { clientName: 'WEB', clientVersion: '2.20250212.01.00', hl: 'en', gl: 'US' } },
            query: query.trim()
          },
          timeoutMs: 9000
        });
        if (ytResp.ok) {
          const ytData = await ytResp.json();
          const secList = ytData?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
          for (const sec of secList) {
            const items = sec?.itemSectionRenderer?.contents || [];
            for (const entry of items) {
              const vr = entry?.videoRenderer;
              if (!vr || !vr.videoId) continue;
              if (results.some(r => r.id === vr.videoId)) continue;
              const vTitle = vr.title?.runs?.map(r => r.text).join('') || 'Unknown Title';
              const vArtist = vr.ownerText?.runs?.map(r => r.text).join('') || 'Unknown Artist';
              const lenText = vr.lengthText?.simpleText || '0:00';
              const dur = parseDurationStr(lenText);
              const thumbs = vr.thumbnail?.thumbnails || [];
              results.push({
                id: vr.videoId,
                video_id: vr.videoId,
                title: vTitle,
                artist: vArtist,
                album: '',
                duration: dur,
                duration_formatted: lenText || formatDuration(dur),
                thumbnail: cleanThumbnail(thumbs, vr.videoId)
              });
              if (results.length >= 20) break;
            }
          }
        }
      } catch (_) {}
    }

    return results.slice(0, 20);
  }

  async function getRelatedTracks(videoId, title = '', artist = '') {
    const results = [];
    if (videoId) {
      try {
        const resp = await nativeRequest('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            'Origin': 'https://music.youtube.com'
          },
          data: {
            context: WEB_REMIX_CTX,
            videoId,
            playlistId: `RDAMVM${videoId}`,
            isAudioOnly: true
          },
          timeoutMs: 9000
        });
        if (resp.ok) {
          const data = await resp.json();
          const qContents = data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents || [];
          for (const item of qContents) {
            const pv = item?.playlistPanelVideoRenderer;
            if (!pv || !pv.videoId || pv.videoId === videoId) continue;
            if (results.some(r => r.id === pv.videoId)) continue;
            const tTitle = pv.title?.runs?.map(r => r.text).join('') || 'Unknown Title';
            const byRuns = pv.longBylineText?.runs || pv.shortBylineText?.runs || [];
            const artistParts = [];
            let album = '';
            for (const run of byRuns) {
              const txt = (run.text || '').trim();
              if (!txt || txt === '•') continue;
              const pageType = run.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
              if (pageType === 'MUSIC_PAGE_TYPE_ARTIST') artistParts.push(txt);
              else if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') album = txt;
              else if (artistParts.length === 0 && !/^\d{4}$/.test(txt)) artistParts.push(txt);
            }
            const lenText = pv.lengthText?.runs?.[0]?.text || '0:00';
            const dur = parseDurationStr(lenText);
            results.push({
              id: pv.videoId,
              video_id: pv.videoId,
              title: tTitle,
              artist: artistParts.join(', ') || 'Unknown Artist',
              album,
              duration: dur,
              duration_formatted: lenText || formatDuration(dur),
              thumbnail: cleanThumbnail(pv.thumbnail?.thumbnails, pv.videoId)
            });
            if (results.length >= 18) break;
          }
        }
      } catch (e) {
        console.warn('YTM next radio error:', e);
      }
    }

    if (results.length < 3 && (artist || title)) {
      const q = artist ? `${artist} top songs` : `${title} mix`;
      const fallback = await searchTracks(q);
      for (const tr of fallback) {
        if (tr.id !== videoId && !results.some(r => r.id === tr.id)) {
          results.push(tr);
        }
      }
    }

    return results;
  }

  // =========================================================================
  // Direct YouTube CDN Audio (.m4a) & Music Video (.mp4) Extraction
  // Uses yt-dlp VISIONOS fast-path on clean IPs and automatic Signed-In
  // WKWebView resolver on 5G / flagged carrier IPs.
  // =========================================================================
  let cachedVisitorData = '';
  let visitorDataExpiresAt = 0;
  let lastHiddenAt = 0;
  let directVisionBlockedUntil = 0;
  let cachedYtSignedIn = false;
  let ytAuthCheckedAt = 0;

  function callLucaAudio(method, payload = {}) {
    const cap = window.Capacitor;
    if (!cap?.isNativePlatform?.()) return null;
    const plugin = cap?.Plugins?.LucaAudio;
    if (plugin && typeof plugin[method] === 'function') {
      return Promise.resolve(plugin[method](payload));
    }
    if (typeof cap.nativePromise === 'function') {
      return Promise.resolve(cap.nativePromise('LucaAudio', method, payload));
    }
    return null;
  }

  function isDirectVisionBlocked() {
    return directVisionBlockedUntil > Date.now();
  }

  async function getYouTubeAuthStatus(force = false) {
    const now = Date.now();
    if (!force && ytAuthCheckedAt > 0 && (now - ytAuthCheckedAt) < 15000) {
      return { signedIn: cachedYtSignedIn };
    }
    const p = callLucaAudio('getYouTubeAuthStatus', {});
    if (!p) {
      cachedYtSignedIn = false;
      ytAuthCheckedAt = now;
      return { signedIn: false };
    }
    try {
      const res = await p;
      cachedYtSignedIn = Boolean(res?.signedIn);
      ytAuthCheckedAt = Date.now();
      return { signedIn: cachedYtSignedIn };
    } catch (_) {
      return { signedIn: cachedYtSignedIn };
    }
  }

  async function signInYouTube() {
    const p = callLucaAudio('signInYouTube', {});
    if (!p) {
      return { signedIn: false, cancelled: true, unsupported: true };
    }
    const res = await p;
    cachedYtSignedIn = Boolean(res?.signedIn);
    ytAuthCheckedAt = Date.now();
    if (cachedYtSignedIn) {
      STREAM_CACHE.clear();
      VIDEO_CACHE.clear();
    }
    return { signedIn: cachedYtSignedIn, cancelled: Boolean(res?.cancelled) };
  }

  async function signOutYouTube() {
    const p = callLucaAudio('signOutYouTube', {});
    if (p) {
      await p.catch(() => {});
    }
    cachedYtSignedIn = false;
    ytAuthCheckedAt = Date.now();
    directVisionBlockedUntil = 0;
    STREAM_CACHE.clear();
    VIDEO_CACHE.clear();
    return { signedIn: false };
  }

  window.LucaMobileAuth = {
    getStatus: getYouTubeAuthStatus,
    signIn: signInYouTube,
    signOut: signOutYouTube,
    isDirectVisionBlocked,
    isSignedIn: () => cachedYtSignedIn
  };

  function invalidateEphemeralCaches() {
    STREAM_CACHE.clear();
    VIDEO_CACHE.clear();
    cachedVisitorData = '';
    visitorDataExpiresAt = 0;
    directVisionBlockedUntil = 0;
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', invalidateEphemeralCaches);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        lastHiddenAt = Date.now();
      } else if (lastHiddenAt && (Date.now() - lastHiddenAt) > 180000) {
        invalidateEphemeralCaches();
      }
    });
  }

  function extractSwVisitorData(rawText) {
    try {
      const cleaned = String(rawText || '').replace(/^\)\]\}'\s*/, '');
      const parsed = JSON.parse(cleaned);
      const stack = [parsed];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (typeof cur === 'string') {
          if (cur.startsWith('Cg') && cur.length > 20) return cur;
        } else if (Array.isArray(cur)) {
          for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
        }
      }
    } catch (_) {}
    const m = String(rawText || '').match(/"(Cg[A-Za-z0-9_%-]{20,})"/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  async function getVisitorData(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedVisitorData && visitorDataExpiresAt > now) {
      return cachedVisitorData;
    }

    const visionUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

    // 1. Primary: sw.js_data visitorData (carries real IP region/cookie-free token, matches yt-dlp 2026)
    try {
      const resp = await nativeRequest('https://www.youtube.com/sw.js_data', {
        method: 'GET',
        headers: {
          'User-Agent': visionUa,
          'Origin': 'https://www.youtube.com'
        },
        timeoutMs: 6000
      });
      if (resp.ok) {
        const text = await resp.text();
        const vd = extractSwVisitorData(text);
        if (vd) {
          cachedVisitorData = vd;
          visitorDataExpiresAt = now + VISITOR_TTL_MS;
          return cachedVisitorData;
        }
      }
    } catch (e) {
      console.warn('sw.js_data visitorData failed:', e);
    }

    // 2. Fallback: VISIONOS visitor_id endpoint (UTC, no US gl mismatch)
    try {
      const resp = await nativeRequest('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'https://www.youtube.com',
          'User-Agent': visionUa,
          'X-YouTube-Client-Name': '101',
          'X-YouTube-Client-Version': '1.02'
        },
        data: {
          context: {
            client: {
              clientName: 'VISIONOS',
              clientVersion: '1.02',
              deviceMake: 'Apple',
              deviceModel: 'RealityDevice17,1',
              userAgent: visionUa,
              osName: 'visionOS',
              osVersion: '26.5.23O471',
              hl: 'en',
              timeZone: 'UTC',
              utcOffsetMinutes: 0
            }
          }
        },
        timeoutMs: 6000
      });
      if (resp.ok) {
        const data = await resp.json();
        const vd = data?.responseContext?.visitorData || '';
        if (vd) {
          cachedVisitorData = vd;
          visitorDataExpiresAt = now + VISITOR_TTL_MS;
          return cachedVisitorData;
        }
      }
    } catch (e) {
      console.warn('VISIONOS visitor_id endpoint failed:', e);
    }

    // 3. Fallback: YouTube InnerTube WEB visitor_id endpoint
    try {
      const resp = await nativeRequest('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'https://www.youtube.com',
          'User-Agent': visionUa
        },
        data: {
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: '2.20260708.00.00',
              hl: 'en',
              timeZone: 'UTC',
              utcOffsetMinutes: 0
            }
          }
        },
        timeoutMs: 6000
      });
      if (resp.ok) {
        const data = await resp.json();
        const vd = data?.responseContext?.visitorData || '';
        if (vd) {
          cachedVisitorData = vd;
          visitorDataExpiresAt = now + VISITOR_TTL_MS;
          return cachedVisitorData;
        }
      }
    } catch (e) {
      console.warn('visitor_id endpoint failed:', e);
    }

    // 4. Fallback: extract visitorData from YTMusic WEB_REMIX browse responseContext
    try {
      const resp = await nativeRequest('https://music.youtube.com/youtubei/v1/browse?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Origin': 'https://music.youtube.com'
        },
        data: {
          context: WEB_REMIX_CTX,
          browseId: 'FEmusic_home'
        },
        timeoutMs: 6000
      });
      if (resp.ok) {
        const data = await resp.json();
        const vd = data?.responseContext?.visitorData || '';
        if (vd) {
          cachedVisitorData = vd;
          visitorDataExpiresAt = now + VISITOR_TTL_MS;
          return cachedVisitorData;
        }
      }
    } catch (e) {
      console.warn('browse visitorData fallback failed:', e);
    }

    return cachedVisitorData;
  }

  function buildPlayerClients(visitorData) {
    const visionUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
    return [
      {
        name: 'VISIONOS',
        headers: {
          'Origin': 'https://www.youtube.com',
          'User-Agent': visionUa,
          'X-YouTube-Client-Name': '101',
          'X-YouTube-Client-Version': '1.02',
          ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {})
        },
        client: {
          clientName: 'VISIONOS',
          clientVersion: '1.02',
          deviceMake: 'Apple',
          deviceModel: 'RealityDevice17,1',
          userAgent: visionUa,
          osName: 'visionOS',
          osVersion: '26.5.23O471',
          hl: 'en',
          timeZone: 'UTC',
          utcOffsetMinutes: 0
        }
      }
    ];
  }

  async function probeStreamUrlReachable(url, userAgent = '') {
    if (!url || !url.includes('googlevideo.com')) return true;
    try {
      const sep = url.includes('?') ? '&' : '?';
      const probeUrl = url.includes('range=') ? url : `${url}${sep}range=0-1023`;
      const resp = await nativeRequest(probeUrl, {
        method: 'GET',
        headers: userAgent ? { 'User-Agent': userAgent } : {},
        timeoutMs: 5000
      });
      return resp.ok;
    } catch (_) {
      return false;
    }
  }

  async function fetchPlayerPayload(videoId, { retryFreshVisitor = true, forceFreshVisitor = false } = {}) {
    const vd = await getVisitorData(forceFreshVisitor);
    const profiles = buildPlayerClients(vd);
    let sawAuthError = false;
    const reasons = [];
    for (const profile of profiles) {
      try {
        const resp = await nativeRequest('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...profile.headers
          },
          data: {
            context: { client: profile.client },
            videoId,
            playbackContext: {
              contentPlaybackContext: {
                html5Preference: 'HTML5_PREF_WANTS'
              }
            },
            contentCheckOk: true,
            racyCheckOk: true
          },
          timeoutMs: 9000
        });
        if (!resp.ok) {
          reasons.push(`${profile.name}:HTTP${resp.status}`);
          continue;
        }
        const data = await resp.json();
        const sd = data?.streamingData;
        const playStatus = data?.playabilityStatus?.status;
        if (playStatus === 'LOGIN_REQUIRED') sawAuthError = true;
        if (playStatus === 'OK' && sd && (sd.adaptiveFormats?.length || sd.formats?.length || sd.hlsManifestUrl)) {
          const picked = pickBestAudioFormat(data);
          if (!picked) {
            reasons.push(`${profile.name}:no-fmt`);
            continue;
          }
          return { data, userAgent: profile.headers['User-Agent'] || '' };
        } else {
          reasons.push(`${profile.name}:${playStatus || 'NO_SD'}`);
        }
      } catch (err) {
        reasons.push(`${profile.name}:${err?.message || 'err'}`);
      }
    }
    if (retryFreshVisitor && !forceFreshVisitor && (sawAuthError || vd)) {
      return fetchPlayerPayload(videoId, { retryFreshVisitor: false, forceFreshVisitor: true });
    }
    return { data: null, reason: reasons.join(', '), loginRequired: sawAuthError };
  }

  async function resolveViaSignedInWebView(videoId, wantVideo = false, fallbackTitle = '', fallbackArtist = '') {
    const p = callLucaAudio('resolveYouTubeStream', {
      videoId: String(videoId || ''),
      wantVideo: Boolean(wantVideo)
    });
    if (!p) {
      throw new Error('YT_LOGIN_REQUIRED');
    }
    const res = await p;
    if (!res || !res.stream_url) {
      throw new Error('Signed-in stream unavailable');
    }
    const now = Date.now();
    const dur = Math.max(0, Math.round((Number(res.duration) || 0) * 100) / 100);
    return {
      id: videoId,
      stream_url: res.stream_url,
      hls_url: res.hls_url || '',
      user_agent: res.user_agent || '',
      use_cookies: Boolean(res.use_cookies),
      contentLength: Number(res.contentLength) || 0,
      title: res.title || fallbackTitle || 'Unknown Title',
      artist: res.artist || fallbackArtist || 'Unknown Artist',
      duration: dur,
      duration_formatted: formatDuration(Math.round(dur)),
      thumbnail: cleanThumbnail(null, videoId),
      expires_at: now + CACHE_TTL_MS
    };
  }

  function pickBestAudioFormat(playerData) {
    const sd = playerData?.streamingData;
    if (!sd) return null;
    const adaptive = (sd.adaptiveFormats || []).filter(f => f.url && (!f.mimeType || f.mimeType.startsWith('audio/')));
    // Prioritize native iOS audio/mp4 (AAC mp4a) first
    const mp4Audio = adaptive
      .filter(f => (f.mimeType || '').includes('audio/mp4'))
      .sort((a, b) => (b.averageBitrate || b.bitrate || 0) - (a.averageBitrate || a.bitrate || 0));
    if (mp4Audio.length > 0) return mp4Audio[0];

    if (sd.hlsManifestUrl) return { url: sd.hlsManifestUrl, approxDurationMs: 0 };

    const muxedMp4 = (sd.formats || []).filter(f => f.url && (f.mimeType || '').includes('video/mp4'));
    if (muxedMp4.length > 0) return muxedMp4[0];

    return null;
  }

  function pickBestVideoUrl(playerData) {
    const sd = playerData?.streamingData;
    if (!sd) return null;
    const allVidMp4 = (sd.adaptiveFormats || []).filter(f =>
      f.url && (f.mimeType || '').includes('video/mp4') && (f.height || 0) <= 720
    );

    // Strictly prefer H.264 (avc1) first — hardware-decoded on 100% of iPhones (av01 fails on pre-A17 iPhones!)
    const h264Adaptive = allVidMp4
      .filter(f => (f.mimeType || '').toLowerCase().includes('avc1'))
      .sort((a, b) => (b.height || 0) - (a.height || 0));
    if (h264Adaptive.length > 0) return h264Adaptive[0].url;

    const muxedH264 = (sd.formats || [])
      .filter(f => f.url && (f.mimeType || '').includes('video/mp4') && (f.mimeType || '').toLowerCase().includes('avc1'))
      .sort((a, b) => (b.height || 0) - (a.height || 0));
    if (muxedH264.length > 0) return muxedH264[0].url;

    // Native Apple HLS manifest works on every iPhone even when adaptive MP4 is AV1-only
    if (sd.hlsManifestUrl) return sd.hlsManifestUrl;

    const muxed = (sd.formats || []).filter(f => f.url && (f.mimeType || '').includes('video/mp4'));
    muxed.sort((a, b) => (b.height || 0) - (a.height || 0));
    if (muxed.length > 0) return muxed[0].url;

    allVidMp4.sort((a, b) => (b.height || 0) - (a.height || 0));
    return allVidMp4.length > 0 ? allVidMp4[0].url : null;
  }

  async function resolveStream(videoId, title = '', artist = '', forceFresh = false) {
    const now = Date.now();
    if (forceFresh && videoId) {
      STREAM_CACHE.delete(videoId);
    }
    if (!forceFresh && videoId && STREAM_CACHE.has(videoId)) {
      const cached = STREAM_CACHE.get(videoId);
      if (cached.expires_at > now + 180000) return cached;
    }

    // Fast path when current IP is known bot-blocked and user is signed in to YouTube
    if (isDirectVisionBlocked() && videoId && window.Capacitor?.isNativePlatform?.()) {
      const auth = await getYouTubeAuthStatus();
      if (auth?.signedIn) {
        try {
          const signedRes = await resolveViaSignedInWebView(videoId, false, title, artist);
          STREAM_CACHE.set(videoId, signedRes);
          return signedRes;
        } catch (signedErr) {
          const msg = String(signedErr?.message || '');
          if (msg.includes('YT_LOGIN_REQUIRED')) {
            throw new Error('YT_LOGIN_REQUIRED');
          }
          // Fall through once to VISIONOS in case user just returned to clean Wi-Fi
          directVisionBlockedUntil = 0;
        }
      }
    }

    let targetId = videoId;
    let payloadWrap = null;
    if (targetId && targetId.length >= 8 && !targetId.startsWith('http')) {
      payloadWrap = await fetchPlayerPayload(targetId, {
        retryFreshVisitor: !forceFresh,
        forceFreshVisitor: forceFresh
      });
    }

    if (payloadWrap?.loginRequired) {
      directVisionBlockedUntil = Date.now() + 8 * 60 * 1000;
      const auth = await getYouTubeAuthStatus(true);
      if (auth?.signedIn && targetId) {
        try {
          const signedRes = await resolveViaSignedInWebView(targetId, false, title, artist);
          STREAM_CACHE.set(targetId, signedRes);
          if (videoId) STREAM_CACHE.set(videoId, signedRes);
          return signedRes;
        } catch (signedErr) {
          const msg = String(signedErr?.message || '');
          if (msg.includes('YT_LOGIN_REQUIRED')) {
            throw new Error('YT_LOGIN_REQUIRED');
          }
          throw signedErr;
        }
      }
      throw new Error('YT_LOGIN_REQUIRED');
    }

    let lastReason = payloadWrap?.reason || '';
    if (!payloadWrap?.data && (title || artist)) {
      const cleanT = title.replace(/\(.*?\)|\[.*?\]/g, '').trim();
      const hits = await searchTracks(`${cleanT || title} ${artist}`.trim());
      for (const hit of hits.slice(0, 3)) {
        if (!hit?.id || (forceFresh && hit.id === videoId && hits.length > 1)) continue;
        const alt = await fetchPlayerPayload(hit.id, {
          retryFreshVisitor: false,
          forceFreshVisitor: forceFresh
        });
        if (alt?.loginRequired) {
          directVisionBlockedUntil = Date.now() + 8 * 60 * 1000;
          const auth = await getYouTubeAuthStatus(true);
          if (auth?.signedIn && videoId) {
            const signedRes = await resolveViaSignedInWebView(videoId, false, title, artist);
            STREAM_CACHE.set(videoId, signedRes);
            return signedRes;
          }
          throw new Error('YT_LOGIN_REQUIRED');
        }
        if (alt?.data) {
          targetId = hit.id;
          payloadWrap = alt;
          break;
        }
        if (alt?.reason) lastReason = alt.reason;
      }
    }

    const payload = payloadWrap?.data || null;
    const resolvedUserAgent = payloadWrap?.userAgent || '';
    if (!payload) {
      throw new Error(`Could not resolve stream (${lastReason || 'unknown'})`);
    }

    const bestFmt = pickBestAudioFormat(payload);
    const streamUrl = bestFmt?.url || null;
    const hlsUrl = payload?.streamingData?.hlsManifestUrl || '';
    if (!streamUrl && !hlsUrl) {
      throw new Error('No playable iOS audio format found');
    }

    const vd = payload.videoDetails || {};
    const formatDur = Number(bestFmt?.approxDurationMs) > 0 ? Number(bestFmt.approxDurationMs) / 1000 : 0;
    const detailDur = parseInt(vd.lengthSeconds, 10) || 0;
    const dur = formatDur > 0 ? Math.round(formatDur * 100) / 100 : detailDur;
    const res = {
      id: targetId,
      stream_url: streamUrl || hlsUrl,
      hls_url: hlsUrl,
      user_agent: resolvedUserAgent,
      use_cookies: false,
      contentLength: Number(bestFmt?.contentLength) || 0,
      title: vd.title || title || 'Unknown Title',
      artist: vd.author || artist || 'Unknown Artist',
      duration: dur,
      duration_formatted: formatDuration(Math.round(dur)),
      thumbnail: cleanThumbnail(vd.thumbnail?.thumbnails, targetId),
      expires_at: now + CACHE_TTL_MS
    };

    STREAM_CACHE.set(targetId, res);
    if (videoId) STREAM_CACHE.set(videoId, res);
    return res;
  }

  async function searchYouTubeWebVideos(query) {
    const results = [];
    try {
      const ytResp = await nativeRequest('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: {
          context: { client: { clientName: 'WEB', clientVersion: '2.20250212.01.00', hl: 'en', gl: 'US' } },
          query: query.trim()
        },
        timeoutMs: 8000
      });
      if (ytResp.ok) {
        const ytData = await ytResp.json();
        const secList = ytData?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
        for (const sec of secList) {
          const items = sec?.itemSectionRenderer?.contents || [];
          for (const entry of items) {
            const vr = entry?.videoRenderer;
            if (!vr || !vr.videoId) continue;
            results.push({
              id: vr.videoId,
              title: vr.title?.runs?.map(r => r.text).join('') || '',
              artist: vr.ownerText?.runs?.map(r => r.text).join('') || ''
            });
            if (results.length >= 6) break;
          }
          if (results.length >= 6) break;
        }
      }
    } catch (_) {}
    return results;
  }

  async function resolveMusicVideo(videoId, title = '', artist = '') {
    const cacheKey = `${videoId}__${title}__${artist}`.trim();
    const now = Date.now();
    if (VIDEO_CACHE.has(cacheKey)) {
      const c = VIDEO_CACHE.get(cacheKey);
      if (c.expires_at > now + 120000) return c;
    }

    const cleanT = (title || '').replace(/\(.*?\)|\[.*?\]/g, '').trim() || (title || '').trim();
    const primaryArtist = (artist || '').split(',')[0].split('&')[0].trim();
    const titleWords = (cleanT.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length >= 2);
    const badMarkers = ['lyric', 'lyrics', 'official audio', 'audio only', 'karaoke', 'instrumental', 'reaction', 'tutorial', 'slowed', 'nightcore', '8d audio'];

    const isValidCandidate = (candTitle = '', candUploader = '') => {
      const ct = candTitle.toLowerCase();
      const up = candUploader.toLowerCase();
      if (up.endsWith('- topic') || up.includes(' - topic')) return false;
      for (const bm of badMarkers) {
        if (ct.includes(bm) && !cleanT.toLowerCase().includes(bm)) return false;
      }
      if (titleWords.length > 0) {
        const matched = titleWords.filter(w => ct.includes(w)).length;
        if (matched < Math.max(1, Math.ceil(titleWords.length / 2))) return false;
      }
      return true;
    };

    let mvId = null;
    if (cleanT || primaryArtist) {
      // 1. YTM Videos search (matches PC music_engine.py)
      const videoCandidates = await searchTracks(`${cleanT} ${primaryArtist}`.trim(), 'EgWKAQIQAWoKEAMQBBAJEAoQBQ==');
      for (const cand of videoCandidates) {
        if (cand.id && isValidCandidate(cand.title, cand.artist)) {
          mvId = cand.id;
          break;
        }
      }

      // 2. Fallback: standard YouTube WEB search for "official music video" (matches PC fallback!)
      if (!mvId) {
        const ytCandidates = await searchYouTubeWebVideos(`${cleanT} ${primaryArtist} official music video`.trim());
        for (const cand of ytCandidates) {
          if (cand.id && isValidCandidate(cand.title, cand.artist)) {
            mvId = cand.id;
            break;
          }
        }
      }
    }

    if (!mvId) {
      const miss = { found: false, expires_at: now + 1800000 };
      VIDEO_CACHE.set(cacheKey, miss);
      return miss;
    }

    if (isDirectVisionBlocked() && window.Capacitor?.isNativePlatform?.()) {
      const auth = await getYouTubeAuthStatus();
      if (!auth?.signedIn) {
        return { found: false, expires_at: now + 60000 };
      }
      try {
        const mvSigned = await resolveViaSignedInWebView(mvId, true, title, artist);
        const mvRes = {
          found: true,
          mv_id: mvId,
          stream_url: mvSigned.stream_url,
          hls_url: mvSigned.hls_url,
          expires_at: now + CACHE_TTL_MS
        };
        VIDEO_CACHE.set(cacheKey, mvRes);
        return mvRes;
      } catch (_) {
        return { found: false, expires_at: now + 120000 };
      }
    }

    const payloadWrap = await fetchPlayerPayload(mvId);
    if (payloadWrap?.loginRequired) {
      directVisionBlockedUntil = Date.now() + 8 * 60 * 1000;
      const auth = await getYouTubeAuthStatus();
      if (auth?.signedIn && window.Capacitor?.isNativePlatform?.()) {
        try {
          const mvSigned = await resolveViaSignedInWebView(mvId, true, title, artist);
          const mvRes = {
            found: true,
            mv_id: mvId,
            stream_url: mvSigned.stream_url,
            hls_url: mvSigned.hls_url,
            expires_at: now + CACHE_TTL_MS
          };
          VIDEO_CACHE.set(cacheKey, mvRes);
          return mvRes;
        } catch (_) {}
      }
      return { found: false, expires_at: now + 120000 };
    }
    const payload = payloadWrap?.data || null;
    const vd = payload?.videoDetails || {};
    const upLow = (vd.author || '').toLowerCase();
    const descLow = (vd.shortDescription || '').toLowerCase();
    if (!payload || upLow.endsWith('- topic') || descLow.includes('auto-generated by youtube')) {
      const miss = { found: false, expires_at: now + 1800000 };
      VIDEO_CACHE.set(cacheKey, miss);
      return miss;
    }

    const vUrl = pickBestVideoUrl(payload);
    const hlsUrl = payload?.streamingData?.hlsManifestUrl || '';
    if (!vUrl && !hlsUrl) {
      const miss = { found: false, expires_at: now + 600000 };
      VIDEO_CACHE.set(cacheKey, miss);
      return miss;
    }

    const result = {
      found: true,
      mv_id: mvId,
      stream_url: vUrl || hlsUrl,
      hls_url: hlsUrl,
      expires_at: now + CACHE_TTL_MS
    };
    VIDEO_CACHE.set(cacheKey, result);
    return result;
  }

  // =========================================================================
  // LRCLIB Synced & Instrumental-Break-Aware Lyrics Parser
  // =========================================================================
  function cleanSongTitleForLyrics(title = '') {
    let c = title
      .replace(/\((?:feat|ft|with)\..*?\)/gi, '')
      .replace(/\[(?:feat|ft|with)\..*?\]/gi, '')
      .replace(/\((?:official|lyric|lyrics|audio|video|visualizer|hd|hq|4k).*?\)/gi, '')
      .replace(/\[(?:official|lyric|lyrics|audio|video|visualizer|hd|hq|4k).*?\]/gi, '')
      .replace(/\b(?:feat|ft)\.\s+.*$/gi, '')
      .trim();
    return c || title.trim();
  }

  function parseLrc(lrcText) {
    const lines = String(lrcText || '').trim().split(/\r?\n/);
    const rawEntries = [];
    const lineTagRe = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
    const wordTagRe = /<(\d+):(\d+(?:\.\d+)?)>([^<]*)/g;
    const instrumentalRe = /^[\s♪♫♬♩•·.\-~—_]*(?:\(?instrumental\)?|\[instrumental\])?[\s♪♫♬♩•·.\-~—_]*$/i;

    for (const rawLine of lines) {
      const lineStr = rawLine.trim();
      const tags = [...lineStr.matchAll(lineTagRe)];
      if (!tags.length) continue;

      const contentAfter = lineStr.replace(lineTagRe, '').trim();
      const wordMatches = [...contentAfter.matchAll(wordTagRe)];
      let inlineWords = null;
      let plainText = '';

      if (wordMatches.length > 0) {
        inlineWords = [];
        for (const wm of wordMatches) {
          const wMin = parseInt(wm[1], 10);
          const wSec = parseFloat(wm[2]);
          const wTxt = wm[3].trim();
          if (wTxt) {
            inlineWords.push({
              time: Math.round((wMin * 60 + wSec) * 100) / 100,
              text: wTxt
            });
          }
        }
        plainText = inlineWords.map(w => w.text).join(' ').trim();
      } else {
        plainText = contentAfter.replace(/<[^>]+>/g, '').trim();
      }

      const isBreak = !plainText || instrumentalRe.test(plainText);
      for (const tm of tags) {
        const mins = parseInt(tm[1], 10);
        const secs = parseFloat(tm[2]);
        const t = Math.round((mins * 60 + secs) * 100) / 100;
        rawEntries.push({
          time: t,
          text: isBreak ? '' : plainText,
          is_break: isBreak,
          words: isBreak ? null : inlineWords
        });
      }
    }

    rawEntries.sort((a, b) => a.time - b.time);

    const parsed = [];
    for (const entry of rawEntries) {
      if (entry.is_break) {
        if (parsed.length > 0 && parsed[parsed.length - 1].end_time === null && entry.time > parsed[parsed.length - 1].time) {
          parsed[parsed.length - 1].end_time = entry.time;
        }
      } else {
        if (parsed.length > 0 && parsed[parsed.length - 1].end_time === null && entry.time > parsed[parsed.length - 1].time) {
          parsed[parsed.length - 1].next_line_time = entry.time;
        }
        const item = {
          time: entry.time,
          text: entry.text,
          end_time: null
        };
        if (entry.words) item.words = entry.words;
        parsed.push(item);
      }
    }
    return parsed;
  }

  async function fetchLyrics(title, artist = '', duration = 0) {
    const cleanedTitle = cleanSongTitleForLyrics(title);
    const primaryArtist = artist ? artist.split(',')[0].split('&')[0].trim() : '';

    try {
      if (primaryArtist && duration > 0) {
        const qs = new URLSearchParams({
          track_name: cleanedTitle,
          artist_name: primaryArtist,
          duration: String(duration)
        });
        const resp = await nativeRequest(`https://lrclib.net/api/get?${qs.toString()}`, {
          headers: { 'User-Agent': 'LucaMusic/1.0' },
          timeoutMs: 5000
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data.syncedLyrics || data.instrumental) {
            return {
              found: true,
              synced: data.syncedLyrics ? parseLrc(data.syncedLyrics) : null,
              plain: data.plainLyrics || null,
              instrumental: Boolean(data.instrumental)
            };
          }
        }
      }

      const queries = [`${cleanedTitle} ${primaryArtist}`.trim()];
      if (cleanedTitle.toLowerCase() !== (title || '').toLowerCase()) {
        queries.push(`${title} ${primaryArtist}`.trim());
      }

      for (const q of queries) {
        if (!q) continue;
        const resp = await nativeRequest(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
          headers: { 'User-Agent': 'LucaMusic/1.0' },
          timeoutMs: 5000
        });
        if (!resp.ok) continue;
        const list = await resp.json();
        if (!Array.isArray(list) || list.length === 0) continue;

        const score = (cand) => {
          const hasSynced = cand.syncedLyrics ? 1 : 0;
          const candDur = Number(cand.duration || 0);
          const diff = (duration > 0 && candDur > 0) ? Math.abs(candDur - duration) : 999;
          const tol = diff <= 6 ? 1 : (diff <= 20 ? 0 : -1);
          return [hasSynced, tol, -diff];
        };

        let best = list[0];
        let bestS = score(best);
        for (let i = 1; i < list.length; i++) {
          const s = score(list[i]);
          if (s[0] > bestS[0] || (s[0] === bestS[0] && (s[1] > bestS[1] || (s[1] === bestS[1] && s[2] > bestS[2])))) {
            best = list[i];
            bestS = s;
          }
        }

        if (best.syncedLyrics || best.plainLyrics || best.instrumental) {
          return {
            found: true,
            synced: best.syncedLyrics ? parseLrc(best.syncedLyrics) : null,
            plain: best.plainLyrics || null,
            instrumental: Boolean(best.instrumental)
          };
        }
      }
    } catch (e) {
      console.warn('LRCLIB error:', e);
    }

    return { found: false, synced: null, plain: null, instrumental: false };
  }

  // =========================================================================
  // Two-Way Private GitHub Gist Cloud Sync (Matches Desktop app/sync_engine.py)
  // =========================================================================
  let activeSyncPromise = null;
  let syncDebounceTimer = null;

  function getSyncToken() {
    return (localStorage.getItem(STORAGE_KEYS.SYNC_TOKEN) || '').trim();
  }

  function getSyncGistId() {
    return (localStorage.getItem(STORAGE_KEYS.SYNC_GIST_ID) || '').trim();
  }

  function getLastSyncAt() {
    const raw = localStorage.getItem(STORAGE_KEYS.LAST_SYNC_AT);
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  function getSyncStatus() {
    return {
      configured: Boolean(getSyncToken()),
      gist_id: getSyncGistId(),
      last_sync_at: getLastSyncAt(),
      local_count: getLikes().length
    };
  }

  function githubHeaders(token, includeJson = false) {
    const h = {
      'Authorization': `Bearer ${String(token || '').trim()}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'LucaMusic-Sync/1.0'
    };
    if (includeJson) h['Content-Type'] = 'application/json';
    return h;
  }

  function cleanDeletedMap(raw) {
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const ts = Number(v);
        if (Number.isFinite(ts) && ts > 0) out[String(k)] = ts;
      }
    }
    return out;
  }

  function mergeLibraries(localLikes, localDeleted, remoteLikes, remoteDeleted) {
    const localMap = new Map();
    for (const item of (localLikes || [])) {
      const n = normalizeTrack(item);
      if (n) localMap.set(n.id, n);
    }

    const remoteMap = new Map();
    for (const item of (remoteLikes || [])) {
      const n = normalizeTrack(item);
      if (n) remoteMap.set(n.id, n);
    }

    const lDel = cleanDeletedMap(localDeleted);
    const rDel = cleanDeletedMap(remoteDeleted);
    let mergedDeleted = {};
    const allDelIds = new Set([...Object.keys(lDel), ...Object.keys(rDel)]);
    for (const vid of allDelIds) {
      mergedDeleted[vid] = Math.max(lDel[vid] || 0, rDel[vid] || 0);
    }

    const mergedLikes = [];
    const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
    for (const vid of allIds) {
      const lItem = localMap.get(vid);
      const rItem = remoteMap.get(vid);
      const lTs = lItem ? Number(lItem.added_at || 0) : 0;
      const rTs = rItem ? Number(rItem.added_at || 0) : 0;
      const best = lTs >= rTs ? lItem : rItem;
      const bestTs = Math.max(lTs, rTs);
      const delTs = mergedDeleted[vid] || 0;

      if (best && bestTs > delTs) {
        best.added_at = bestTs;
        mergedLikes.push(best);
        if (vid in mergedDeleted && bestTs > delTs) {
          delete mergedDeleted[vid];
        }
      }
    }

    mergedLikes.sort((a, b) => (b.added_at || 0) - (a.added_at || 0));

    const delEntries = Object.entries(mergedDeleted);
    if (delEntries.length > 500) {
      delEntries.sort((a, b) => b[1] - a[1]);
      mergedDeleted = Object.fromEntries(delEntries.slice(0, 500));
    }

    return { mergedLikes, mergedDeleted };
  }

  async function findExistingGist(token) {
    const resp = await nativeRequest(`${GITHUB_API}/gists?per_page=100`, {
      method: 'GET',
      headers: githubHeaders(token),
      timeoutMs: 12000
    });
    if (resp.status === 401) {
      throw new Error("Invalid GitHub token (unauthorized). Make sure it has the 'gist' scope.");
    }
    if (!resp.ok) {
      throw new Error(`GitHub Gist lookup failed (HTTP ${resp.status})`);
    }
    const gists = await resp.json();
    if (Array.isArray(gists)) {
      for (const g of gists) {
        if (g && g.files && Object.prototype.hasOwnProperty.call(g.files, SYNC_FILENAME)) {
          return g.id || '';
        }
      }
    }
    return '';
  }

  async function readRemoteGist(token, gistId) {
    const resp = await nativeRequest(`${GITHUB_API}/gists/${encodeURIComponent(gistId)}`, {
      method: 'GET',
      headers: githubHeaders(token),
      timeoutMs: 12000
    });
    if (resp.status === 404) return { likes: [], deleted: {} };
    if (resp.status === 401) throw new Error('Invalid GitHub token (unauthorized).');
    if (!resp.ok) throw new Error(`Failed to read remote gist (HTTP ${resp.status})`);
    const data = await resp.json();
    const fileObj = data?.files?.[SYNC_FILENAME];
    if (!fileObj) return { likes: [], deleted: {} };
    let content = fileObj.content || '';
    if (fileObj.truncated && fileObj.raw_url) {
      const rawResp = await nativeRequest(fileObj.raw_url, {
        method: 'GET',
        headers: githubHeaders(token),
        timeoutMs: 12000
      });
      if (rawResp.ok) content = await rawResp.text();
    }
    if (!String(content).trim()) return { likes: [], deleted: {} };
    const parsed = safeJsonParse(content, null);
    if (!parsed) return { likes: [], deleted: {} };
    if (Array.isArray(parsed)) return { likes: parsed, deleted: {} };
    return {
      likes: Array.isArray(parsed.likes) ? parsed.likes : [],
      deleted: cleanDeletedMap(parsed.deleted_likes || {})
    };
  }

  async function writeRemoteGist(token, gistId, likes, deleted) {
    const payloadStr = JSON.stringify({
      version: 1,
      updated_at: Date.now() / 1000,
      likes,
      deleted_likes: deleted
    }, null, 2);

    const body = {
      description: GIST_DESCRIPTION,
      files: {
        [SYNC_FILENAME]: { content: payloadStr }
      }
    };

    if (gistId) {
      const patchResp = await nativeRequest(`${GITHUB_API}/gists/${encodeURIComponent(gistId)}`, {
        method: 'PATCH',
        headers: githubHeaders(token, true),
        data: body,
        timeoutMs: 14000
      });
      if (patchResp.status === 200 || patchResp.status === 201) {
        return gistId;
      }
      if (patchResp.status !== 404) {
        throw new Error(`Failed to update private gist (HTTP ${patchResp.status})`);
      }
    }

    body.public = false;
    const postResp = await nativeRequest(`${GITHUB_API}/gists`, {
      method: 'POST',
      headers: githubHeaders(token, true),
      data: body,
      timeoutMs: 14000
    });
    if (postResp.status !== 200 && postResp.status !== 201) {
      throw new Error(`Failed to create private gist (HTTP ${postResp.status}). Check that token has 'gist' scope.`);
    }
    const created = await postResp.json();
    return created.id;
  }

  async function syncNow(tokenOverride = null, gistIdOverride = null) {
    if (activeSyncPromise) {
      return activeSyncPromise;
    }

    activeSyncPromise = (async () => {
      const token = (tokenOverride !== null && tokenOverride !== undefined ? String(tokenOverride) : getSyncToken()).trim();
      if (!token) {
        return { ok: false, configured: false, error: 'Cloud sync is not configured' };
      }

      let gistId = (gistIdOverride !== null && gistIdOverride !== undefined ? String(gistIdOverride) : getSyncGistId()).trim();
      const localLikes = getLikes();
      const localDeleted = getDeletedLikes();

      if (!gistId) {
        gistId = await findExistingGist(token);
      }

      let remoteLikes = [];
      let remoteDeleted = {};
      if (gistId) {
        const remote = await readRemoteGist(token, gistId);
        remoteLikes = remote.likes;
        remoteDeleted = remote.deleted;
      }

      const { mergedLikes, mergedDeleted } = mergeLibraries(
        localLikes,
        localDeleted,
        remoteLikes,
        remoteDeleted
      );

      saveLikes(mergedLikes);
      saveDeletedLikes(mergedDeleted);

      const finalGistId = await writeRemoteGist(token, gistId || null, mergedLikes, mergedDeleted);
      const nowTs = Date.now() / 1000;
      localStorage.setItem(STORAGE_KEYS.SYNC_TOKEN, token);
      localStorage.setItem(STORAGE_KEYS.SYNC_GIST_ID, finalGistId);
      localStorage.setItem(STORAGE_KEYS.LAST_SYNC_AT, String(nowTs));

      return {
        ok: true,
        configured: true,
        gist_id: finalGistId,
        count: mergedLikes.length,
        last_sync_at: nowTs
      };
    })();

    try {
      return await activeSyncPromise;
    } finally {
      activeSyncPromise = null;
    }
  }

  function disconnectSync() {
    localStorage.removeItem(STORAGE_KEYS.SYNC_TOKEN);
    localStorage.removeItem(STORAGE_KEYS.SYNC_GIST_ID);
    localStorage.removeItem(STORAGE_KEYS.LAST_SYNC_AT);
  }

  function scheduleBackgroundSync(delayMs = 1500) {
    if (!getSyncToken()) return;
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      syncNow().catch((err) => console.warn('Background Gist sync skipped:', err));
    }, delayMs);
  }

  window.LucaMobileSync = {
    mergeLibraries,
    syncNow,
    getSyncStatus,
    disconnectSync
  };

  // =========================================================================
  // Library Export / Import Helper for Migrating Desktop Songs
  // =========================================================================
  window.LucaMobileLibrary = {
    exportJson: () => JSON.stringify({
      likes: getLikes(),
      history: getHistory(),
      exportedAt: new Date().toISOString()
    }, null, 2),
    importJson: (jsonText) => {
      const parsed = JSON.parse(jsonText);
      const likesInput = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.likes) ? parsed.likes : []);
      const existing = getLikes();
      const merged = [...existing];
      let addedCount = 0;
      for (const item of likesInput) {
        const norm = normalizeTrack(item);
        if (norm && !merged.some(x => (x.id || x.video_id) === norm.id)) {
          merged.push(norm);
          addedCount++;
        }
      }
      saveLikes(merged);
      if (Array.isArray(parsed.history) && getHistory().length === 0) {
        localStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(parsed.history.slice(0, 100)));
      }
      return { total: merged.length, added: addedCount };
    }
  };

  // =========================================================================
  // Local /api/* Router Intercepting Frontend fetch() Calls
  // =========================================================================
  function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  window.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : (input?.url || '');
    if (!rawUrl.startsWith('/api/') && !rawUrl.startsWith('api/')) {
      return rawFetch(input, init);
    }

    const url = new URL(rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`, 'http://localhost');
    const path = url.pathname;
    const method = (init.method || 'GET').toUpperCase();

    try {
      if (path === '/api/health') {
        return jsonResponse({ status: 'ok', app: 'LucaMusic-iOS' });
      }

      if (path === '/api/suggestions') {
        const q = url.searchParams.get('q') || '';
        return jsonResponse({ suggestions: await getSuggestions(q) });
      }

      if (path === '/api/search') {
        const q = url.searchParams.get('q') || '';
        return jsonResponse({ query: q, results: await searchTracks(q) });
      }

      if (path.startsWith('/api/related/')) {
        const vId = decodeURIComponent(path.slice('/api/related/'.length));
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        return jsonResponse({ tracks: await getRelatedTracks(vId, title, artist) });
      }

      if (path.startsWith('/api/stream/')) {
        const vId = decodeURIComponent(path.slice('/api/stream/'.length));
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const forceFresh = url.searchParams.get('fresh') === '1';
        try {
          const info = await resolveStream(vId, title, artist, forceFresh);
          return jsonResponse(info);
        } catch (streamErr) {
          if (String(streamErr?.message || '') === 'YT_LOGIN_REQUIRED') {
            return jsonResponse({ detail: 'YT_LOGIN_REQUIRED', code: 'YT_LOGIN_REQUIRED' }, 401);
          }
          throw streamErr;
        }
      }

      if (path === '/api/youtube/status' && method === 'GET') {
        return jsonResponse(await getYouTubeAuthStatus(url.searchParams.get('fresh') === '1'));
      }

      if (path === '/api/youtube/signin' && method === 'POST') {
        return jsonResponse(await signInYouTube());
      }

      if (path === '/api/youtube/signout' && method === 'POST') {
        return jsonResponse(await signOutYouTube());
      }

      if (path.startsWith('/api/music_video/')) {
        const vId = decodeURIComponent(path.slice('/api/music_video/'.length));
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const info = await resolveMusicVideo(vId, title, artist);
        return jsonResponse(info);
      }

      if (path === '/api/lyrics') {
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const duration = parseInt(url.searchParams.get('duration') || '0', 10) || 0;
        return jsonResponse(await fetchLyrics(title, artist, duration));
      }

      if (path === '/api/likes') {
        if (method === 'GET') {
          return jsonResponse({ likes: getLikes() });
        }
        if (method === 'POST') {
          const song = safeJsonParse(init.body, null);
          addLike(song);
          return jsonResponse({ status: 'liked' });
        }
      }

      if (path.startsWith('/api/likes/')) {
        const vId = decodeURIComponent(path.slice('/api/likes/'.length));
        if (method === 'GET') {
          return jsonResponse({ liked: isLiked(vId) });
        }
        if (method === 'DELETE') {
          removeLike(vId);
          return jsonResponse({ status: 'unliked' });
        }
      }

      if (path === '/api/history') {
        if (method === 'GET') {
          return jsonResponse({ history: getHistory() });
        }
        if (method === 'POST') {
          const song = safeJsonParse(init.body, null);
          addHistory(song);
          return jsonResponse({ status: 'recorded' });
        }
      }

      if (path.startsWith('/api/settings/')) {
        const key = decodeURIComponent(path.slice('/api/settings/'.length));
        if (method === 'GET') {
          return jsonResponse({ key, value: getSetting(key) });
        }
        if (method === 'POST') {
          const req = safeJsonParse(init.body, {});
          setSetting(key, req.value);
          return jsonResponse({ status: 'saved' });
        }
      }

      if (path === '/api/sync/status' && method === 'GET') {
        return jsonResponse(getSyncStatus());
      }

      if (path === '/api/sync/config' && method === 'POST') {
        const req = safeJsonParse(init.body, {});
        const token = String(req.token || '').trim();
        if (!token) {
          return jsonResponse({ ok: false, detail: 'GitHub token is required' }, 400);
        }
        try {
          const result = await syncNow(token, req.gist_id || '');
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse({ ok: false, detail: err.message || 'Sync failed' }, 400);
        }
      }

      if (path === '/api/sync/now' && method === 'POST') {
        try {
          const result = await syncNow();
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse({ ok: false, detail: err.message || 'Sync failed' }, 400);
        }
      }

      if (path === '/api/sync/disconnect' && method === 'POST') {
        disconnectSync();
        return jsonResponse({ ok: true, configured: false });
      }

      return jsonResponse({ detail: 'Not found' }, 404);
    } catch (err) {
      console.error('iOS API router error:', path, err);
      return jsonResponse({ detail: err.message || 'Internal error' }, 500);
    }
  };
})();
