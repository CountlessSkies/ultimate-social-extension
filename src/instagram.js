// Instagram downloads: feed/post/reel buttons next to the bookmark, story
// button, grid tile buttons, A/D carousel and S download hotkeys.
// Feed/post/reel logic is ported from D:/AgentWorks/ig-download; read its
// ARCHITECTURE.md before changing carousel resolution or file naming.
location.hostname.includes('instagram.com') && (() => {
  const CLASS = 'ig-minimal-download';
  // The S hotkey targets single-item buttons; "all" buttons are reached with Shift+S.
  const SINGLE = `.${CLASS}:not([data-kind="all"])`;
  const isCarousel = (scope) =>
    !!scope.querySelector('button[aria-label^="Go to slide"], button[aria-label="Next"], button[aria-label="Tiếp"]');
  // Like/Unlike icons: anchoring on the label (not the outline-heart path)
  // keeps the button on posts that are already liked.
  const LIKE_SVG = 'svg[aria-label="Like"],svg[aria-label="Unlike"],svg[aria-label="Thích"],svg[aria-label="Bỏ thích"]';
  const CODE_RE = /\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/;
  const DEFAULT_APP_ID = '936619743392459';
  const INFO_TTL = 10 * 60 * 1000; // CDN links are signed and expire.
  const mediaIdCache = new Map();
  const mediaInfoCache = new Map();

  // ---- Ghost mode: watch stories without being listed as a viewer ----
  // Instagram reports a viewed story through the GraphQL mutations
  // PolarisAPIReelSeenMutation / PolarisAPIForceStorySeenMutation (names
  // found in its bundles) or the older REST /stories/reel/seen and
  // /media/seen endpoints. While ghost mode is on those requests are not
  // sent and get a fake 200 answer, so the viewer behaves normally. DM read
  // receipts travel over the realtime socket and are not covered.
  let ghost = !!GM_getValue('ig:ghost', false);
  const SEEN_NAME_RE = /(?:Reel|Story)Seen|StoriesV\d*Seen|MarkSeen/i;
  const SEEN_URL_RE = /\/api\/v\d\/(?:stories\/reel\/seen|media\/seen)/;
  const FAKE_BODY = '{"data":{},"status":"ok"}';
  const bodyText = (body) => {
    if (typeof body === 'string') return body;
    if (body && typeof body.toString === 'function' && String(body) !== '[object FormData]') return String(body);
    try { return body && body.get ? `fb_api_req_friendly_name=${body.get('fb_api_req_friendly_name') || ''}` : ''; } catch (_) { return ''; }
  };
  const isSeenRequest = (url, body, friendlyName) => {
    if (SEEN_URL_RE.test(url)) return true;
    if (!/graphql/.test(url)) return false;
    const name = friendlyName || (bodyText(body).match(/fb_api_req_friendly_name=([^&]+)/) || [])[1] || '';
    return SEEN_NAME_RE.test(decodeURIComponent(name));
  };
  // HD profile pictures (1080 px), remembered from the profile data Instagram
  // loads itself: users/{id}/info answers 429 quickly and web_profile_info is
  // gone, so no extra request is made.
  const profilePics = new Map(); // lowercase username -> hd url
  function rememberProfilePics(text) {
    if (typeof text !== 'string' || !text.includes('hd_profile_pic_url_info')) return;
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 40) return;
      const url = node.hd_profile_pic_url_info && node.hd_profile_pic_url_info.url;
      if (url && typeof node.username === 'string') profilePics.set(node.username.toLowerCase(), url);
      for (const key in node) walk(node[key], depth + 1);
    };
    for (const line of text.split('\n')) {
      try { walk(JSON.parse(line.replace(/^for \(;;\);/, '')), 0); } catch (_) {}
    }
  }

  (() => {
    const page = unsafeWindow;
    if (page.__scIgGhostHook) return;
    page.__scIgGhostHook = true;
    const proto = page.XMLHttpRequest.prototype;
    const { open, send, setRequestHeader } = proto;
    proto.open = function (method, url, ...rest) {
      this.__scUrl = String(url);
      this.__scName = '';
      return open.call(this, method, url, ...rest);
    };
    proto.setRequestHeader = function (name, value) {
      if (/^x-fb-friendly-name$/i.test(name)) this.__scName = String(value);
      return setRequestHeader.call(this, name, value);
    };
    proto.send = function (body) {
      if (/graphql/.test(this.__scUrl || '')) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') rememberProfilePics(this.responseText);
          } catch (_) {}
        }, { once: true });
      }
      if (!ghost || !isSeenRequest(this.__scUrl || '', body, this.__scName)) return send.call(this, body);
      const response = this.responseType === 'json' ? JSON.parse(FAKE_BODY) : FAKE_BODY;
      const values = { readyState: 4, status: 200, statusText: 'OK', responseText: FAKE_BODY, response, responseURL: this.__scUrl };
      for (const [key, value] of Object.entries(values)) Object.defineProperty(this, key, { value, configurable: true });
      setTimeout(() => ['readystatechange', 'load', 'loadend'].forEach((type) => this.dispatchEvent(new page.Event(type))), 0);
      console.info(SC_TAG, 'Ghost mode: blocked', this.__scName || this.__scUrl);
    };
    const pageFetch = page.fetch.bind(page);
    page.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : input instanceof page.URL ? input.href : (input && input.url) || '';
      const headers = new page.Headers((init && init.headers) || (input && input.headers) || {});
      if (ghost && isSeenRequest(url, init && init.body, headers.get('x-fb-friendly-name'))) {
        console.info(SC_TAG, 'Ghost mode: blocked', url);
        return Promise.resolve(new page.Response(FAKE_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      const result = pageFetch(input, init);
      if (/graphql/.test(url)) result.then((res) => res.clone().text()).then(rememberProfilePics).catch(() => {});
      return result;
    };
  })();

  const parentAt = (node, levels) => {
    let result = node;
    while (levels-- && result) result = result.parentElement;
    return result;
  };

  function unlockImageMenus() {
    document.querySelectorAll('article img:not([data-ig-native-menu]), main img:not([data-ig-native-menu])').forEach((image) => {
      const rect = image.getBoundingClientRect();
      // Leave avatars and small interface icons alone; expose actual media only.
      if (rect.width < 180 || rect.height < 180) return;
      image.dataset.igNativeMenu = 'true';
      image.style.zIndex = '999';
      image.style.pointerEvents = 'auto';
    });
  }

  // Instagram attaches handlers that suppress the browser menu. Stopping that
  // propagation does not prevent the browser's own image context menu.
  document.addEventListener('contextmenu', (event) => {
    const image = event.target instanceof Element ? event.target.closest('img[data-ig-native-menu="true"]') : null;
    if (image) event.stopImmediatePropagation();
  }, true);

  function findAppId() {
    for (const script of document.querySelectorAll('body > script')) {
      const match = script.textContent?.match(/"X-IG-App-ID":"(\d+)"/);
      if (match) return match[1];
    }
    return DEFAULT_APP_ID;
  }

  function shortcodeFrom(article) {
    const pageMatch = location.pathname.match(/\/(?:p|reel|reels)\/([^/]+)/);
    if (pageMatch) return { code: pageMatch[1], route: location.pathname.includes('/p/') ? 'p' : 'reel' };
    for (const link of article?.querySelectorAll?.('a[href]') || []) {
      // Also matches /<user>/p/<code>/ links.
      const match = link.getAttribute('href')?.match(/\/(p|reel)\/([^/?#]+)/);
      if (match) return { code: match[2], route: match[1] };
    }
    return null;
  }

  // Instagram shortcodes are base64url-encoded numeric media IDs. Codes longer
  // than 11 characters carry a suffix after the ID.
  function mediaIdFromShortcode(shortcode) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = 0n;
    for (const character of shortcode.slice(0, 11)) {
      const value = alphabet.indexOf(character);
      if (value < 0) return null;
      id = id * 64n + BigInt(value);
    }
    return id.toString();
  }

  // Ordinary 11-character codes decode exactly, so the post page HTML is only
  // fetched for longer codes (and decoding stays the fallback if that fails).
  async function findMediaId(code, route) {
    const key = `${route}:${code}`;
    if (!mediaIdCache.has(key)) {
      let mediaId = code.length <= 11 ? mediaIdFromShortcode(code) : null;
      if (!mediaId) {
        try {
          const html = await (await fetch(`https://www.instagram.com/${route}/${code}/`)).text();
          const match = html.match(/instagram:\/\/media\?id=(\d+)|["' ]media_id["' ]:["' ](\d+)/);
          mediaId = match?.[1] || match?.[2];
        } catch (_) { /* decode below */ }
        mediaId = mediaId || mediaIdFromShortcode(code);
      }
      if (!mediaId) return null;
      mediaIdCache.set(key, mediaId);
    }
    return mediaIdCache.get(key);
  }

  // With a fractional display scale Instagram sets a `dpr` cookie and then caps
  // image candidates at 1080 px (up to 4096 px without it). The cookie is
  // removed while our API calls run and put back afterwards; concurrent calls
  // share one removal.
  let dprHold = { count: 0, value: null };
  async function withoutDprCookie(run) {
    if (!dprHold.count) {
      dprHold.value = (document.cookie.match(/(?:^|; )dpr=([^;]*)/) || [])[1] || null;
      if (dprHold.value) document.cookie = 'dpr=; Max-Age=0; path=/; domain=.instagram.com';
    }
    dprHold.count++;
    try {
      return await run();
    } finally {
      if (!--dprHold.count && dprHold.value) {
        document.cookie = `dpr=${dprHold.value}; Max-Age=604800; path=/; domain=.instagram.com`;
      }
    }
  }

  async function mediaInfo(id) {
    const cached = mediaInfoCache.get(id);
    if (cached && Date.now() - cached.time < INFO_TTL) return cached.item;
    // Same-origin on www: i.instagram.com started answering
    // {"status":"fail"} for web sessions (2026-12).
    const headers = {
      Accept: '*/*',
      'X-IG-App-ID': findAppId(),
      'X-CSRFToken': (document.cookie.match(/(?:^|; )csrftoken=([^;]+)/) || [])[1] || '',
    };
    const payload = await withoutDprCookie(async () => {
      const res = await fetch(`/api/v1/media/${id}/info/`, { credentials: 'include', headers });
      if (!res.ok) throw new Error(`Instagram API: ${res.status}`);
      try { return await res.json(); } catch (_) { throw new Error('Invalid Instagram API response'); }
    });
    const item = payload.items?.[0];
    if (!item) throw new Error(`Instagram returned no media${payload.message ? ` (${payload.message})` : ''}`);
    mediaInfoCache.set(id, { item, time: Date.now() });
    return item;
  }

  function largestCandidate(candidates) {
    return (candidates || []).reduce((best, candidate) => {
      const bestSize = (best?.width || 0) * (best?.height || 0);
      const size = (candidate.width || 0) * (candidate.height || 0);
      return size > bestSize ? candidate : best;
    }, null);
  }

  function filenameFromUrl(url) {
    try {
      const name = new URL(url).pathname.split('/').pop();
      return name ? decodeURIComponent(name) : '';
    } catch (_) {
      return '';
    }
  }

  // Videos take the sharpest DASH picture stream (no sound; video_versions
  // with sound stop at 720p), falling back to the largest video_versions.
  function toDownload(item, parent, renderedUrl = '') {
    const dash = scBestDashVideo(item.video_dash_manifest);
    const video = dash ? { url: dash } : largestCandidate(item.video_versions);
    const image = largestCandidate(item.image_versions2?.candidates);
    const source = video || image;
    if (!source?.url) throw new Error('No downloadable media URL');
    const id = item.id || item.pk || parent?.id || parent?.pk || 'instagram_media';
    return {
      url: source.url,
      type: video ? 'video' : 'image',
      username: item.owner?.username || item.user?.username || parent?.owner?.username || parent?.user?.username || 'instagram',
      id,
      // Match the original extension: its video/reel/story filename is the
      // basename of the resolved video_versions URL, not the media ID.
      sourceName: video ? filenameFromUrl(source.url) : filenameFromUrl(renderedUrl) || filenameFromUrl(source.url),
    };
  }

  function urlPath(url) {
    try { return new URL(url).pathname; } catch (_) { return ''; }
  }

  function visibleMediaSources(article) {
    const scope = article && typeof article.querySelectorAll === 'function' ? article : document;
    const articleRect = typeof scope.getBoundingClientRect === 'function'
      ? scope.getBoundingClientRect()
      : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
    const media = [];
    scope.querySelectorAll('img, video').forEach((element) => {
      const rect = element.getBoundingClientRect();
      const width = Math.max(0, Math.min(rect.right, articleRect.right) - Math.max(rect.left, articleRect.left));
      const height = Math.max(0, Math.min(rect.bottom, articleRect.bottom) - Math.max(rect.top, articleRect.top));
      const area = width * height;
      if (!area) return;
      // IG serves feed videos through a blob: currentSrc. Its poster remains a
      // real CDN URL and identifies the corresponding carousel_media item.
      const urls = element instanceof HTMLVideoElement
        ? [element.poster, element.currentSrc, element.src]
        : [element.currentSrc, element.src];
      media.push({ area, urls: urls.filter((url) => url && !url.startsWith('blob:')) });
    });
    return media.sort((left, right) => right.area - left.area);
  }

  function visibleMediaUrl(article) {
    return visibleMediaSources(article)[0]?.urls[0] || '';
  }

  function carouselIndexFromGeometry(article) {
    if (!(article instanceof Element)) return -1;
    const articleRect = article.getBoundingClientRect();
    const centerX = articleRect.left + articleRect.width / 2;
    // Instagram's feed keeps adjacent slides mounted. Their <li> transforms
    // move only the active slide to the article centre, independent of media
    // type or whether a video source is a blob URL.
    const slides = [...article.querySelectorAll('li[style]')]
      .filter((slide) => slide.querySelector('img, video'));
    let activeIndex = -1;
    let bestDistance = Infinity;
    slides.forEach((slide, index) => {
      const rect = slide.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= articleRect.top || rect.top >= articleRect.bottom) return;
      const distance = Math.abs(rect.left + rect.width / 2 - centerX);
      if (distance < bestDistance) {
        bestDistance = distance;
        activeIndex = index;
      }
    });
    return activeIndex;
  }

  function carouselIndexFromIndicator(article, total) {
    if (!(article instanceof Element)) return -1;
    // Feed carousel dots are real buttons now. The active one carries this
    // stable accessibility state even while IG keeps neighbouring slides in
    // the DOM with misleading transforms or preloaded media.
    const active = article.querySelector('button[aria-current="step"][aria-label]');
    const number = active?.getAttribute('aria-label')?.match(/(\d+)(?!.*\d)/)?.[1];
    const index = number ? Number(number) - 1 : -1;
    return Number.isInteger(index) && index >= 0 && index < total ? index : -1;
  }

  // What is on screen, read when the download is asked for. The media info
  // request (and the download queue) can take seconds, and A/D or a swipe may
  // move the carousel meanwhile, so nothing is read from the DOM afterwards.
  function slideSnapshot(article) {
    const value = new URLSearchParams(location.search).get('img_index');
    if (!(article instanceof Element)) return { urlIndex: value ? Math.max(0, Number(value) - 1) : 0, rendered: '' };
    return {
      urlIndex: value ? Math.max(0, Number(value) - 1) : -1,
      indicatorIndex: carouselIndexFromIndicator(article, Infinity),
      geometryIndex: carouselIndexFromGeometry(article),
      sources: visibleMediaSources(article),
      fallbackIndex: carouselIndexFromDots(article),
      rendered: visibleMediaUrl(article),
    };
  }

  function carouselIndex(snapshot, parent) {
    if (snapshot.urlIndex >= 0) return snapshot.urlIndex;
    const total = parent?.carousel_media?.length || 0;
    if (snapshot.indicatorIndex >= 0 && snapshot.indicatorIndex < total) return snapshot.indicatorIndex;

    // Fallback for layouts without semantic carousel indicators.
    if (snapshot.geometryIndex >= 0) return snapshot.geometryIndex;

    // Fallback for layouts without carousel <li> slides.
    const visibleSources = snapshot.sources || [];
    if (visibleSources.length && parent?.carousel_media) {
      // Match each rendered source in area order. This handles a video slide
      // whose playable source is a blob while its poster is an API thumbnail.
      for (const rendered of visibleSources) {
        const match = parent.carousel_media.findIndex((item) => {
          const candidates = [...(item.image_versions2?.candidates || []), ...(item.video_versions || [])];
          return candidates.some((candidate) => rendered.urls.some((url) => {
            const path = urlPath(url);
            return path && (urlPath(candidate.url) === path || filenameFromUrl(candidate.url) === filenameFromUrl(url));
          }));
        });
        if (match >= 0) return match;
      }
    }
    return snapshot.fallbackIndex;
  }

  function carouselIndexFromDots(article) {
    // Exact carousel-dot routing used by the working original extension.
    const isPostView = location.pathname.startsWith('/p/');
    let dots = [];
    if (isPostView) {
      dots = [...article.querySelectorAll(':scope > div > div > div > div:nth-child(2) > div')];
    } else if (/Mobi|Android|iPhone/i.test(navigator.userAgent)) {
      dots = [...article.querySelectorAll(':scope > div > div:nth-child(2) > div > div > div > div > div > div:nth-child(2) > div')];
    } else {
      const nodes = article.querySelector('ul')?.parentElement?.parentElement?.parentElement?.parentElement?.parentElement?.nextElementSibling?.childNodes;
      dots = nodes ? [...nodes].filter((node) => node instanceof HTMLElement) : [];
    }
    const activeDot = dots.findIndex((dot) => dot instanceof HTMLElement && dot.classList.length === 2);
    if (activeDot >= 0) return activeDot;

    // IG sometimes hides its dots. In that case the slide whose rendered media
    // is closest to the horizontal centre of this article is the active one.
    const slides = [...article.querySelectorAll('li[style][class]')];
    const articleRect = article.getBoundingClientRect();
    const centerX = articleRect.left + articleRect.width / 2;
    let bestIndex = -1;
    let bestDistance = Infinity;
    slides.forEach((slide, index) => {
      const media = slide.querySelector('img, video');
      const rect = media?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0 || rect.bottom <= articleRect.top || rect.top >= articleRect.bottom) return;
      const distance = Math.abs(rect.left + rect.width / 2 - centerX);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    });
    return bestIndex >= 0 ? bestIndex : 0;
  }

  async function resolvePostOrReel(short, snapshot) {
    if (!short) throw new Error('Could not resolve post or reel code');
    const id = await findMediaId(short.code, short.route);
    if (!id) throw new Error('Could not resolve Instagram media id');
    const parent = await mediaInfo(id);
    const item = parent.carousel_media ? parent.carousel_media[carouselIndex(snapshot, parent)] || parent.carousel_media[0] : parent;
    return toDownload(item, parent, snapshot.rendered);
  }

  // <owner.username>_<original CDN file name>
  function makeFilename(media) {
    const username = String(media.username).replace(/[\\/:*?"<>|]/g, '_');
    let sourceName = String(media.sourceName || filenameFromUrl(media.url) || media.id).replace(/[\\/:*?"<>|]/g, '_');
    if (!/\.[a-z0-9]{2,5}$/i.test(sourceName)) sourceName += media.type === 'video' ? '.mp4' : '.jpg';
    return `${username}_${sourceName}`;
  }

  async function save(media, { skipSaved = false } = {}) {
    const name = makeFilename(media);
    if (scSkipIfSaved(name, skipSaved)) return;
    // Obtain the media bytes, then download a Blob URL so `anchor.download` is
    // the filename authority (GM_download may ignore the name).
    // Tampermonkey's XHR supplies the cross-origin access formerly provided by
    // the extension's host permissions.
    const blob = await new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: media.url,
        responseType: 'blob',
        onload: (result) => {
          if (result.status >= 200 && result.status < 300 && result.response && typeof result.response.size === 'number') resolve(result.response);
          else reject(new Error(`Media request: ${result.status}`));
        },
        onerror: () => reject(new Error('Media request failed')),
        ontimeout: () => reject(new Error('Media request timed out')),
      });
    });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Large videos need time before the Blob URL can be released.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    scMarkSaved(name);
  }

  // ---- Feed / post / reel buttons ----

  // The post a button belongs to: its article, or the open post dialog. The
  // document-wide fallback would read the slide of the post behind a modal.
  function postScopeOf(button) {
    return button.closest('article, [role="dialog"]') || document.querySelector('[role="dialog"] article, article') || document;
  }

  async function startDownload(button) {
    if (!button) return;
    // Do not retain a custom DOM object on the button: Tampermonkey crosses
    // an isolated-world boundary for such properties. Resolve it at click time,
    // before the job waits in the queue or for the API.
    const scope = postScopeOf(button);
    const short = shortcodeFrom(scope);
    const snapshot = button.dataset.kind === 'all' ? null : slideSnapshot(scope);
    await scRun(button, async () => {
      if (button.dataset.kind === 'all') {
        if (!short) throw new Error('Could not resolve post or reel code');
        await downloadWholePost(short.code, short.route);
      } else {
        await save(await resolvePostOrReel(short, snapshot));
      }
    });
  }

  // A button counts only when it is on screen and not covered by an overlay
  // (a post dialog over the feed, the story viewer).
  function isUncovered(button, rect) {
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!hit && (hit === button || button.contains(hit));
  }

  function nearestVisibleButton() {
    const viewportCenter = window.innerHeight / 2;
    const dialog = [...document.querySelectorAll('[role="dialog"]')].find(scIsVisible);
    const pool = (dialog || document).querySelectorAll(SINGLE);
    return [...pool]
      .map((button) => ({ button, rect: button.getBoundingClientRect() }))
      .filter(({ button, rect }) => rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight && isUncovered(button, rect))
      .sort((left, right) => Math.abs(left.rect.top + left.rect.height / 2 - viewportCenter) - Math.abs(right.rect.top + right.rect.height / 2 - viewportCenter))[0]?.button || null;
  }

  function isFeedPage() {
    return location.pathname === '/' || location.pathname === '/feed/';
  }

  let indicatorFrame = 0;
  // The button the S hotkey would download gets the accent colour.
  function refreshHotkeyIndicator() {
    if (indicatorFrame) return;
    indicatorFrame = requestAnimationFrame(() => {
      indicatorFrame = 0;
      const target = nearestVisibleButton();
      document.querySelectorAll(SINGLE).forEach((button) => {
        button.dataset.target = String(button === target);
      });
    });
  }

  // A/D carousel navigation, limited to the active post (the open dialog, or
  // the feed post the S hotkey targets) so it cannot click Follow/Message etc.
  function isVisibleCarouselControl(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
      && rect.top < window.innerHeight && rect.left < window.innerWidth
      && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function carouselControlScore(element, side) {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (rect.width < 20 || rect.height < 20 || rect.width > 120 || rect.height > 120) return Infinity;
    if (y < vh * 0.15 || y > vh * 0.85) return Infinity;
    if (side === 'right' && (x <= vw / 2 || x > vw - 20)) return Infinity;
    if (side === 'left' && (x >= vw / 2 || x < 80)) return Infinity;
    const horizontalTarget = side === 'left' ? vw * 0.30 : vw * 0.70;
    return Math.abs(y - vh / 2) + Math.abs(x - horizontalTarget) * 0.15;
  }

  function pickCarouselControl(candidates, side) {
    return candidates
      .filter(isVisibleCarouselControl)
      .map((element) => ({ element, score: carouselControlScore(element, side) }))
      .filter(({ score }) => Number.isFinite(score))
      .sort((left, right) => left.score - right.score)[0]?.element || null;
  }

  function carouselScope() {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].find(scIsVisible);
    if (dialog) return dialog;
    if (isFeedPage()) return nearestVisibleButton()?.closest('article') || null;
    return document;
  }

  function findCarouselControl(side) {
    const scope = carouselScope();
    if (!scope) return null;
    const isNext = side === 'right';
    const semanticSelector = isNext
      ? 'button[aria-label="Next"], button[aria-label="Tiếp"]'
      : 'button[aria-label="Previous"], button[aria-label="Prev"], button[aria-label="Go back"], button[aria-label="Quay lại"]';
    let button = pickCarouselControl([...scope.querySelectorAll(semanticSelector)], side);
    if (!button) {
      // Only buttons labelled for that direction, never this script's own: on
      // the first slide there is no back control, and "any button that is not
      // Next" used to hit the download button in the action row.
      const words = isNext ? ['next', 'tiếp'] : ['previous', 'prev', 'back', 'quay lại', 'trước'];
      const candidates = [...scope.querySelectorAll('button')].filter((element) => {
        if (element.matches('.sc-in, .sc-ov') || element.closest(`.${CLASS}`)) return false;
        const label = `${element.getAttribute('aria-label') || ''} ${element.getAttribute('title') || ''}`.toLowerCase();
        return words.some((word) => label.includes(word));
      });
      button = pickCarouselControl(candidates, side);
    }
    return button;
  }

  function addButton(container, kind) {
    if (!(container instanceof HTMLElement) || container.querySelector(`.${CLASS}[data-kind="${kind}"]`)) return;
    const button = kind === 'all'
      ? scButton('inline', 'stack', 'Tải cả bài (Shift+S)')
      : scButton('inline', 'download', kind === 'reel' ? 'Tải reel này (S)' : 'Tải ảnh/video đang xem (S)');
    button.classList.add(CLASS);
    button.dataset.kind = kind;
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await startDownload(button);
    });
    container.append(button);
  }

  // The action row holding Like / Comment / Share / Save.
  const actionRowOf = (scope) => {
    const like = scope.querySelector(LIKE_SVG);
    return like && parentAt(like, 6);
  };

  function scanPosts() {
    document.querySelectorAll('article').forEach((article) => {
      const row = article.querySelector(`.${CLASS}`)?.parentElement || actionRowOf(article);
      if (!row) return;
      addButton(row, 'post');
      // Carousels also get a "download the whole post" button.
      if (isCarousel(article)) addButton(row, 'all');
    });
    if (location.pathname.match(/\/(?:p|reel)\//)) {
      // One button per post page: skip when the article above already has one.
      const page = document.querySelector('[role="dialog"]') || document;
      const existing = page.querySelector(`.${CLASS}`);
      const reply = document.querySelector('path[d="M20.656 17.008a9.993 9.993 0 1 0-3.59 3.615L22 22Z"]');
      const container = existing?.parentElement || document.querySelector('div[role="presentation"] section') || parentAt(reply, 5);
      if (!container) return;
      if (!existing) addButton(container, 'post');
      if (isCarousel(page)) addButton(container, 'all');
    }
  }

  function scanReels() {
    if (!location.pathname.startsWith('/reels/')) return;
    document.querySelectorAll(LIKE_SVG).forEach((like) => {
      addButton(parentAt(like, 7), 'reel');
    });
  }

  // ---- Stories ----

  // The story viewer is an overlay: the page underneath (e.g. a profile grid)
  // stays in the DOM, so pick the story media by size instead of by container.
  function storyMediaEl(tag = 'img,video') {
    return [...document.querySelectorAll(tag)]
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.height >= innerHeight * 0.5 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth)
      .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height)[0]?.el;
  }

  // Walks a React fiber upwards, returning the first value `pick` accepts.
  function fromFiber(el, pick) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber'));
    let fiber = key && el[key];
    for (let i = 0; fiber && i < 30; i++, fiber = fiber.return) {
      const found = pick(fiber.memoizedProps);
      if (found) return found;
    }
    return null;
  }

  // The URL only carries the media id after the viewer advances once (opening
  // from a profile gives /stories/<user>/), but the fiber props always hold it.
  const storyMediaPk = (el) => fromFiber(el, (props) => {
    const pk = props?.media && String(props.media.pk || props.media.id || '').split('_')[0];
    return pk && /^\d+$/.test(pk) ? pk : null;
  });

  // Fallback when the API is unavailable: the video URL in React props (the
  // save-story extension's approach); the element itself plays a blob: URL.
  function storyVideoUrl(video) {
    const keys = ['video_url', 'playbackUrl', 'progressiveUrl', 'hdSrc', 'hd_src', 'sdSrc', 'sd_src'];
    const isVideo = (v) => typeof v === 'string' && v.startsWith('https://') && /\.mp4|\/o1\/v\//.test(v);
    const seen = new WeakSet();
    const walk = (obj, depth) => {
      if (!obj || typeof obj !== 'object' || depth > 6 || seen.has(obj)) return null;
      seen.add(obj);
      for (const k of keys) if (isVideo(obj[k])) return obj[k];
      for (const v of Object.values(obj)) {
        if (isVideo(v)) return v;
        if (v && typeof v === 'object') {
          const found = walk(v, depth + 1);
          if (found) return found;
        }
      }
      return null;
    };
    return fromFiber(video, (props) => walk(props, 0));
  }

  // The story on screen, read at click time: stories advance on their own
  // while the job waits in the download queue or for the API.
  function storySnapshot() {
    const match = location.pathname.match(/^\/stories\/([^/]+)\/(\d+)?/);
    if (!match) return null;
    const isHighlight = match[1] === 'highlights';
    const el = storyMediaEl();
    const urlPk = isHighlight ? location.pathname.match(/^\/stories\/highlights\/\d+\/(\d+)/)?.[1] : match[2];
    const video = el instanceof HTMLVideoElement ? el : storyMediaEl('video');
    return {
      owner: isHighlight ? 'highlight' : match[1],
      pk: (el && storyMediaPk(el)) || urlPk,
      rendered: el instanceof HTMLImageElement ? el.currentSrc || el.src : '',
      // A video story also renders its poster <img>: never save that instead.
      videoUrl: video ? storyVideoUrl(video) : null,
      isVideo: !!video,
    };
  }

  async function resolveStory(snapshot) {
    if (!snapshot) throw new Error('Không phải trang story.');
    const { owner, pk, rendered } = snapshot;
    if (pk) {
      try {
        const item = await mediaInfo(pk);
        return toDownload(item, item, rendered);
      } catch (error) {
        console.warn(SC_TAG, 'story media info:', error);
      }
    }
    const url = snapshot.isVideo ? snapshot.videoUrl : rendered;
    if (!url || url.startsWith('blob:')) throw new Error('Không lấy được link story.');
    return { url, type: snapshot.isVideo ? 'video' : 'image', username: owner, id: pk || 'story', sourceName: filenameFromUrl(url) };
  }

  // ---- Grid tiles (profile, explore, saved): the whole post ----
  async function downloadWholePost(code, route) {
    const id = await findMediaId(code, route);
    if (!id) throw new Error('Could not resolve Instagram media id');
    const parent = await mediaInfo(id);
    for (const item of parent.carousel_media || [parent]) await save(toDownload(item, parent), { skipSaved: true });
  }

  // Overlay buttons for the story viewer and grid tiles.
  // `prepare` runs at click time; its result is handed to `run`, which may
  // wait in the download queue first.
  function makeOverlayButton(icon, title, run, prepare = () => undefined) {
    const button = scButton('overlay', icon, title);
    const stop = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    ['pointerdown', 'mousedown', 'dblclick'].forEach((type) => button.addEventListener(type, stop, true));
    button.addEventListener('click', (e) => {
      stop(e);
      const prepared = prepare();
      scRun(button, () => run(prepared));
    }, true);
    return button;
  }

  // Story button, pinned inside the top-right corner of the story just below
  // its header; falls back to the CSS corner position when no media is shown.
  function placeStoryButton(button) {
    const r = storyMediaEl()?.getBoundingClientRect();
    button.style.left = r ? `${Math.round(r.right - 44)}px` : '';
    button.style.top = r ? `${Math.round(r.top + 92)}px` : '';
    button.style.right = button.style.bottom = r ? 'auto' : '';
  }
  // Ghost mode toggle, under the story download button. The choice is kept,
  // so once on, the first story opened next time is not reported either.
  const GHOST_TITLES = {
    on: 'Ẩn danh: BẬT — chủ story không thấy bạn đã xem (bấm để tắt)',
    off: 'Ẩn danh: TẮT — bấm để xem story mà không hiện tên trong danh sách người xem',
  };
  function paintGhostButton(button) {
    scSetIcon(button, ghost ? 'eye-off' : 'eye', ghost ? GHOST_TITLES.on : GHOST_TITLES.off);
    button.toggleAttribute('data-active', ghost);
  }
  function syncGhostButton(storyButton) {
    let button = document.getElementById('sc-ig-ghost');
    if (!storyButton) return void button?.remove();
    if (!button) {
      button = scButton('overlay', 'eye', GHOST_TITLES.off);
      button.id = 'sc-ig-ghost';
      ['pointerdown', 'mousedown', 'dblclick'].forEach((type) =>
        button.addEventListener(type, (e) => (e.preventDefault(), e.stopPropagation()), true));
      button.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ghost = !ghost;
        GM_setValue('ig:ghost', ghost);
        paintGhostButton(button);
      }, true);
      paintGhostButton(button);
      document.body.append(button);
    }
    button.style.left = storyButton.style.left;
    button.style.top = storyButton.style.top ? `${parseInt(storyButton.style.top, 10) + 42}px` : '';
    button.style.right = storyButton.style.right;
    button.style.bottom = storyButton.style.bottom;
  }

  function syncStoryButton() {
    let button = document.getElementById('sc-ig-page-dl');
    if (!location.pathname.startsWith('/stories/')) {
      if (button) clearInterval(button.scTimer), button.remove();
      syncGhostButton(null);
      return;
    }
    if (!button) {
      button = makeOverlayButton('download', 'Tải story này (S)', async (snapshot) => save(await resolveStory(snapshot)), storySnapshot);
      button.id = 'sc-ig-page-dl';
      document.body.append(button);
      // The story viewer animates between items without DOM-wide mutations.
      button.scTimer = setInterval(() => (placeStoryButton(button), syncGhostButton(button)), 500);
    }
    placeStoryButton(button);
    syncGhostButton(button);
  }

  // Profile header: a button on the avatar saves the 1080 px profile picture
  // as <username>_<original CDN file name>.
  const NOT_PROFILES = new Set(['explore', 'direct', 'reels', 'stories', 'accounts', 'p', 'reel', 'tv', 'about', 'legal']);
  const profileUsername = () => {
    const name = (location.pathname.match(/^\/([A-Za-z0-9._]+)\/?(?:$|reels\/|tagged\/|saved\/)/) || [])[1];
    return name && !NOT_PROFILES.has(name.toLowerCase()) ? name : null;
  };
  // ---- Whole profile: posts, reels, tagged, highlights ----
  // Each source is the query Instagram's own profile pages with (the REST
  // feeds web_profile_info and /feed/user/ are gone), sent from scratch:
  // doc id, Relay provided variables and tokens are read from Instagram's
  // modules, so a new doc id after an Instagram update is picked up. The
  // Reels and Tagged queries load with their tab, so a run opens that tab
  // first; the highlights query falls back to a known provided variable.
  // Pages are paced, rate limits back off and a checkpoint/login page stops
  // the run.
  const PAGE_SIZE = 24;
  const QUERIES = {
    posts: {
      name: 'PolarisProfilePostsTabContentQuery_connection',
      root: 'xdt_api__v1__feed__user_timeline_graphql_connection',
    },
    reels: {
      name: 'PolarisProfileReelsTabContentQuery_connection',
      root: 'fetch__XDTUserDict',
      pick: (data) => data.fetch__XDTUserDict?.clips_connection,
      tab: 'reels',
    },
    tagged: {
      name: 'PolarisProfileTaggedTabContentQuery_connection',
      root: 'xdt_api__v1__usertags__user_id__feed_connection',
      tab: 'tagged',
    },
    highlightTray: { name: 'PolarisProfileStoryHighlightsTrayContentQuery', root: 'highlights' },
    highlights: {
      name: 'PolarisStoriesV3HighlightsPageQuery',
      root: 'xdt_api__v1__feed__reels_media__connection',
      // Without it the query answers with empty highlights.
      provided: { __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: false },
    },
  };
  const SOURCE_LABELS = { posts: 'Bài viết', reels: 'Reels', tagged: 'Được gắn thẻ', highlights: 'Highlights' };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const jitter = (ms) => ms * (0.75 + Math.random() * 0.5);
  const pageRequire = (name) => {
    try { return unsafeWindow.require(name); } catch (_) { return null; }
  };
  const stopped = (run) => {
    if (run.stopped) throw new Error('Đã dừng');
  };

  // Opens the profile tab whose query module is missing (it loads with the tab).
  async function ensureQuery(query, username) {
    if (!query.tab || pageRequire(`${query.name}.graphql`)?.params) return;
    const link = [...document.querySelectorAll('a[href]')]
      .find((a) => a.getAttribute('href').toLowerCase() === `/${username.toLowerCase()}/${query.tab}/`);
    if (!link) throw new Error(`Không thấy tab ${query.tab} trên trang profile`);
    link.click();
    for (let t = 0; t < 50 && !pageRequire(`${query.name}.graphql`)?.params; t++) await sleep(200);
  }

  function queryBody(query, variables) {
    const module = pageRequire(`${query.name}.graphql`);
    const docId = module?.params?.id || pageRequire(`${query.name}_instagramRelayOperation`);
    const token = pageRequire('DTSGInitialData')?.token;
    if (!docId || !token) throw new Error('Chưa đọc được truy vấn của Instagram — tải lại trang profile rồi thử lại');
    const provided = { ...(module?.params ? {} : query.provided) };
    for (const [key, provider] of Object.entries(module?.params?.providedVariables || {})) {
      try { provided[key] = typeof provider?.get === 'function' ? provider.get() : provider; } catch (_) {}
    }
    const lsd = pageRequire('LSD')?.token || '';
    return {
      lsd,
      body: new URLSearchParams({
        av: pageRequire('CurrentUserInitialData')?.USER_ID || '0',
        __user: '0', __a: '1', __comet_req: '7',
        fb_dtsg: token,
        jazoest: `2${[...token].reduce((sum, c) => sum + c.charCodeAt(0), 0)}`,
        lsd,
        fb_api_caller_class: 'RelayModern',
        fb_api_req_friendly_name: query.name,
        server_timestamps: 'true',
        variables: JSON.stringify({ ...variables, ...provided }),
        doc_id: String(docId),
      }),
    };
  }

  // One GraphQL answer; retries with backoff on rate limits and bad answers.
  async function runQuery(query, variables, run, attempts = 6) {
    for (let attempt = 0; ; attempt++) {
      stopped(run);
      const { body, lsd } = queryBody(query, variables);
      const res = await withoutDprCookie(() => fetch('/graphql/query', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-csrftoken': (document.cookie.match(/(?:^|; )csrftoken=([^;]+)/) || [])[1] || '',
          'x-ig-app-id': findAppId(),
          'x-fb-friendly-name': query.name,
          'x-fb-lsd': lsd,
          'x-root-field-name': query.root,
        },
        body,
      }));
      if (res.redirected && /\/(challenge|checkpoint|accounts\/login|restriction)/.test(res.url)) {
        throw new Error('Instagram yêu cầu xác minh/đăng nhập lại — đã dừng để giữ an toàn tài khoản');
      }
      let data = null;
      try { data = JSON.parse(await res.text()); } catch (_) {}
      const result = data?.data && (query.pick ? query.pick(data.data) : data.data[query.root]);
      if (result) return result;
      const message = JSON.stringify(data?.errors || data || '').slice(0, 200);
      if (/checkpoint_required|login_required/.test(message)) throw new Error('Instagram yêu cầu xác minh/đăng nhập lại — đã dừng');
      const limited = res.status === 429 || /1675004|rate|limit/i.test(message);
      if (attempt >= attempts - 1) throw new Error(`Instagram không trả dữ liệu (${res.status}${limited ? ', bị giới hạn tốc độ' : ''})`);
      const wait = Math.min(60000, jitter(2000 * 2 ** attempt));
      run.status(`${limited ? 'Bị giới hạn tốc độ' : 'Lỗi tạm thời'} — thử lại sau ${Math.round(wait / 1000)} giây…`);
      await sleep(wait);
    }
  }

  // The nodes of a paged connection, page by page (~2 s apart).
  async function* pagedNodes(query, variablesFor, run, label) {
    let after = null;
    for (let page = 1; ; page++) {
      run.status(`${label}: đang quét trang ${page}…`);
      const connection = await runQuery(query, variablesFor(after), run);
      for (const edge of connection.edges || []) yield edge.node;
      const info = connection.page_info || {};
      if (!info.has_next_page || !info.end_cursor) return;
      after = info.end_cursor;
      await sleep(jitter(2000));
    }
  }

  const userIds = new Map();
  async function userIdOf(username) {
    const key = username.toLowerCase();
    if (userIds.has(key)) return userIds.get(key);
    const html = await (await fetch(`/${encodeURIComponent(username)}/`, { credentials: 'include' })).text();
    const id = (html.match(/"profile_id":"(\d+)"/) || html.match(/"page_id":"profilePage_(\d+)"/) || [])[1];
    if (!id) throw new Error('Không tìm được ID của tài khoản này');
    userIds.set(key, id);
    return id;
  }

  // Downloads of one post: carousel items or the post itself. A node sent
  // without its media (carousel items or video links missing) is fetched
  // again by its id.
  const hasMedia = (item) => item.media_type !== 2 || item.video_dash_manifest || item.video_versions?.length;
  async function postDownloads(node) {
    const build = (post) => (post.carousel_media?.length ? post.carousel_media : [post]).map((item) => toDownload(item, post));
    const items = node.carousel_media?.length ? node.carousel_media : [node];
    const complete = items.every(hasMedia) && (!node.carousel_media_count || items.length >= node.carousel_media_count);
    try {
      if (complete) return build(node);
    } catch (_) {}
    return build(await mediaInfo(String(node.pk || node.id).split('_')[0]));
  }

  // Posts whose files were all saved (with every media type) are remembered
  // by shortcode, so a later run skips them without fetching anything.
  const postDone = (code) => !!(code && GM_getValue(`igpost:${code}`, 0));
  const markPostDone = (code) => code && GM_setValue(`igpost:${code}`, Date.now());

  async function saveFiles(files, options, run) {
    const failedBefore = run.failed;
    for (const media of files) {
      stopped(run);
      if (options.type !== 'all' && media.type !== options.type) continue;
      if (scWasSaved(makeFilename(media))) {
        run.skipped++;
        continue;
      }
      try {
        await scQueue(() => save(media));
        run.saved++;
      } catch (_) {
        run.failed++;
      }
      run.progress();
      await sleep(jitter(250));
    }
    return run.failed === failedBefore;
  }

  // A post-like node (post, reel, tagged post): skip it when known, else save it.
  async function savePost(node, options, run, load = postDownloads) {
    if (postDone(node.code)) {
      run.skipped++;
      return;
    }
    let files;
    try {
      files = await load(node);
    } catch (_) {
      run.failed++;
      return;
    }
    if (await saveFiles(files, options, run) && options.type === 'all') markPostDone(node.code);
  }

  async function downloadSource(source, username, options, run) {
    const label = SOURCE_LABELS[source];
    let count = 0;
    const counted = () => {
      if (options.limit && count >= options.limit) return false;
      count++;
      run.progress = () => run.status(`${label}: ${count}${options.limit ? `/${options.limit}` : ''} · đã tải ${run.saved} file · bỏ qua ${run.skipped} mục đã có`);
      run.progress();
      return true;
    };
    if (source === 'posts') {
      const nodes = pagedNodes(QUERIES.posts, (after) => ({
        after, before: null, first: PAGE_SIZE, last: null, username,
        data: { count: PAGE_SIZE, include_reel_media_seen_timestamp: true, include_relationship_info: true, latest_besties_reel_media: true, latest_reel_media: true },
      }), run, label);
      for await (const node of nodes) {
        stopped(run);
        if (!counted()) return;
        run.seen.add(node.code);
        await savePost(node, options, run);
      }
      return;
    }
    const userId = await userIdOf(username);
    if (source === 'reels' || source === 'tagged') {
      const query = QUERIES[source];
      await ensureQuery(query, username);
      const nodes = pagedNodes(query, (after) => (source === 'reels'
        ? { after, before: null, first: 12, last: null, id: userId, data: { include_feed_video: true, page_size: 12, target_user_id: userId } }
        : { after, before: null, first: 12, last: null, count: 12, user_id: userId }), run, label);
      for await (const node of nodes) {
        stopped(run);
        if (!counted()) return;
        if (source === 'tagged') {
          await savePost(node, options, run);
          continue;
        }
        // Reels come without video links; those not already met among the
        // posts are fetched one by one.
        const reel = node.media || node;
        if (run.seen.has(reel.code)) continue;
        await savePost(reel, options, run, async (item) => {
          const full = await mediaInfo(String(item.pk || item.id).split('_')[0]);
          await sleep(jitter(1500));
          return postDownloads(full);
        });
      }
      return;
    }
    // Highlights: the tray lists them; their stories come three at a time.
    const tray = await runQuery(QUERIES.highlightTray, { user_id: userId }, run);
    const ids = (tray.edges || []).map((edge) => edge.node.id).filter(Boolean);
    for (let i = 0; i < ids.length; i += 3) {
      const chunk = ids.slice(i, i + 3);
      run.status(`${label}: ${Math.min(i + 3, ids.length)}/${ids.length}…`);
      const connection = await runQuery(QUERIES.highlights, { initial_reel_id: chunk[0], reel_ids: chunk, first: chunk.length, last: null }, run);
      for (const { node } of connection.edges || []) {
        count++;
        run.progress = () => run.status(`${label}: ${count}/${ids.length} · đã tải ${run.saved} file · bỏ qua ${run.skipped} mục đã có`);
        const files = [];
        for (const item of node.items || []) {
          try {
            files.push({ ...toDownload(item), username: item.user?.username || username });
          } catch (_) {
            run.failed++;
          }
        }
        await saveFiles(files, options, run);
      }
      await sleep(jitter(2000));
    }
  }

  async function downloadProfile(username, options, run) {
    const startPath = location.pathname;
    run.seen = new Set();
    run.progress = () => {};
    try {
      for (const source of options.sources) await downloadSource(source, username, options, run);
    } finally {
      // Back to the tab the run started on, if it opened Reels/Tagged.
      if (location.pathname !== startPath) document.querySelector(`a[href="${startPath}"]`)?.click();
    }
  }

  // The panel: post limit, media type, start/stop and progress.
  let profilePanel = null;
  function openProfilePanel(username, anchor) {
    profilePanel?.remove();
    const panel = document.createElement('div');
    panel.className = 'sc-ig-profile-panel';
    panel.innerHTML =
      '<div class="sc-ig-pp-title"></div>' +
      '<div class="sc-ig-pp-sources">' +
      Object.entries(SOURCE_LABELS).map(([key, label]) => `<label><input type="checkbox" value="${key}"${key === 'posts' ? ' checked' : ''}> ${label}</label>`).join('') +
      '</div>' +
      '<label title="Áp dụng cho từng mục; Highlights luôn tải hết">Số bài mới nhất <input type="number" min="1" placeholder="tất cả" class="sc-ig-pp-limit"></label>' +
      '<label>Loại <select class="sc-ig-pp-type"><option value="all">Ảnh + video</option><option value="image">Chỉ ảnh</option><option value="video">Chỉ video</option></select></label>' +
      '<div class="sc-ig-pp-row"><button class="sc-ig-pp-start">Bắt đầu</button><button class="sc-ig-pp-close">Đóng</button></div>' +
      '<div class="sc-ig-pp-status">File đã tải trước đó sẽ được bỏ qua.</div>';
    panel.querySelector('.sc-ig-pp-title').textContent = `Tải toàn bộ profile @${username}`;
    const statusLine = panel.querySelector('.sc-ig-pp-status');
    const start = panel.querySelector('.sc-ig-pp-start');
    let run = null;
    const finish = (message) => {
      statusLine.textContent = `${message} — tải ${run.saved} file, bỏ qua ${run.skipped} mục đã có${run.failed ? `, lỗi ${run.failed}` : ''}.`;
      start.textContent = 'Bắt đầu';
      run = null;
    };
    start.addEventListener('click', async () => {
      if (run) return void (run.stopped = true, statusLine.textContent = 'Đang dừng…');
      const limit = parseInt(panel.querySelector('.sc-ig-pp-limit').value, 10) || 0;
      const type = panel.querySelector('.sc-ig-pp-type').value;
      const sources = [...panel.querySelectorAll('.sc-ig-pp-sources input:checked')].map((box) => box.value);
      if (!sources.length) return void (statusLine.textContent = 'Chọn ít nhất một mục để tải.');
      run = { stopped: false, saved: 0, skipped: 0, failed: 0, status: (text) => { statusLine.textContent = text; } };
      start.textContent = 'Dừng';
      const current = run;
      try {
        await downloadProfile(username, { limit, type, sources }, current);
        if (run === current) finish('Xong');
      } catch (err) {
        if (run === current) finish(err.message || String(err));
      }
    });
    panel.querySelector('.sc-ig-pp-close').addEventListener('click', () => {
      if (run) run.stopped = true;
      panel.remove();
      if (profilePanel === panel) profilePanel = null;
    });
    ['pointerdown', 'mousedown', 'click', 'keydown', 'keypress', 'keyup'].forEach((type) => panel.addEventListener(type, (e) => e.stopPropagation()));
    const r = anchor.getBoundingClientRect();
    panel.style.left = `${Math.round(r.left)}px`;
    panel.style.top = `${Math.round(r.bottom + 8)}px`;
    document.body.append(panel);
    profilePanel = panel;
  }

  function profileAllButton(username) {
    const button = scButton('overlay', 'stack', 'Tải toàn bộ bài của profile');
    button.classList.add('sc-ig-profile-all');
    button.dataset.user = username;
    const stop = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    ['pointerdown', 'mousedown', 'dblclick'].forEach((type) => button.addEventListener(type, stop, true));
    button.addEventListener('click', (e) => {
      stop(e);
      openProfilePanel(button.dataset.user, button);
    }, true);
    return button;
  }

  function decorateProfileAvatar() {
    document.querySelectorAll('script[type="application/json"]:not([data-sc-pics])').forEach((script) => {
      script.dataset.scPics = '1';
      rememberProfilePics(script.textContent);
    });
    const username = profileUsername();
    const header = username && document.querySelector('main header, header');
    const avatar = header && [...header.querySelectorAll('img')]
      .filter((img) => img.getBoundingClientRect().width >= 70)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
    if (!avatar) return;
    // The avatar sits in a round overflow:hidden box: hang the button on the
    // box's parent so it is not clipped.
    let clip = avatar.parentElement;
    for (let n = avatar.parentElement, i = 0; n && i < 4; n = n.parentElement, i++) {
      if (getComputedStyle(n).overflow === 'hidden') { clip = n; break; }
    }
    const host = clip.parentElement;
    if (!host) return;
    const existing = host.querySelector(':scope > .sc-ig-avatar');
    if (existing) {
      existing.dataset.user = username;
      const all = host.querySelector(':scope > .sc-ig-profile-all');
      if (all) all.dataset.user = username;
      return;
    }
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.append(profileAllButton(username));
    const button = makeOverlayButton('download', 'Tải ảnh đại diện (HD)', async (user) => {
      const url = profilePics.get(user.toLowerCase());
      if (!url) throw new Error('Chưa có dữ liệu ảnh đại diện — tải lại trang profile rồi thử lại');
      await save({ url, type: 'image', username: user, id: user, sourceName: filenameFromUrl(url) });
    }, () => button.dataset.user);
    button.classList.add('sc-ig-avatar');
    button.dataset.user = username;
    host.append(button);
  }

  function decorateGrid() {
    document.querySelectorAll('a[href]:not([data-sc-grid])').forEach((a) => {
      const match = a.getAttribute('href').match(CODE_RE);
      // Feed posts are articles with a Like button; the Saved grid is wrapped
      // in an article too, but its tiles still get a button.
      if (!match || a.closest('article')?.querySelector(LIKE_SVG)) return void (a.dataset.scGrid = '0');
      const img = a.querySelector('img');
      if (!img) return;
      const r = img.getBoundingClientRect();
      if (r.width < 120 || r.height < 120) return;
      a.dataset.scGrid = '1';
      if (getComputedStyle(a).position === 'static') a.style.position = 'relative';
      const route = match[1] === 'p' ? 'p' : 'reel';
      const button = makeOverlayButton('download', 'Tải cả bài', () => downloadWholePost(match[2], route));
      button.classList.add('sc-ig-grid');
      a.append(button);
    });
  }

  // ---- Inactive following: scan, filter, unfollow ----
  // A button beside "following" on the viewer's own profile opens a table of
  // the accounts they follow with each one's latest post date. The list comes
  // from the friendships API; the latest post from the profile Posts query
  // (first page of 12, as the profile asks: smaller pages can come back
  // empty for some accounts; pinned posts come first and can be older, so
  // the newest on the page counts). Results persist per viewer, so a stopped or
  // reloaded scan resumes, and checks older than a week are redone.
  // Unfollows are slow on purpose (about 45 s apart, at most 50 an hour) and
  // stop at the first refusal from Instagram.
  const FOLLOW_RECHECK = 7 * 864e5;
  const UNFOLLOW_GAP = 45000;
  const UNFOLLOW_PER_HOUR = 50;
  const MONTH = 30.44 * 864e5;
  // The ds_user_id cookie; CurrentUserInitialData.USER_ID can read "0".
  const viewerId = () => {
    const id = (document.cookie.match(/(?:^|; )ds_user_id=(\d+)/) || [])[1] || pageRequire('CurrentUserInitialData')?.USER_ID;
    return id && id !== '0' ? id : null;
  };
  const followKey = () => `igfollow:${viewerId()}`;
  const loadFollowing = () => GM_getValue(followKey(), null) || { users: {}, order: [] };
  const storeFollowing = (state) => GM_setValue(followKey(), state);
  const keptIds = () => new Set(GM_getValue('igfollow:keep', []));
  const apiHeaders = () => ({
    'x-ig-app-id': findAppId(),
    'x-csrftoken': (document.cookie.match(/(?:^|; )csrftoken=([^;]+)/) || [])[1] || '',
    'x-requested-with': 'XMLHttpRequest',
  });

  // A REST call with backoff on 429; a checkpoint/login answer stops the run.
  async function apiJson(path, run, init = {}) {
    for (let attempt = 0; ; attempt++) {
      stopped(run);
      const res = await fetch(path, { credentials: 'include', ...init, headers: { ...apiHeaders(), ...init.headers } });
      if (res.redirected && /\/(challenge|checkpoint|accounts\/login)/.test(res.url)) {
        throw new Error('Instagram yêu cầu xác minh/đăng nhập lại — đã dừng để giữ an toàn tài khoản');
      }
      let data = null;
      try { data = await res.json(); } catch (_) {}
      if (/checkpoint_required|login_required|challenge_required/.test(data?.message || '')) {
        throw new Error('Instagram yêu cầu xác minh/đăng nhập lại — đã dừng');
      }
      if (res.ok && data?.status !== 'fail') return data;
      if (init.method === 'POST' || res.status !== 429 || attempt >= 4) {
        const reason = data?.feedback_title || data?.feedback_message || data?.message || `HTTP ${res.status}`;
        throw new Error(`Instagram từ chối: ${reason}`);
      }
      const wait = Math.min(120000, jitter(15000 * 2 ** attempt));
      run.status(`Bị giới hạn tốc độ — thử lại sau ${Math.round(wait / 1000)} giây…`);
      await sleep(wait);
    }
  }

  async function scanFollowingList(state, run) {
    const me = viewerId();
    if (!me) throw new Error('Chưa đọc được tài khoản đang đăng nhập — tải lại trang');
    const order = [];
    let maxId = '';
    for (;;) {
      const query = new URLSearchParams({ count: '50', ...(maxId ? { max_id: maxId } : {}) });
      const page = await apiJson(`/api/v1/friendships/${me}/following/?${query}`, run);
      for (const u of page.users || []) {
        const id = String(u.pk || u.id);
        order.push(id);
        state.users[id] = {
          ...state.users[id],
          id,
          username: u.username,
          fullName: u.full_name || '',
          pic: u.profile_pic_url || '',
          isPrivate: !!u.is_private,
          isVerified: !!u.is_verified,
          isFavorite: !!u.is_favorite,
        };
        delete state.users[id].unfollowed;
      }
      run.status(`Đang lấy danh sách following: ${order.length} tài khoản…`);
      maxId = page.next_max_id || '';
      if (!maxId) break;
      await sleep(jitter(2000));
    }
    if (!order.length) throw new Error('Instagram trả danh sách following rỗng — tải lại trang rồi thử lại');
    // A full list replaces the old one: accounts no longer followed drop out.
    const listed = new Set(order);
    for (const id of Object.keys(state.users)) if (!listed.has(id)) delete state.users[id];
    state.order = order;
    state.listedAt = Date.now();
    storeFollowing(state);
  }

  async function scanActivity(state, run) {
    const todo = state.order.filter((id) => {
      const u = state.users[id];
      // Results from before the page size fix (v2) may be wrong: redo them.
      const stale = !u?.checked || Date.now() - u.checked >= FOLLOW_RECHECK || u.v !== 2;
      return u && !u.unfollowed && stale;
    });
    let failedInRow = 0;
    for (const [i, id] of todo.entries()) {
      stopped(run);
      const user = state.users[id];
      run.status(`Kiểm tra bài mới nhất: ${i + 1}/${todo.length} · @${user.username}`);
      try {
        const connection = await runQuery(QUERIES.posts, {
          after: null, before: null, first: 12, last: null, username: user.username,
          data: { count: 12, include_reel_media_seen_timestamp: true, include_relationship_info: true, latest_besties_reel_media: true, latest_reel_media: true },
        }, run, 3);
        const nodes = (connection.edges || []).map((edge) => edge.node).filter((node) => node?.taken_at);
        const times = nodes.map((node) => node.taken_at);
        // A page that still has more but holds no posts, or only pinned ones
        // (often old), does not show the latest post: retry on a later scan.
        if (connection.page_info?.has_next_page && !nodes.some((node) => !node.timeline_pinned_user_ids?.length)) {
          throw new Error('Instagram trả trang bài thiếu');
        }
        user.last = times.length ? Math.max(...times) * 1000 : 0;
        user.checked = Date.now();
        user.v = 2;
        delete user.error;
        failedInRow = 0;
      } catch (err) {
        if (run.stopped || /xác minh|đăng nhập/.test(err.message)) throw err;
        user.error = err.message;
        if (++failedInRow >= 5) throw new Error('5 tài khoản lỗi liên tiếp — đã dừng, thử lại sau');
      }
      storeFollowing(state);
      run.render();
      await sleep(jitter(3000));
    }
  }

  // Waits with a countdown in the status line; a stop ends the wait.
  async function countdown(ms, run, label) {
    for (let end = Date.now() + ms; Date.now() < end; ) {
      stopped(run);
      run.status(`${label} ${Math.ceil((end - Date.now()) / 1000)} giây…`);
      await sleep(1000);
    }
  }

  async function unfollowAccounts(state, ids, run) {
    for (const [i, id] of ids.entries()) {
      stopped(run);
      const user = state.users[id];
      const recent = GM_getValue('igunfollow:log', []).filter((time) => Date.now() - time < 3600000);
      if (recent.length >= UNFOLLOW_PER_HOUR) {
        await countdown(recent[0] + 3600000 - Date.now() + 5000, run, `Đã đủ ${UNFOLLOW_PER_HOUR} unfollow trong 1 giờ — tiếp tục sau`);
      }
      run.status(`Unfollow ${i + 1}/${ids.length}: @${user.username}…`);
      await apiJson(`/api/v1/friendships/destroy/${id}/`, run, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ user_id: id }),
      });
      user.unfollowed = Date.now();
      storeFollowing(state);
      GM_setValue('igunfollow:log', [...recent, Date.now()]);
      run.done++;
      run.render();
      if (i < ids.length - 1) await countdown(jitter(UNFOLLOW_GAP), run, `Đã unfollow @${user.username}. Tài khoản tiếp theo sau`);
    }
  }

  const monthsAgo = (time) => Math.floor((Date.now() - time) / MONTH);
  function activityText(user) {
    if (user.unfollowed) return 'Đã unfollow';
    if (user.error) return 'Lỗi — sẽ thử lại';
    if (!user.checked) return 'Chưa quét';
    if (!user.last) return 'Chưa có bài';
    const months = monthsAgo(user.last);
    return `${new Date(user.last).toLocaleDateString('vi-VN')} (${months ? `${months} tháng trước` : 'trong tháng'})`;
  }

  function followingCsv(rows, kept) {
    const cell = (value) => {
      let s = String(value ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replaceAll('"', '""')}"`;
    };
    const head = ['username', 'full_name', 'last_post', 'months_since_post', 'private', 'verified', 'favorite', 'kept', 'unfollowed'];
    const lines = rows.map((u) => [
      u.username, u.fullName, u.last ? new Date(u.last).toISOString().slice(0, 10) : '', u.last ? monthsAgo(u.last) : '',
      u.isPrivate, u.isVerified, u.isFavorite, kept.has(u.id), u.unfollowed ? new Date(u.unfollowed).toISOString() : '',
    ].map(cell).join(','));
    const url = URL.createObjectURL(new Blob(['﻿', [head.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `instagram-following-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  let followingFilter = null;
  function openFollowingFilter() {
    if (followingFilter) return;
    const state = loadFollowing();
    const selected = new Set();
    let run = null;
    const overlay = document.createElement('div');
    overlay.className = 'sc-igf';
    overlay.innerHTML =
      '<div class="sc-igf-box">' +
      '<div class="sc-igf-head"><b>Lọc following không hoạt động</b><button class="sc-igf-close" title="Đóng">✕</button></div>' +
      '<div class="sc-igf-bar">' +
      '<button class="sc-igf-scan sc-igf-primary">Quét</button>' +
      '<label>Không đăng bài trong <input type="number" min="1" value="12" class="sc-igf-months"> tháng</label>' +
      '<label><input type="checkbox" class="sc-igf-empty" checked> Tính cả tài khoản chưa có bài</label>' +
      '<label><input type="checkbox" class="sc-igf-verified"> Bỏ qua tick xanh</label>' +
      '<label><input type="checkbox" class="sc-igf-fav" checked> Bỏ qua Favorites</label>' +
      '<label><input type="checkbox" class="sc-igf-showkept"> Hiện tài khoản đã giữ lại</label>' +
      '</div>' +
      '<div class="sc-igf-status"></div>' +
      '<div class="sc-igf-list"><table><thead><tr><th><input type="checkbox" class="sc-igf-all" title="Chọn tất cả"></th><th></th><th>Tài khoản</th><th>Bài mới nhất</th><th></th><th></th></tr></thead><tbody></tbody></table></div>' +
      '<div class="sc-igf-foot"><span class="sc-igf-count"></span><button class="sc-igf-csv">Export CSV</button><button class="sc-igf-unfollow sc-igf-danger">Unfollow đã chọn</button></div>' +
      '</div>';
    const $ = (selector) => overlay.querySelector(selector);
    const statusLine = $('.sc-igf-status');
    const setStatus = (text) => { statusLine.textContent = text; };
    const scanButton = $('.sc-igf-scan');
    const unfollowButton = $('.sc-igf-unfollow');

    const filters = () => ({
      cutoff: Date.now() - (parseInt($('.sc-igf-months').value, 10) || 12) * MONTH,
      empty: $('.sc-igf-empty').checked,
      verified: $('.sc-igf-verified').checked,
      fav: $('.sc-igf-fav').checked,
      showKept: $('.sc-igf-showkept').checked,
    });
    // Inactive accounts by the current filters, oldest post first; accounts
    // unfollowed in this table stay listed, greyed out.
    function matches() {
      const f = filters();
      const kept = keptIds();
      return state.order.map((id) => state.users[id]).filter((u) => {
        if (!u) return false;
        if (u.unfollowed) return true;
        if (!u.checked || u.error) return false;
        if (u.last ? u.last >= f.cutoff : !f.empty) return false;
        if ((f.verified && u.isVerified) || (f.fav && u.isFavorite)) return false;
        return f.showKept || !kept.has(u.id);
      }).sort((a, b) => !!a.unfollowed - !!b.unfollowed || (a.last || 0) - (b.last || 0));
    }

    function render() {
      const kept = keptIds();
      const rows = matches();
      const live = new Set(rows.filter((u) => !u.unfollowed).map((u) => u.id));
      for (const id of selected) if (!live.has(id)) selected.delete(id);
      const body = $('tbody');
      body.replaceChildren(...rows.map((u) => {
        const tr = document.createElement('tr');
        if (u.unfollowed) tr.className = 'sc-igf-gone';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selected.has(u.id);
        box.disabled = !!u.unfollowed;
        box.addEventListener('change', () => {
          box.checked ? selected.add(u.id) : selected.delete(u.id);
          counts();
        });
        const pic = document.createElement('img');
        pic.src = u.pic;
        pic.loading = 'lazy';
        const who = document.createElement('div');
        const link = document.createElement('a');
        link.href = `/${u.username}/`;
        link.target = '_blank';
        link.textContent = `@${u.username}`;
        const name = document.createElement('small');
        name.textContent = u.fullName;
        who.append(link, name);
        const tags = [u.isPrivate && 'Private', u.isVerified && 'Tick xanh', u.isFavorite && 'Favorite', kept.has(u.id) && 'Giữ lại'].filter(Boolean).join(' · ');
        const keep = document.createElement('button');
        keep.className = 'sc-igf-keep';
        keep.textContent = kept.has(u.id) ? 'Bỏ giữ' : 'Giữ lại';
        keep.title = 'Tài khoản giữ lại sẽ không hiện trong danh sách lọc';
        keep.hidden = !!u.unfollowed;
        keep.addEventListener('click', () => {
          const next = keptIds();
          next.has(u.id) ? next.delete(u.id) : next.add(u.id);
          GM_setValue('igfollow:keep', [...next]);
          render();
        });
        const cells = [box, pic, who, activityText(u), tags, keep].map((content) => {
          const td = document.createElement('td');
          td.append(content);
          return td;
        });
        tr.append(...cells);
        return tr;
      }));
      $('.sc-igf-all').checked = live.size > 0 && selected.size === live.size;
      counts();
    }
    function counts() {
      const users = state.order.map((id) => state.users[id]).filter(Boolean);
      const checked = users.filter((u) => u.checked && !u.error).length;
      const inactive = matches().filter((u) => !u.unfollowed).length;
      $('.sc-igf-count').textContent = state.order.length
        ? `Đã quét ${checked}/${users.length} · ${inactive} không hoạt động · chọn ${selected.size}`
        : 'Chưa có dữ liệu — bấm Quét.';
      unfollowButton.textContent = run?.kind === 'unfollow' ? 'Dừng' : `Unfollow đã chọn (${selected.size})`;
    }

    // One job at a time; its button turns into Stop while it runs.
    async function start(kind, job) {
      if (run) {
        if (run.kind === kind) {
          run.stopped = true;
          setStatus('Đang dừng…');
        }
        return;
      }
      run = { kind, stopped: false, done: 0, status: setStatus, render };
      const button = kind === 'scan' ? scanButton : unfollowButton;
      const current = run;
      button.textContent = 'Dừng';
      try {
        setStatus(await job(current));
      } catch (err) {
        setStatus(err.message || String(err));
      } finally {
        run = null;
        scanButton.textContent = 'Quét';
        render();
      }
    }

    scanButton.addEventListener('click', () => start('scan', async (current) => {
      await scanFollowingList(state, current);
      render();
      await scanActivity(state, current);
      return `Xong — đã quét ${state.order.length} tài khoản. Kết quả được lưu; lần quét sau chỉ kiểm tra lại tài khoản quá 7 ngày.`;
    }));
    unfollowButton.addEventListener('click', () => {
      if (run?.kind === 'unfollow') return void start('unfollow');
      if (run) return;
      const ids = matches().filter((u) => selected.has(u.id) && !u.unfollowed).map((u) => u.id);
      if (!ids.length) return void setStatus('Chọn ít nhất một tài khoản.');
      const minutes = Math.ceil((ids.length * UNFOLLOW_GAP) / 60000);
      if (!confirm(`Unfollow ${ids.length} tài khoản?\n\nMỗi tài khoản cách nhau khoảng 45 giây, tối đa ${UNFOLLOW_PER_HOUR}/giờ (ít nhất ~${minutes} phút). Giữ tab này mở; bấm Dừng để ngừng bất cứ lúc nào.`)) return;
      start('unfollow', async (current) => {
        await unfollowAccounts(state, ids, current);
        return `Xong — đã unfollow ${current.done} tài khoản.`;
      });
    });
    $('.sc-igf-all').addEventListener('change', (e) => {
      for (const u of matches()) if (!u.unfollowed) e.target.checked ? selected.add(u.id) : selected.delete(u.id);
      render();
    });
    overlay.querySelectorAll('.sc-igf-bar input').forEach((input) => input.addEventListener('input', render));
    $('.sc-igf-csv').addEventListener('click', () => {
      const rows = state.order.map((id) => state.users[id]).filter(Boolean);
      if (!rows.length) return void setStatus('Chưa có dữ liệu để export.');
      followingCsv(rows, keptIds());
    });
    const close = () => {
      if (run) run.stopped = true;
      overlay.remove();
      followingFilter = null;
    };
    $('.sc-igf-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay && !run) close(); });
    ['pointerdown', 'mousedown', 'click', 'keydown', 'keypress', 'keyup', 'wheel'].forEach((type) => overlay.addEventListener(type, (e) => e.stopPropagation()));
    setStatus(state.listedAt
      ? `Dữ liệu từ ${new Date(state.listedAt).toLocaleString('vi-VN')}. Bấm Quét để cập nhật và quét tiếp phần còn thiếu.`
      : 'Bấm Quét: lấy danh sách following rồi kiểm tra bài mới nhất của từng tài khoản (~3 giây/tài khoản).');
    document.body.append(overlay);
    followingFilter = overlay;
    render();
  }

  // Own profile only: Instagram shows "Edit profile" there.
  function decorateFollowingLink() {
    const username = profileUsername();
    if (!username || !document.querySelector('a[href="/accounts/edit/"]')) return;
    // The "N following" link: older pages link /<user>/following/, current
    // ones href="#" with the count as text.
    const path = `/${username.toLowerCase()}/following/`;
    const link = [...document.querySelectorAll('header a')].find((a) =>
      (a.getAttribute('href') || '').toLowerCase() === path || /^[\d.,\s]+[KkMm]?\s*(following|đang theo dõi)$/i.test(a.textContent.trim()));
    if (!link || link.parentElement.querySelector('.sc-ig-unfollow')) return;
    const button = scButton('inline', 'user-minus', 'Lọc following không hoạt động', { small: true });
    button.classList.add('sc-ig-unfollow');
    button.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFollowingFilter();
    }, true);
    link.after(button);
  }

  // ---- Hotkeys ----
  // A / D move the carousel; S downloads the open story or the targeted post,
  // Shift+S the whole post.
  // Vietnamese input methods: keys are read by physical key (event.code), which
  // covers IMEs that report "Process". Unikey (Telex) instead swallows a key
  // that completes a transform (aa → â, dd → đ, a+s → á, ss → "as" undo) and
  // types Backspace + the result, so those characters are mapped back to the
  // key that produced them, and a burst is coalesced so only its last key acts.
  function hotkeyOf(event) {
    const byCode = { KeyA: 'a', KeyD: 'd', KeyS: 's' }[event.code];
    if (byCode) return byCode;
    if (!event.key || event.key.length !== 1) return null;
    const char = event.key.toLowerCase();
    if (char === 'đ') return 'd';
    const [base, ...marks] = char.normalize('NFD');
    if (marks.includes('́')) return 's'; // sắc: the S key
    if (marks.length && marks.join('') !== '̂') return null; // other tones / breve
    return ['a', 'd', 's'].includes(base) ? base : null;
  }

  function hotkeyAction(key, shift) {
    if (key === 's') {
      const story = location.pathname.startsWith('/stories/') && document.getElementById('sc-ig-page-dl');
      if (story) return () => story.click();
      const target = nearestVisibleButton();
      const button = shift ? target?.parentElement?.querySelector(`.${CLASS}[data-kind="all"]`) : target;
      return button && (() => startDownload(button));
    }
    const control = findCarouselControl(key === 'a' ? 'left' : 'right');
    return control && (() => control.click());
  }

  let pendingHotkey = 0;
  function interceptHotkeys(event) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.repeat || scIsTyping(event.target)) return;
    const key = hotkeyOf(event);
    if (!key) return;
    // An uppercase character only means Shift when Caps Lock is off.
    const shift = event.shiftKey || (event.key.length === 1 && event.key !== event.key.toLowerCase() && !event.getModifierState?.('CapsLock'));
    const action = hotkeyAction(key, shift);
    if (!action) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // keyup is only suppressed: Instagram may bind Save to another event.
    if (event.type === 'keyup') return;
    clearTimeout(pendingHotkey);
    pendingHotkey = setTimeout(action, 40);
  }

  ['keydown', 'keypress', 'keyup'].forEach((type) => {
    window.addEventListener(type, interceptHotkeys, true);
  });
  window.addEventListener('scroll', refreshHotkeyIndicator, { passive: true });
  window.addEventListener('resize', refreshHotkeyIndicator, { passive: true });

  // Look comes from the shared kit; only placement is set here.
  GM_addStyle(
    '.sc-ov.sc-ig-grid{left:8px;top:8px}.sc-ov.sc-ig-avatar{right:0;bottom:0}.sc-ov.sc-ig-profile-all{left:0;bottom:0}' +
      '.sc-ig-profile-panel{position:fixed;z-index:2147483646;width:260px;padding:12px;border-radius:12px;background:#1c1c1e;color:#f2f2f2;border:1px solid rgba(255,255,255,.12);box-shadow:0 8px 24px rgba(0,0,0,.4);font:13px/1.4 system-ui,sans-serif;display:flex;flex-direction:column;gap:8px}' +
      '.sc-ig-profile-panel label{display:flex;justify-content:space-between;align-items:center;gap:8px}' +
      '.sc-ig-profile-panel input,.sc-ig-profile-panel select{width:110px;padding:4px 6px;border-radius:6px;border:1px solid rgba(255,255,255,.2);background:#2c2c2e;color:inherit;font:inherit}' +
      '.sc-ig-pp-sources{display:grid;grid-template-columns:1fr 1fr;gap:4px}.sc-ig-pp-sources label{justify-content:flex-start;gap:6px;cursor:pointer}.sc-ig-profile-panel .sc-ig-pp-sources input{width:auto}' +
      '.sc-ig-pp-title{font-weight:600}.sc-ig-pp-row{display:flex;gap:8px}.sc-ig-pp-row button{flex:1;padding:6px;border:0;border-radius:8px;cursor:pointer;font:inherit;font-weight:600;background:#3a3a3c;color:inherit}' +
      `.sc-ig-pp-row .sc-ig-pp-start{background:${SC_ACCENT};color:#fff}.sc-ig-pp-status{color:#aeaeb2;white-space:pre-wrap}` +
      '#sc-ig-page-dl{position:fixed;right:74px;bottom:22px;z-index:2147483646}' +
      '.sc-in.sc-ig-unfollow{vertical-align:middle;margin-left:4px!important}' +
      '.sc-igf{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font:13px/1.4 system-ui,sans-serif}' +
      '.sc-igf-box{width:min(860px,94vw);height:min(760px,90vh);display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:14px;background:#1c1c1e;color:#f2f2f2;border:1px solid rgba(255,255,255,.12);box-shadow:0 12px 40px rgba(0,0,0,.5)}' +
      '.sc-igf-head{display:flex;justify-content:space-between;align-items:center;font-size:15px}' +
      '.sc-igf button{padding:6px 12px;border:0;border-radius:8px;cursor:pointer;font:inherit;font-weight:600;background:#3a3a3c;color:inherit}' +
      `.sc-igf .sc-igf-primary{background:${SC_ACCENT};color:#fff}.sc-igf .sc-igf-danger{background:#b4232f;color:#fff}.sc-igf .sc-igf-close{background:none;padding:4px 8px}` +
      '.sc-igf-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px}.sc-igf-bar label{display:flex;align-items:center;gap:6px;cursor:pointer}' +
      '.sc-igf-months{width:56px;padding:4px 6px;border-radius:6px;border:1px solid rgba(255,255,255,.2);background:#2c2c2e;color:inherit;font:inherit}' +
      '.sc-igf-status{color:#aeaeb2;min-height:18px}' +
      '.sc-igf-list{flex:1;overflow:auto;border:1px solid rgba(255,255,255,.08);border-radius:10px}' +
      '.sc-igf table{width:100%;border-collapse:collapse}.sc-igf th{position:sticky;top:0;background:#2c2c2e;text-align:left;font-weight:600;padding:6px 8px}' +
      '.sc-igf td{padding:5px 8px;border-top:1px solid rgba(255,255,255,.06);vertical-align:middle}.sc-igf td img{width:32px;height:32px;border-radius:50%;display:block}' +
      '.sc-igf td a{color:inherit;font-weight:600;text-decoration:none}.sc-igf td small{display:block;color:#8e8e93}.sc-igf td:nth-child(5){color:#8e8e93}' +
      '.sc-igf .sc-igf-keep{padding:3px 8px;font-weight:500}.sc-igf-gone{opacity:.45}' +
      '.sc-igf-foot{display:flex;align-items:center;gap:8px}.sc-igf-count{flex:1;color:#aeaeb2}' +
      `#sc-ig-ghost{position:fixed;right:74px;bottom:64px;z-index:2147483646}#sc-ig-ghost[data-active]{background:${SC_ACCENT}!important;border-color:${SC_ACCENT}!important}`,
  );

  scWatchDom(() => {
    unlockImageMenus();
    scanPosts();
    scanReels();
    syncStoryButton();
    decorateProfileAvatar();
    decorateFollowingLink();
    decorateGrid();
    refreshHotkeyIndicator();
  });
})();
