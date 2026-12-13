// ==UserScript==
// @name         Social All-in-One
// @namespace    github.com/CountlessSkies/ultimate-social-extension
// @version      2026.12.13.2307
// @description  Media download and quick save for Facebook, Instagram, Threads, TikTok and YouTube.
// @match        https://*.facebook.com/*
// @match        https://*.instagram.com/*
// @match        https://*.threads.net/*
// @match        https://*.threads.com/*
// @match        https://*.tiktok.com/*
// @match        https://*.youtube.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      instagram.com
// @connect      i.instagram.com
// @connect      threads.net
// @connect      threads.com
// @connect      cdninstagram.com
// @connect      fbcdn.net
// @connect      tiktok.com
// @connect      tiktokcdn.com
// @updateURL    https://raw.githubusercontent.com/CountlessSkies/ultimate-social-extension/main/dist/social-all-in-one.meta.js
// @downloadURL  https://raw.githubusercontent.com/CountlessSkies/ultimate-social-extension/main/dist/social-all-in-one.user.js
// ==/UserScript==

// Helpers shared by every module. They are top-level `var`/function
// declarations so the files after this one see them both in the built bundle
// (one script) and when the local loader @requires each src/ file separately.

var SC_TAG = "[Social All-in-One]";

// One MutationObserver for every module. It throttles instead of debouncing:
// pages with a playing video mutate continuously, and a debounce that restarts
// on every mutation would never fire there.
var scWatchDom = (() => {
  const callbacks = [];
  let timer = 0;
  let last = 0;
  const run = () => {
    timer = 0;
    if (!document.body) return;
    last = Date.now();
    for (const fn of callbacks) {
      try {
        fn();
      } catch (err) {
        console.error(SC_TAG, err);
      }
    }
  };
  const schedule = () => {
    if (!timer) timer = setTimeout(run, Math.max(0, 400 - (Date.now() - last)));
  };
  const start = () => {
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    schedule();
  };
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
  return (fn) => {
    callbacks.push(fn);
    schedule();
  };
})();

var scSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls `find` until it returns something truthy, or resolves null on timeout.
async function scWaitFor(find, { timeout = 3000, interval = 150 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() >= end) return null;
    await scSleep(interval);
  }
}

var scIsVisible = (el) => !!el && el.getClientRects().length > 0;
var scText = (el) => (el.textContent || "").trim().replace(/\s+/g, " ").toLowerCase();
var scIsTyping = (t) =>
  t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || !!(t && t.isContentEditable);

// Downloads `url` under `name`. The bytes are fetched first and saved through a
// Blob URL so `a.download` decides the file name (GM_download and the browser
// may ignore a name given for a cross-origin URL). GM_xmlhttpRequest covers
// CDNs that do not send CORS headers. `referer` is for CDNs that answer 403
// unless the request carries the site's cookies and Referer (TikTok videos):
// fetch then sends cookies, and GM_xmlhttpRequest sends that Referer.
async function scFetchBlob(url, { referer } = {}) {
  try {
    const res = await fetch(url, referer ? { credentials: "include" } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (blob.size) return blob;
  } catch {
    // fall through to GM_xmlhttpRequest
  }
  return new Promise((resolve, reject) =>
    GM_xmlhttpRequest({
      method: "GET",
      url,
      headers: referer ? { Referer: referer } : undefined,
      responseType: "blob",
      onload: (r) =>
        r.status >= 200 && r.status < 300 && r.response && r.response.size
          ? resolve(r.response)
          : reject(new Error(`Media request: ${r.status}`)),
      onerror: () => reject(new Error("Media request failed")),
      ontimeout: () => reject(new Error("Media request timed out")),
    }),
  );
}
// ---- Download history ----
// Every saved file name is remembered in GM storage (one key per name). Our
// names are stable per media (<prefix><user>_<media id or CDN name>), so a
// known name means the file was downloaded before. Jobs that save several
// files (whole post, photo set) pass `skipSaved` and skip those; a click on
// one item always downloads. scRun reports the skip count of its job (jobs
// run one at a time in the queue, so one counter is enough).
var scSkipped = 0;
var scHistoryKey = (name) => `dl:${String(name).toLowerCase()}`;
var scWasSaved = (name) => !!GM_getValue(scHistoryKey(name), 0);
var scMarkSaved = (name) => GM_setValue(scHistoryKey(name), Date.now());
// True when the file should be skipped (and counts it).
function scSkipIfSaved(name, skipSaved) {
  if (!skipSaved || !scWasSaved(name)) return false;
  scSkipped++;
  return true;
}

// Returns false when skipped by `skipSaved`.
async function scSaveUrl(url, name, options = {}) {
  if (scSkipIfSaved(name, options.skipSaved)) return false;
  const blobUrl = URL.createObjectURL(await scFetchBlob(url, options));
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = name;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  // Large videos need time before the Blob URL can be released.
  setTimeout(() => URL.revokeObjectURL(blobUrl), 6e4);
  scMarkSaved(name);
  return true;
}

// ---- Button design kit ----
// Two button styles, one icon set, one accent and four shared states:
// - "overlay" (.sc-ov): round dark button laid over media (grid tiles, stories,
//   Threads images, Saved-page unsave).
// - "inline" (.sc-in): borderless icon next to the site's own controls (feed
//   action row, post "..." menu); it takes the site's icon colour.
// States: idle, loading (spinner), done (green check), error (red x; the
// reason is in the tooltip).
var SC_ACCENT = "#635bff";
var SC_ICONS = {
  download: '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2"/><path d="M7 11l5 5l5 -5"/><path d="M12 4l0 12"/>',
  stack: '<path d="M12 4l-8 4l8 4l8 -4l-8 -4"/><path d="M4 12l8 4l8 -4"/><path d="M4 16l8 4l8 -4"/>',
  bookmark: '<path d="M18 7v14l-6 -4l-6 4v-14a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4z"/>',
  "bookmark-off":
    '<path d="M7.708 3.721a3.982 3.982 0 0 1 2.292 -.721h4a4 4 0 0 1 4 4v7m0 4v3l-6 -4l-6 4v-14c0 -.308 .035 -.609 .1 -.897"/><path d="M3 3l18 18"/>',
  check: '<path d="M5 12l5 5l10 -10"/>',
  x: '<path d="M18 6l-12 12"/><path d="M6 6l12 12"/>',
  loader: '<path d="M12 3a9 9 0 1 0 9 9"/>',
  "user-minus":
    '<path d="M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0"/><path d="M6 21v-2a4 4 0 0 1 4 -4h4c.348 0 .686 .045 1.008 .128"/><path d="M16 19h6"/>',
  eye: '<path d="M10 12a2 2 0 1 0 4 0a2 2 0 0 0 -4 0"/><path d="M21 12c-2.4 4 -5.4 6 -9 6c-3.6 0 -6.6 -2 -9 -6c2.4 -4 5.4 -6 9 -6c3.6 0 6.6 2 9 6"/>',
  "eye-off":
    '<path d="M10.585 10.587a2 2 0 0 0 2.829 2.828"/><path d="M16.681 16.673a8.717 8.717 0 0 1 -4.681 1.327c-3.6 0 -6.6 -2 -9 -6c1.272 -2.12 2.712 -3.678 4.32 -4.674m2.86 -1.146a9.055 9.055 0 0 1 1.82 -.18c3.6 0 6.6 2 9 6c-.666 1.11 -1.379 2.067 -2.138 2.87"/><path d="M3 3l18 18"/>',
};
// "<name>-filled" draws the same outline filled (e.g. a saved bookmark).
// Built with DOM calls, not an HTML string: YouTube enforces Trusted Types,
// which rejects innerHTML strings.
var scIcon = (name) => {
  const filled = name.endsWith("-filled");
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  const attrs = {
    class: "sc-icon",
    viewBox: "0 0 24 24",
    fill: filled ? "currentColor" : "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  };
  for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
  for (const [, d] of SC_ICONS[filled ? name.slice(0, -7) : name].matchAll(/<path d="([^"]+)"\/>/g)) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
};

// `style` is "overlay" or "inline"; `small` makes an inline button match 20px
// site icons (Facebook, Threads) instead of 24px ones (Instagram).
function scButton(style, icon, title, { small = false } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = style === "overlay" ? "sc-ov" : small ? "sc-in sc-sm" : "sc-in";
  button.dataset.icon = icon;
  button.dataset.label = title;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.replaceChildren(scIcon(icon));
  return button;
}

// Changes the icon a button shows when idle (e.g. bookmark -> filled bookmark).
function scSetIcon(button, icon, title) {
  button.dataset.icon = icon;
  if (title) button.dataset.label = title;
  if (!button.dataset.state) scSetState(button, "idle");
}

const scResetTimers = new WeakMap();
function scSetState(button, state, message) {
  clearTimeout(scResetTimers.get(button));
  if (state === "idle") {
    delete button.dataset.state;
    button.replaceChildren(scIcon(button.dataset.icon));
    button.title = button.dataset.label;
    return;
  }
  button.dataset.state = state;
  button.replaceChildren(scIcon({ loading: "loader", done: "check", error: "x" }[state]));
  button.title = message || { loading: "Đang tải…", done: "Xong", error: "Có lỗi" }[state];
  if (state !== "loading")
    scResetTimers.set(button, setTimeout(() => scSetState(button, "idle"), state === "error" ? 6000 : 1800));
}

// Downloads run one job at a time in click order, so several carousels clicked
// in a row land as A1 A2 A3 B1 B2 instead of interleaving.
var scQueueTail = Promise.resolve();
function scQueue(job) {
  const run = scQueueTail.then(job);
  scQueueTail = run.catch(() => {});
  return run;
}

// Runs `job` with loading / done / error feedback; clicks while busy are
// ignored. Jobs wait in the download queue unless `queue` is false (quick
// save/unsave, which should not wait behind downloads).
async function scRun(button, job, { queue = true } = {}) {
  if (button.dataset.state === "loading") return;
  scSetState(button, "loading");
  const counted = async () => {
    scSkipped = 0;
    await job();
    return scSkipped;
  };
  try {
    // Unqueued jobs (quick save) save no files and must not reset the
    // counter of the download running in the queue.
    const skipped = queue ? await scQueue(counted) : (await job(), 0);
    scSetState(button, "done", skipped ? `Xong — bỏ qua ${skipped} file đã tải trước đó` : undefined);
  } catch (err) {
    scSetState(button, "error", `Lỗi: ${err instanceof Error ? err.message : String(err)}`);
    console.error(SC_TAG, err);
  }
}

GM_addStyle(`
.sc-ov,.sc-in{box-sizing:border-box!important;margin:0!important;padding:0!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;cursor:pointer!important;line-height:0!important;font:inherit!important;transition:background-color .15s ease,color .15s ease,transform .15s ease!important}
.sc-ov{position:absolute;z-index:2147483645;width:32px!important;height:32px!important;border:1px solid rgba(255,255,255,.25)!important;border-radius:50%!important;background:rgba(0,0,0,.55)!important;color:#fff!important;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
.sc-ov:hover{background:rgba(0,0,0,.78)!important;transform:scale(1.06)}
.sc-ov .sc-icon{width:18px;height:18px}
.sc-ov[data-state=done]{background:#1d7a4f!important;border-color:#1d7a4f!important}
.sc-ov[data-state=error]{background:#b4232f!important;border-color:#b4232f!important}
.sc-in{width:40px!important;height:40px!important;border:0!important;border-radius:50%!important;background:transparent!important;color:inherit!important}
.sc-in.sc-sm{width:34px!important;height:34px!important}
.sc-in:hover{background:rgba(127,127,127,.16)!important}
.sc-in .sc-icon{width:24px;height:24px}
.sc-in.sc-sm .sc-icon{width:20px;height:20px}
.sc-in[data-target=true],.sc-in[data-icon=bookmark-filled]{color:${SC_ACCENT}!important}
.sc-in[data-state=done]{color:#1d9e5f!important}
.sc-in[data-state=error]{color:#e0393e!important}
.sc-ov[data-state=loading] .sc-icon,.sc-in[data-state=loading] .sc-icon{animation:sc-spin .8s linear infinite}
@keyframes sc-spin{to{transform:rotate(360deg)}}
`);

// The highest-bitrate picture stream of a DASH manifest (Facebook, Instagram
// and Threads all ship one). It has no sound, but it is the sharpest copy:
// the progressive files with sound stop at 720p. Null when there is none.
function scBestDashVideo(xml) {
  if (typeof xml !== "string" || !xml) return null;
  try {
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const best = [...doc.querySelectorAll("Representation")]
      .filter((r) => /video/.test(r.getAttribute("mimeType") || r.parentElement.getAttribute("mimeType") || ""))
      .sort((a, b) => (+b.getAttribute("bandwidth") || 0) - (+a.getAttribute("bandwidth") || 0))[0];
    const url = best && best.querySelector("BaseURL")?.textContent.trim();
    return url && /^https?:/.test(url) ? url : null;
  } catch {
    return null;
  }
}

!(function () {
  "use strict";
  let n = {};
  const a = new Map(),
    i = new WeakMap(),
    s = new Map(),
    threadsRejected = new WeakMap();
  let l,
    c = !1,
    d = !1;
  const u = () => {
      const t = location.hostname;
      return t.includes("facebook.com")
        ? "facebook"
        : t.includes("instagram.com")
          ? "instagram"
          : t.includes("threads.net") || t.includes("threads.com")
            ? "threads"
            : "unknown";
    };
  function h(t) {
    let e = 0n;
    for (const n of t) {
      const t =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(
          n,
        );
      t >= 0 && (e = 64n * e + BigInt(t));
    }
    return e.toString();
  }
  async function m(t) {
    var e, o;
    const r = /^\d+$/.test(t) ? t : h(t),
      a = (function () {
        var t, e, n;
        const o = Array.from(document.scripts)
            .map((t) => t.textContent || "")
            .join("\n"),
          r = (t) => {
            var e, n;
            return (
              (null == (e = document.querySelector(`input[name="${t}"]`))
                ? void 0
                : e.value) ||
              (null == (n = document.querySelector(`meta[name="${t}"]`))
                ? void 0
                : n.content)
            );
          },
          a = (t) => {
            var e, n;
            const r = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return (
              (null ==
              (e = o.match(
                new RegExp(`["']${r}["']\\s*[:=]\\s*["']?([^"',}&\\s]+)`),
              ))
                ? void 0
                : e[1]) ||
              (null == (n = o.match(new RegExp(`(?:^|[?&])${r}=([^&"'\\s]+)`)))
                ? void 0
                : n[1])
            );
          },
          i = {
            docId:
              (null ==
              (t = o.match(
                /"BarcelonaLightboxDialogRootQuery".{0,200}?(?:"id"|"doc_id")\s*:\s*"([0-9]+)"/,
              ))
                ? void 0
                : t[1]) ||
              (null ==
              (e = o.match(
                /"BarcelonaPostPageDirectQuery".{0,200}?(?:"id"|"doc_id")\s*:\s*"([0-9]+)"/,
              ))
                ? void 0
                : e[1]) ||
              a("doc_id"),
            lsd:
              r("lsd") ||
              (null ==
              (n = o.match(/"token":"([A-Za-z0-9_-]+)","__typename":"LSD"/))
                ? void 0
                : n[1]) ||
              // Current pages define it as ["LSD",[],{"token":"…"},…].
              (o.match(/\["LSD",\[\],\{"token":"([^"]+)"/) || [])[1] ||
              a("lsd"),
            jazoest: r("jazoest") || a("jazoest"),
            isLoggedIn:
              /"__relay_internal__pv__BarcelonaIsLoggedInrelayprovider"\s*:\s*true/.test(
                o,
              ),
          };
        for (const t of [
          "__hs",
          "__rev",
          "__s",
          "__hsi",
          "__dyn",
          "__csr",
          "__hsdp",
          "__hblp",
          "__sjsp",
          "__spin_r",
          "__spin_t",
        ])
          i[t] = r(t) || a(t);
        return i;
      })(),
      i =
        n["x-csrftoken"] ||
        (null == (e = document.cookie.match(/(?:^|; )csrftoken=([^;]+)/))
          ? void 0
          : e[1]) ||
        "",
      s = {
        postID: r,
        __relay_internal__pv__BarcelonaOptionalCookiesEnabledrelayprovider: !0,
        __relay_internal__pv__BarcelonaIsLoggedInrelayprovider: a.isLoggedIn,
        __relay_internal__pv__BarcelonaHasGhostPostConsumptionrelayprovider: !0,
        __relay_internal__pv__IsTagIndicatorEnabledrelayprovider: !0,
        __relay_internal__pv__BarcelonaHasDeepDiverelayprovider: !1,
        __relay_internal__pv__BarcelonaHasSpoilerStylingInforelayprovider: !1,
        __relay_internal__pv__BarcelonaHasGhostPostEmojiActivationrelayprovider:
          !1,
        __relay_internal__pv__BarcelonaHasPodcastConsumptionrelayprovider: !0,
      },
      l = new URLSearchParams({
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: "BarcelonaLightboxDialogRootQuery",
        variables: JSON.stringify(s),
        doc_id: a.docId || "25345179165155449",
      });
    a.jazoest && l.set("jazoest", a.jazoest);
    for (const t of [
      "__hs",
      "__rev",
      "__s",
      "__hsi",
      "__dyn",
      "__csr",
      "__hsdp",
      "__hblp",
      "__sjsp",
      "__spin_r",
      "__spin_t",
    ]) {
      const e = a[t];
      "string" == typeof e && e && l.set(t, e);
    }
    if (!(n["x-fb-lsd"] || a.lsd))
      throw new Error(
        "Chưa có token LSD của Threads. Cuộn trang một chút rồi bấm lại.",
      );
    const c = await unsafeWindow.fetch(
      "https://www.threads.com/graphql/query",
      {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-CSRFToken": i,
          "X-IG-App-ID": n["x-ig-app-id"] || "238280553337426",
          "X-FB-LSD": n["x-fb-lsd"] || a.lsd,
          "X-ASBD-ID": n["x-asbd-id"] || "129477",
          "X-FB-Friendly-Name": "BarcelonaLightboxDialogRootQuery",
        },
        body: l,
      },
    );
    if (!c.ok)
      throw new Error(
        `Threads GraphQL trả ${c.status}. Có thể Threads vừa đổi token/API.`,
      );
    const d = await c.json().catch(() => {
        throw new Error("Threads không trả dữ liệu bài (có thể vừa đổi API). Mở bài rồi bấm lại.");
      }),
      u =
        (null == (o = null == d ? void 0 : d.data) ? void 0 : o.data) ||
        (null == d ? void 0 : d.data) ||
        d,
      p = (t, e = new WeakSet()) => {
        if (!t || "object" != typeof t || e.has(t)) return null;
        if (
          (e.add(t),
          String(t.pk || t.id || "").split("_")[0] === r &&
            (t.video_versions || t.image_versions2 || t.carousel_media))
        )
          return t;
        for (const n of Array.isArray(t) ? t : Object.values(t)) {
          const t = p(n, e);
          if (t) return t;
        }
        return null;
      },
      m = (null == u ? void 0 : u.pk) === r ? u : p(u);
    return m
      ? (m.carousel_media || [m]).flatMap((t) => {
          var e, n, o, r, a;
          return null != (n = null == (e = t.video_versions) ? void 0 : e[0]) &&
            n.url
            ? [
                {
                  url: scBestDashVideo(t.video_dash_manifest) || t.video_versions[0].url,
                  kind: "video",
                  id: t.pk,
                  poster: t.image_versions2?.candidates?.[0]?.url,
                },
              ]
            : null !=
                  (a =
                    null ==
                    (r =
                      null == (o = t.image_versions2) ? void 0 : o.candidates)
                      ? void 0
                      : r[0]) && a.url
              ? [
                  {
                    url: t.image_versions2.candidates.sort(
                      (t, e) => e.width * e.height - t.width * t.height,
                    )[0].url,
                    kind: "image",
                    id: t.pk,
                  },
                ]
              : [];
        })
      : [];
  }
  const f = scSaveUrl;
  function g() {
    const t = window.innerWidth,
      e = window.innerHeight,
      n = new Set();
    for (const [o, r] of s) {
      if (!o.isConnected || !r.isConnected) {
        s.delete(o), o.remove();
        continue;
      }
      const a = r.getBoundingClientRect();
      let i = Math.max(0, a.left),
        l = Math.max(0, a.top),
        c = Math.min(t, a.right),
        d = Math.min(e, a.bottom);
      for (let t = r.parentElement; t && c > i && d > l; t = t.parentElement) {
        const e = getComputedStyle(t),
          n = /hidden|clip|scroll|auto/.test(e.overflowX),
          o = /hidden|clip|scroll|auto/.test(e.overflowY);
        if (!n && !o) continue;
        const r = t.getBoundingClientRect();
        n && ((i = Math.max(i, r.left)), (c = Math.min(c, r.right))),
          o && ((l = Math.max(l, r.top)), (d = Math.min(d, r.bottom)));
      }
      const u = Math.max(0, c - i),
        p = Math.max(0, d - l);
      let h =
        a.width >= 120 &&
        a.height >= 120 &&
        u / a.width > 0.9 &&
        p / a.height > 0.9;
      if (h) {
        const t = `${Math.round(i)}:${Math.round(l)}:${Math.round(u)}:${Math.round(p)}`;
        n.has(t) ? (h = !1) : n.add(t);
      }
      o.style.setProperty("display", h ? "flex" : "none", "important"),
        h &&
          (o.style.setProperty("left", `${Math.round(c - 42)}px`, "important"),
          o.style.setProperty("top", `${Math.round(l + 10)}px`, "important"));
    }
  }
  function v() {
    if (l) return;
    l = requestAnimationFrame(() => {
      (l = void 0), g();
    });
    for (const ms of [150, 400, 800]) setTimeout(g, ms);
  }
  // Instagram /saved/all-posts/: open the post, toggle its bookmark off inside
  // the dialog, confirm it flipped back to "Save", then close and hide the tile.
  const IG_REMOVE = 'svg[aria-label="Remove" i],svg[aria-label="Bỏ lưu" i],svg[aria-label="Gỡ" i]';
  const IG_SAVE = 'svg[aria-label="Save" i],svg[aria-label="Lưu" i]';
  const IG_CLOSE = 'svg[aria-label="Close" i],svg[aria-label="Đóng" i]';
  async function instagramUnsave(tile, button) {
    await scRun(button, async () => {
      tile.click();
      const dialog = await scWaitFor(() => [...document.querySelectorAll('[role="dialog"]')].find((d) => d.querySelector(IG_REMOVE)), {
        timeout: 5000,
      });
      if (!dialog) throw new Error("Không mở được bài viết");
      dialog.querySelector(IG_REMOVE).closest('button,[role="button"]').click();
      const flipped = await scWaitFor(() => dialog.querySelector(IG_SAVE));
      const close = document.querySelector(IG_CLOSE);
      if (close) close.closest('button,[role="button"]').click();
      else history.back();
      if (!flipped) throw new Error("Chưa xác nhận được bỏ lưu");
      tile.style.display = "none";
    });
  }
  function decorateInstagramUnsave() {
    if (!location.pathname.includes("/saved/all-posts/")) return;
    document.querySelectorAll('main a[href*="/p/"],main a[href*="/reel/"]').forEach((tile) => {
      if (tile.querySelector(".sc-unsave-btn")) return;
      const button = scButton("overlay", "bookmark-off", "Bỏ lưu bài này");
      button.classList.add("sc-unsave-btn");
      button.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        instagramUnsave(tile, button);
      };
      if (getComputedStyle(tile).position === "static") tile.style.position = "relative";
      tile.append(button);
    });
  }
  // Threads post data, read from what the page itself loaded (first-load JSON
  // and GraphQL responses) instead of replaying a GraphQL query: code ->
  // { user, items: [{ url, kind }] } with every carousel item.
  const threadsPosts = new Map();
  const largestUrl = (list) =>
    (list || []).reduce((best, c) => (!best || (c.width || 0) * (c.height || 0) > (best.width || 0) * (best.height || 0) ? c : best), null)?.url;
  function rememberThreadsPost(p) {
    const items = (p.carousel_media && p.carousel_media.length ? p.carousel_media : [p])
      .map((c) => {
        // Sharpest DASH picture stream (no sound) before the 720p video_versions.
        const video = scBestDashVideo(c.video_dash_manifest) || largestUrl(c.video_versions);
        const cover = largestUrl(c.image_versions2 && c.image_versions2.candidates);
        return video ? { url: video, kind: "video", poster: cover, id: c.pk } : { url: cover, kind: "image", id: c.pk };
      })
      .filter((item) => item.url);
    if (items.length) threadsPosts.set(p.code, { user: p.user && p.user.username, items });
    if (threadsPosts.size > 2000) threadsPosts.delete(threadsPosts.keys().next().value);
  }
  function scanThreadsPayload(text) {
    if (typeof text !== "string" || !/image_versions2|video_versions/.test(text)) return;
    for (const line of text.replace(/^for \(;;\);/, "").split("\n")) {
      let stack;
      try {
        stack = [JSON.parse(line)];
      } catch {
        continue;
      }
      for (let n = 0; stack.length && n++ < 5e5; ) {
        const v = stack.pop();
        if (Array.isArray(v)) stack.push(...v);
        else if (v && "object" == typeof v) {
          if ("string" == typeof v.code && (v.carousel_media || v.image_versions2)) rememberThreadsPost(v);
          for (const x of Object.values(v)) x && "object" == typeof x && stack.push(x);
        }
      }
    }
  }
  function scanThreadsPageData() {
    document.querySelectorAll('script[type="application/json"]:not([data-sc-scanned])').forEach((s) => {
      s.dataset.scScanned = "1";
      if (s.textContent.includes('"image_versions2"')) scanThreadsPayload(s.textContent);
    });
  }

  // Threads posts with several images/videos: a stack button beside the
  // More button that downloads every item of the post.
  function threadsMediaCount(post) {
    return [...post.querySelectorAll('img, div[aria-label="Video player"]')].filter((el) => {
      // Images rejected by the per-item decorator (video posters, avatars)
      // carry no data-sc-dl mark.
      if (el instanceof HTMLImageElement && (!el.hasAttribute("data-sc-dl") || /profile picture|avatar/i.test(el.alt)))
        return !1;
      const r = el.getBoundingClientRect();
      return r.width >= 120 && r.height >= 120;
    }).length;
  }
  function decorateThreadsAll() {
    scanThreadsPageData();
    document.querySelectorAll(".sc-threads-save-container:not([data-sc-all])").forEach((box) => {
      const post = box.closest("[data-pressable-container]");
      const match = post && post.querySelector('a[href*="/post/"]')?.href.match(/\/@([^/]+)\/post\/([^/?#]+)/);
      if (!match) return;
      const [, user, code] = match;
      const cached = threadsPosts.get(code);
      if (cached && cached.items.length < 2) return void (box.dataset.scAll = "0");
      // Without data yet, rely on what is rendered; images load lazily, so
      // posts that do not show two media yet are retried on the next pass.
      if (!cached && threadsMediaCount(post) < 2) return;
      box.dataset.scAll = "1";
      const button = scButton("inline", "stack", "Tải cả bài", { small: !0 });
      button.classList.add("sc-threads-all-btn");
      button.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        scRun(button, async () => {
          scanThreadsPageData();
          const data = threadsPosts.get(code);
          const items = data ? data.items : await m(code);
          if (!items.length) throw new Error("Không lấy được media của bài.");
          // threads_<user>_<original file name>, like the single-item buttons.
          for (const item of items) {
            const name = new URL(item.url).pathname.split("/").pop() || ("video" === item.kind ? "video.mp4" : "image.jpg");
            await f(item.url, `threads_${(data && data.user) || user}_${name}`, { skipSaved: true });
          }
        });
      };
      box.prepend(button);
    });
  }
  function w() {
    const t = u();
      "instagram" === t && decorateInstagramUnsave(),
      "threads" === t &&
        ((function () {
          // A holder beside each post's More button for the "all" button
          // (decorateThreadsAll). Threads has its own quick save now.
          document
            .querySelectorAll(
              'svg[aria-label="More"],svg[title="More"],[aria-label*="Tùy chọn"],[aria-label*="Hành động"],[aria-label="More actions"],[aria-label="Actions"]',
            )
            .forEach((e) => {
              var n;
              if (e.closest('header,nav,[role="banner"],[role="navigation"]'))
                return;
              let o = null;
              for (
                let t = e, n = 0;
                t && n <= 5 && !o;
                t = t.parentElement, n += 1
              )
                t.querySelector('a[href*="/post/"],a[href*="/p/"]') && (o = t);
              if (!o || /\bviews?/i.test(o.textContent || "")) return;
              const r =
                null == (n = e.closest('[role="button"]') || e.parentElement)
                  ? void 0
                  : n.parentElement;
              if (!r || r.querySelector(".sc-threads-save-container")) return;
              const a = r.querySelectorAll("svg").length,
                i = document.createElement("div");
              (i.className = "sc-threads-save-container"),
                (i.style.cssText = `position:absolute!important;right:${a > 1 ? "70px" : "38px"};top:-8px;z-index:100;display:flex;align-items:center;`);
              "static" === getComputedStyle(r).position &&
                (r.style.position = "relative"),
                r.append(i);
            });
        })(),
        document
          .querySelectorAll('img, div[aria-label="Video player"]')
          .forEach((t) => {
            if (t.hasAttribute("data-sc-dl")) return;
            const e = t instanceof HTMLImageElement ? t : null;
            // Loaded images rejected before are skipped until their src changes.
            if (e && threadsRejected.get(e) === e.currentSrc) return;
            const reject = () => {
              e && e.complete && threadsRejected.set(e, e.currentSrc);
            };
            if (e) {
              if (
                (function (t) {
                  if (t.closest('div[aria-label="Video player"]')) return !0;
                  const e = t.getBoundingClientRect();
                  if (e.width < 1 || e.height < 1) return !1;
                  for (
                    let n = t.parentElement, o = 0;
                    n && o < 15;
                    n = n.parentElement, o += 1
                  )
                    if (
                      Array.from(
                        n.querySelectorAll('div[aria-label="Video player"]'),
                      ).some((t) => {
                        const n = t.getBoundingClientRect();
                        return (
                          !(n.width < 120 || n.height < 120) &&
                          (Math.max(
                            0,
                            Math.min(e.right, n.right) -
                              Math.max(e.left, n.left),
                          ) *
                            Math.max(
                              0,
                              Math.min(e.bottom, n.bottom) -
                                Math.max(e.top, n.top),
                            )) /
                            Math.min(e.width * e.height, n.width * n.height) >
                            0.7
                        );
                      })
                    )
                      return !0;
                  return !1;
                })(e)
              )
                return void reject();
              let t = e.parentElement;
              for (let e = 0; t && e < 4; t = t.parentElement, e += 1)
                if (t.querySelector('div[aria-label="Video player"],video'))
                  return void reject();
              const n = e.getBoundingClientRect(),
                o = e.alt.toLowerCase();
              if (
                n.width < 120 ||
                n.height < 120 ||
                /profile picture|avatar/.test(o)
              )
                return void reject();
            } else {
              const e = t.getBoundingClientRect();
              if (e.width < 120 || e.height < 120) return;
            }
            t.setAttribute("data-sc-dl", "1");
            const n = t.closest('button,a,[role="button"]'),
              o =
                (null == n ? void 0 : n.parentElement) ||
                (null == e ? void 0 : e.parentElement) ||
                t;
            if (!o) return;
            o.classList.add("sc-dl-container"),
              "static" === getComputedStyle(o).position &&
                (o.style.position = "relative");
            const r = scButton("overlay", "download", e ? "Tải ảnh" : "Tải video");
            r.classList.add("sc-thread-btn");
            const l = (function (t) {
                var e;
                let n = t;
                for (let t = 0; t < 30 && n; t += 1, n = n.parentElement) {
                  const t = Array.from(
                      n.querySelectorAll('a[href*="/@"]'),
                    ).find((t) => {
                      var e;
                      const n =
                        (null == (e = t.textContent) ? void 0 : e.trim()) || "";
                      return 0 === n.length || !n.startsWith("@");
                    }),
                    o =
                      null ==
                      (e = null == t ? void 0 : t.href.match(/@([^/?#]+)/))
                        ? void 0
                        : e[1];
                  if (o) return o;
                }
                return "threads";
              })(t),
              u = (t) => {
                t.stopPropagation();
              };
            r.addEventListener("pointerdown", u, !0),
              r.addEventListener("mousedown", u, !0),
              r.addEventListener("mouseup", u, !0);
            let p = !1;
            const g = async () => {
                if (!p) {
                  (p = !0), scSetState(r, "loading");
                  try {
                    await scQueue(async () => {
                    if (e) {
                      // Largest srcset candidate: src is often a small one.
                      const src =
                          (e.srcset || "")
                            .split(",")
                            .map((c) => c.trim().split(/\s+/))
                            .map(([url, w]) => ({ url, w: parseInt(w) || 0 }))
                            .filter((c) => c.url)
                            .sort((a, b) => b.w - a.w)[0]?.url ||
                          e.currentSrc ||
                          e.src,
                        t =
                          new URL(src, location.href).pathname.split("/").pop() ||
                          "image.jpg";
                      await f(src, `threads_${l}_${t}`);
                    } else {
                      const e =
                          t.closest("article,[data-pressable-container]") ||
                          document.body,
                        n = (function (t) {
                          var e, n, o;
                          let r = t;
                          for (
                            let t = 0;
                            t < 15 && r;
                            t += 1, r = r.parentElement
                          ) {
                            const t =
                                null ==
                                (e = r.querySelector(
                                  'a[href*="/post/"],a[href*="/p/"]',
                                ))
                                  ? void 0
                                  : e.href,
                              o =
                                null ==
                                (n =
                                  null == t
                                    ? void 0
                                    : t.match(/\/(?:post|p)\/([^/?#]+)/))
                                  ? void 0
                                  : n[1];
                            if (o) return o;
                          }
                          const a =
                            null ==
                            (o = location.pathname.match(
                              /\/(?:post|p)\/([^/?#]+)/,
                            ))
                              ? void 0
                              : o[1];
                          return a || null;
                        })(t);
                      if (!n) throw new Error("Không tìm được mã bài Threads.");
                      // Prefer what the page loaded (it carries the DASH
                      // manifest); the GraphQL replay answers without it.
                      scanThreadsPageData();
                      const o = threadsPosts.get(n)?.items || (await m(n)),
                        videos = o.filter((t) => "video" === t.kind),
                        fileOf = (u) => {
                          try {
                            return new URL(u, location.href).pathname.split("/").pop();
                          } catch {
                            return "";
                          }
                        },
                        // Match the player's poster against each video's cover
                        // image; the DOM only keeps nearby carousel slides, so
                        // counting players gives a wrong index.
                        poster = fileOf(
                          t.querySelector("video")?.poster ||
                            t.querySelector("img")?.currentSrc ||
                            "",
                        ),
                        r = Array.from(
                          e.querySelectorAll('div[aria-label="Video player"]'),
                        ).indexOf(t),
                        a =
                          (poster && videos.find((v) => v.poster && fileOf(v.poster) === poster)) ||
                          videos[Math.max(0, r)],
                        i =
                          (null == a ? void 0 : a.url) ||
                          (function (t) {
                            const e = [
                              ...Array.from(
                                t.querySelectorAll("video"),
                              ).flatMap((t) => [t.currentSrc, t.src]),
                              ...Array.from(
                                t.querySelectorAll("source[src]"),
                              ).map((t) => t.src),
                            ].find((t) => /^https?:\/\//.test(t));
                            if (e) return e;
                            // A page-wide guess is only safe with a single player.
                            if (document.querySelectorAll('div[aria-label="Video player"]').length !== 1)
                              return null;
                            try {
                              return (
                                performance
                                  .getEntriesByType("resource")
                                  .map((t) => t.name)
                                  .reverse()
                                  .find(
                                    (t) =>
                                      /^https:\/\/.+\.mp4(?:[?#].*)?$/i.test(t) &&
                                      !/bytestart/i.test(t),
                                  ) || null
                              );
                            } catch {
                              return null;
                            }
                          })(t);
                      if (!i)
                        throw new Error(
                          "Không thấy stream video. Hãy phát video khoảng một giây rồi bấm lại.",
                        );
                      await f(
                        i,
                        `threads_${l}_${(null == a ? void 0 : a.id) || h(n)}.mp4`,
                      );
                    }
                    });
                    scSetState(r, "done");
                  } catch (t) {
                    console.warn("[Social All-in-One]", t),
                      scSetState(r, "error", `Lỗi tải: ${t instanceof Error ? t.message : String(t)}`);
                  } finally {
                    p = !1;
                  }
                }
              },
              b = { button: r, download: g };
            i.set(o, b),
              n && i.set(n, b),
              r.addEventListener(
                "click",
                (t) => {
                  t.preventDefault(),
                    t.stopPropagation(),
                    t.stopImmediatePropagation(),
                    g();
                },
                !0,
              ),
              e
                ? (r.style.setProperty("position", "fixed", "important"),
                  r.style.setProperty("right", "auto", "important"),
                  r.style.setProperty("z-index", "2147483647", "important"),
                  document.body.append(r),
                  s.set(r, e),
                  d ||
                    ((d = !0),
                    document.addEventListener("pointerdown", () => v(), !0),
                    document.addEventListener("scroll", () => v(), !0),
                    window.addEventListener("resize", () => v())),
                  v())
                : o.append(r),
              a.set(r, g),
              (function () {
                if (c) return;
                c = !0;
                const t = (t, e) => {
                  if (
                    0 !== t.button ||
                    (t.target instanceof Element &&
                      t.target.closest(".sc-thread-btn"))
                  )
                    return;
                  const n = t
                      .composedPath()
                      .find((t) => t instanceof HTMLElement && i.has(t)),
                    o = n && i.get(n),
                    r = null == o ? void 0 : o.button.getBoundingClientRect(),
                    s =
                      !!r &&
                      t.clientX >= r.left &&
                      t.clientX <= r.right &&
                      t.clientY >= r.top &&
                      t.clientY <= r.bottom;
                  if (o && s)
                    return (
                      t.preventDefault(),
                      t.stopImmediatePropagation(),
                      t.stopPropagation(),
                      void (e && o.download())
                    );
                  const l = document
                      .elementsFromPoint(t.clientX, t.clientY)
                      .map((t) => t.closest(".sc-thread-btn"))
                      .find((t) => !!t && a.has(t)),
                    c = [];
                  for (const e of a.keys()) {
                    if (!e.isConnected) {
                      a.delete(e);
                      continue;
                    }
                    const n = e.getBoundingClientRect();
                    t.clientX >= n.left &&
                      t.clientX <= n.right &&
                      t.clientY >= n.top &&
                      t.clientY <= n.bottom &&
                      c.push(e);
                  }
                  const d = 1 === c.length ? c[0] : void 0,
                    u = (l || d) && a.get(l || d);
                  u &&
                    (t.preventDefault(),
                    t.stopImmediatePropagation(),
                    t.stopPropagation(),
                    e && u());
                };
                document.addEventListener("pointerdown", (e) => t(e, !0), !0),
                  document.addEventListener("click", (e) => t(e, !1), !0);
              })();
          }));
  }
  !(function t() {
    if (
      ((function () {
        if ("threads" !== u()) return;
        const t = unsafeWindow;
        if (t.__scThreadsHeaderHook) return;
        t.__scThreadsHeaderHook = !0;
        const e = t.fetch.bind(t);
        t.fetch = async (t, o) => {
          const r =
            "string" == typeof t ? t : t instanceof URL ? t.href : t.url;
          const isGraphql = /\/graphql(?:\/|$|\?)/.test(r);
          if (isGraphql) {
            const e = new Headers(
              (null == o ? void 0 : o.headers) ||
                (t instanceof Request ? t.headers : void 0),
            );
            for (const t of [
              "x-fb-lsd",
              "x-asbd-id",
              "x-ig-app-id",
              "x-csrftoken",
            ]) {
              const o = e.get(t);
              o && (n[t] = o);
            }
          }
          const res = await e(t, o);
          isGraphql &&
            res
              .clone()
              .text()
              .then(scanThreadsPayload)
              .catch(() => {});
          return res;
        };
        const o = t.XMLHttpRequest,
          r = o.prototype.open,
          a = o.prototype.setRequestHeader;
        (o.prototype.open = function (t, e, ...n) {
          return (
            (this.__scThreadsGraphql = /\/graphql(?:\/|$|\?)/.test(String(e))),
            this.__scThreadsGraphql &&
              this.addEventListener(
                "loadend",
                () => {
                  try {
                    ("" !== this.responseType && "text" !== this.responseType) || scanThreadsPayload(this.responseText);
                  } catch {}
                },
                { once: !0 },
              ),
            r.call(this, t, e, ...n)
          );
        }),
          (o.prototype.setRequestHeader = function (t, e) {
            if (this.__scThreadsGraphql) {
              const o = t.toLowerCase();
              ["x-fb-lsd", "x-asbd-id", "x-ig-app-id", "x-csrftoken"].includes(
                o,
              ) &&
                e &&
                (n[o] = e);
            }
            return a.call(this, t, e);
          });
      })(),
      !document.body)
    )
      return void document.addEventListener("DOMContentLoaded", t, {
        once: !0,
      });
    GM_addStyle(
      ".sc-ov.sc-unsave-btn{right:8px;top:8px}.sc-ov.sc-thread-btn{right:10px;top:10px}.sc-in.sc-threads-all-btn{color:var(--barcelona-secondary-icon,currentColor)!important}"
    ),
      scWatchDom(w),
      "threads" === u() && scWatchDom(decorateThreadsAll),
      console.info("[Social All-in-One] active:", u());
  })();
})();

// Facebook: quick save on posts, quick unsave on /saved, Story, photo and video download.
location.hostname.includes("facebook.com") &&
  (() => {
    "use strict";

    // ---- Network hook: remember playable video URLs and photos from GraphQL ----
    // Facebook answers GraphQL/ajax calls with newline-separated JSON, sometimes
    // behind a `for (;;);` guard, so each line is parsed on its own. Only those
    // endpoints are read; other responses (media, streams) are left alone.
    const sniffed = []; // { url, href, time }, newest last
    const API_RE = /\/api\/graphql\/|\/ajax\//;
    function rememberPlayable(url) {
      if (!/^https?:\/\//.test(url) || !/\.fbcdn\.net\//i.test(url) || /bytestart/i.test(url)) return;
      if (sniffed.some((s) => s.url === url)) return;
      sniffed.push({ url, href: location.href, time: Date.now() });
      if (sniffed.length > 50) sniffed.splice(0, sniffed.length - 50);
    }
    // Photo objects carry "image" (the feed-sized copy) and "viewer_image" (the
    // large copy the photo viewer shows, same original file name), keyed by the
    // fbid that photo links use.
    const photos = new Map(); // fbid -> { uri, ownerId }
    function rememberPhoto(photo) {
      const image = photo.viewer_image;
      if (!image || typeof image.uri !== "string" || !photo.id) return;
      photos.set(String(photo.id), { uri: image.uri, ownerId: photo.owner && photo.owner.id });
      if (photos.size > 3000) photos.delete(photos.keys().next().value);
    }
    // Every photo of a multi-photo post, keyed by each photo's fbid (posts that
    // add photos to an album carry no mediaset_token, so the set= token of
    // photo links cannot be relied on).
    const photoGroups = new Map(); // fbid -> { ids: [fbid, ...], count }
    function rememberSet(attachment) {
      const ids = (attachment.all_subattachments.nodes || [])
        .map((node) => node && node.media && node.media.id)
        .filter(Boolean)
        .map(String);
      if (ids.length < 2) return;
      const group = { ids, count: attachment.all_subattachments.count || ids.length };
      // The same set appears several times in the page data, sometimes without
      // its count (the real total, "+N" included): keep the largest count seen.
      for (const id of ids) {
        const known = photoGroups.get(id);
        if (!known || known.ids.length < ids.length) {
          if (known) group.count = Math.max(group.count, known.count);
          photoGroups.set(id, group);
        } else if (group.count > known.count) known.count = group.count;
      }
    }
    // Videos carry progressive_urls (SD and HD MP4 with sound) and a DASH
    // manifest whose picture-only streams go higher (e.g. 1080p over a 720p
    // HD). Downloads take the highest-bitrate DASH picture stream (no sound),
    // falling back to HD then SD, and are named by the video id, which is
    // unique and stable (the /reel/<id>, /videos/<id> number).
    const videos = new Map(); // video id -> { hd, sd, dash, ownerId }
    const storyVideos = new Map(); // story card id (last URL segment) -> video id
    function rememberVideo(video, card) {
      const pick = (quality) =>
        (video.progressive_urls.find((p) => p && p.metadata && p.metadata.quality === quality) || {}).progressive_url;
      const id = String(video.id);
      const dash =
        (Array.isArray(video.dash_manifests) && video.dash_manifests[0] && video.dash_manifests[0].manifest_xml) || null;
      const entry = { hd: pick("HD"), sd: pick("SD"), dash, ownerId: video.owner && video.owner.id };
      if (!entry.hd && !entry.sd && !dash) return;
      videos.set(id, entry);
      if (card) storyVideos.set(card, id);
      if (videos.size > 1500) videos.delete(videos.keys().next().value);
    }
    // The manifest is only parsed when a download starts.
    const bestVideoUrl = (entry) => scBestDashVideo(entry.dash) || entry.hd || entry.sd;
    // Story cards are nodes whose id is the base64 "S:_ISC:…" in the story URL.
    const isStoryCardId = (id) => typeof id === "string" && id.startsWith("UzpfSVND");
    function scanPayload(text) {
      if (typeof text !== "string") return;
      const video = /playable|video/i.test(text);
      const photo = /"viewer_image"|"all_subattachments"/.test(text);
      const progressive = text.includes('"progressive_urls"');
      if (!video && !photo && !progressive) return;
      for (const line of text.replace(/^for \(;;\);/, "").split("\n")) {
        let stack;
        try {
          stack = [[JSON.parse(line), null]];
        } catch {
          continue;
        }
        for (let n = 0; stack.length && n++ < 4e5; ) {
          const [value, card] = stack.pop();
          if (Array.isArray(value)) value.forEach((x) => x && typeof x === "object" && stack.push([x, card]));
          else if (value && typeof value === "object") {
            const here = isStoryCardId(value.id) ? value.id : card;
            if (photo && value.viewer_image) rememberPhoto(value);
            if (value.all_subattachments) rememberSet(value);
            if (progressive && Array.isArray(value.progressive_urls) && value.id) rememberVideo(value, here);
            for (const [key, v] of Object.entries(value))
              if (typeof v === "string") {
                if (video && /(?:playable|video|dash|manifest).*url/i.test(key)) rememberPlayable(v);
              } else if (v && typeof v === "object") stack.push([v, here]);
          }
        }
      }
    }
    // Posts rendered with the first page load come as JSON in <script> tags.
    function scanPageData() {
      document.querySelectorAll('script[type="application/json"]:not([data-sc-scanned])').forEach((script) => {
        script.dataset.scScanned = "1";
        if (/"viewer_image"|"progressive_urls"|"all_subattachments"/.test(script.textContent)) scanPayload(script.textContent);
      });
    }
    (() => {
      const page = unsafeWindow;
      if (page.__scFacebookStoryHook) return;
      page.__scFacebookStoryHook = true;
      const pageFetch = page.fetch.bind(page);
      page.fetch = async (input, init) => {
        const res = await pageFetch(input, init);
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (API_RE.test(url))
          res
            .clone()
            .text()
            .then(scanPayload)
            .catch(() => {});
        return res;
      };
      const open = page.XMLHttpRequest.prototype.open;
      page.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        if (API_RE.test(String(url)))
          this.addEventListener(
            "loadend",
            () => {
              try {
                if (this.responseType === "" || this.responseType === "text") scanPayload(this.responseText);
              } catch {}
            },
            { once: true },
          );
        return open.call(this, method, url, ...rest);
      };
    })();

    // Closes an open Facebook menu so a failed attempt does not leave it on screen.
    function closeMenu(trigger) {
      if (trigger && trigger.getAttribute("aria-expanded") === "true") trigger.click();
      else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    }
    const visibleMenuItems = () =>
      [
        ...document.querySelectorAll(
          '[role="menu"] [role="menuitem"],[role="dialog"] [role="menuitem"],[role="menu"] [role="button"],[role="dialog"] [role="button"]',
        ),
      ].filter(scIsVisible);
    // Exact labels only: "Unsave post" / "Bỏ lưu bài viết" must never match.
    const SAVE_LABELS = ["save post", "save reel", "save video", "lưu bài viết", "lưu thước phim", "lưu video"];
    const UNSAVE_LABELS = ["unsave post", "unsave reel", "unsave video", "bỏ lưu bài viết", "bỏ lưu thước phim", "bỏ lưu video"];
    const findMenuItem = (labels) =>
      visibleMenuItems().find((item) => [item, ...item.querySelectorAll("span")].some((el) => labels.includes(scText(el))));

    // ---- Quick save on posts ----
    // The post's "..." trigger. Post labels go on with the author ("Actions for
    // this post by …"), so they match by prefix; the generic ones must match
    // exactly so comment and chat menus (labels merely containing "hành
    // động") are left alone.
    const POST_MENU_SELECTOR = [
      ...["actions for this post", "tùy chọn cho bài viết", "hành động với bài viết này"].map(
        (label) => `[aria-label^="${label}" i]`,
      ),
      ...["more actions", "post actions", "hành động khác", "hành động"].map((label) => `[aria-label="${label}" i]`),
    ].join(",");

    // Resolves once the post is saved (or already was); throws otherwise.
    async function quickSave(trigger) {
      trigger.click();
      const item = await scWaitFor(() => findMenuItem(SAVE_LABELS), { timeout: 3000 });
      if (!item) {
        const alreadySaved = !!findMenuItem(UNSAVE_LABELS);
        closeMenu(trigger);
        if (!alreadySaved) throw new Error("Không tìm thấy mục Lưu");
        return;
      }
      item.click();
      // Facebook either saves straight away or asks for a collection in a
      // "Save to" dialog; finish that dialog with Done when it appears.
      const done = await scWaitFor(
        () => {
          const heading = [...document.querySelectorAll('h1,h2,h3,[role="heading"]')].find((h) =>
            /^(save to|lưu vào)$/i.test((h.textContent || "").trim()),
          );
          const dialog = heading && (heading.closest('[role="dialog"]') || document);
          return (
            dialog &&
            [...dialog.querySelectorAll('button,[role="button"]')].find(
              (b) => scIsVisible(b) && /^(done|xong|hoàn tất)$/i.test((b.textContent || "").trim()),
            )
          );
        },
        { timeout: 1500 },
      );
      if (done) done.click();
    }

    function decorateQuickSave() {
      document.querySelectorAll(POST_MENU_SELECTOR).forEach((trigger) => {
        if (!scIsVisible(trigger)) return;
        // Chat messages (Messenger page and chat popups) show a hover toolbar
        // whose "More actions" matches too; it lives in role="log".
        if (trigger.closest('[role="log"], [role="toolbar"]')) return;
        const host = trigger.parentElement && trigger.parentElement.parentElement;
        if (!host || host.querySelector(".sc-facebook-quick-save")) return;
        if (getComputedStyle(host).position === "static") host.style.position = "relative";
        const button = scButton("inline", "bookmark", "Lưu nhanh bài viết", { small: true });
        button.classList.add("sc-facebook-quick-save");
        host.append(button);
        button.addEventListener(
          "click",
          async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (button.dataset.saved) return;
            await scRun(button, () => quickSave(trigger), { queue: false });
            // Saved: keep a filled bookmark, like Facebook's own saved state.
            if (button.dataset.state === "done") {
              button.dataset.saved = "1";
              scSetIcon(button, "bookmark-filled", "Đã lưu bài viết");
            }
          },
          true,
        );
      });
    }

    // ---- Quick unsave on /saved ----
    const SAVED_ITEM_MENU_SELECTOR = '[aria-label="More options for saved item" i],[aria-label*="mục đã lưu" i]';

    async function quickUnsave(trigger, button) {
      trigger.click();
      const item = await scWaitFor(() => {
        if (trigger.getAttribute("aria-expanded") !== "true") return null;
        const menu = [...document.querySelectorAll('[role="menu"]')].find(scIsVisible);
        return menu && [...menu.querySelectorAll('[role="menuitem"]')].find((i) => /^(unsave|bỏ lưu)$/i.test((i.textContent || "").trim()));
      });
      if (!item) {
        closeMenu(trigger);
        throw new Error("Không tìm thấy mục Bỏ lưu — thử lại");
      }
      item.click();
      // Facebook removes the saved item once the unsave went through.
      const gone = await scWaitFor(() => !button.isConnected, { timeout: 4500 });
      if (!gone) throw new Error("Chưa xác nhận được bỏ lưu — thử lại");
    }

    function decorateQuickUnsave() {
      if (!/^\/saved(?:\/|$)/.test(location.pathname)) return;
      document.querySelectorAll(SAVED_ITEM_MENU_SELECTOR).forEach((trigger) => {
        const anchor = trigger.parentElement && trigger.parentElement.parentElement;
        const host = anchor && anchor.parentElement;
        if (!host || host.querySelector(".sc-facebook-quick-unsave")) return;
        const button = scButton("inline", "bookmark-off", "Bỏ lưu nhanh", { small: true });
        button.classList.add("sc-facebook-quick-unsave");
        host.insertBefore(button, anchor);
        button.addEventListener(
          "click",
          (e) => {
            e.preventDefault();
            e.stopPropagation();
            scRun(button, () => quickUnsave(trigger, button), { queue: false });
          },
          true,
        );
      });
    }

    // ---- Story download ----
    const isStoryPage = () => /^\/stories(?:\/|$)/.test(location.pathname);
    const inViewport = (el) => {
      const r = el.getBoundingClientRect();
      return r.width >= 180 && r.height >= 180 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
    };
    const largestFirst = (els) =>
      els
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height)
        .map((x) => x.el);

    // Moving to the next story can leave the previous card mounted at the same
    // size and place, faded out or stacked underneath; the largest element
    // alone may then be the previous story. Only elements actually shown count,
    // and of overlapping ones the topmost wins.
    function isShown(el) {
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) < 0.05) return false;
      }
      return true;
    }
    function topmost(candidates) {
      const shown = largestFirst(candidates.filter(isShown));
      if (shown.length < 2) return shown[0];
      const r = shown[0].getBoundingClientRect();
      const stack = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return stack.map((hit) => shown.find((el) => el === hit || el.contains(hit))).find(Boolean) || shown[0];
    }
    // The story currently on screen: its video player, video and/or image.
    function currentStory() {
      const player = topmost([...document.querySelectorAll('[aria-label="Video player"]')].filter(inViewport));
      const video = (player && player.querySelector("video")) || topmost([...document.querySelectorAll("video")].filter(inViewport));
      const image =
        player || video
          ? undefined
          : topmost(
              [...document.querySelectorAll("img")].filter((img) => {
                const r = img.getBoundingClientRect();
                return inViewport(img) && r.width >= 250 && r.height >= 300 && r.left > 0.25 * innerWidth && !/profile picture|avatar/i.test(img.alt);
              }),
            );
      return { player, video, image, box: player || video || image };
    }

    // Collects fbcdn URLs under `value`, scored by how video-like their key is.
    function collectUrls(value, out, seen, budget) {
      const stack = [{ value, key: "" }];
      for (let n = 0; stack.length && n++ < budget; ) {
        const { value: v, key } = stack.pop();
        if (typeof v === "string") {
          if (!/^https?:\/\//.test(v) || !/\.fbcdn\.net\//i.test(v) || /bytestart/i.test(v)) continue;
          if (/image|thumbnail|preview|poster|cover/i.test(key)) continue;
          const score = /playable_url_quality_hd|playable.*hd/i.test(key)
            ? 30
            : /playable|dash|manifest|video.*url/i.test(key)
              ? 20
              : /url|src/i.test(key)
                ? 10
                : 0;
          if (score) out.push({ url: v, score });
        } else if (v && typeof v === "object" && !seen.has(v)) {
          seen.add(v);
          try {
            for (const [k, child] of Object.entries(v)) stack.push({ value: child, key: k });
          } catch {}
        }
      }
    }
    const best = (hits) => (hits.sort((a, b) => b.score - a.score)[0] || {}).url;

    // Walks up from the video's React fiber and stops at the nearest ancestor
    // that holds a playable URL: higher ancestors hold the whole story bucket,
    // where the best-scored URL can belong to another card.
    function fiberVideoUrl(video) {
      if (!video) return;
      const key = Object.keys(video).find((k) => k.startsWith("__reactFiber$"));
      const seen = new Set();
      const all = [];
      let fiber = key && video[key];
      for (let i = 0; fiber && i < 45; i++, fiber = fiber.return) {
        const hits = [];
        collectUrls(fiber.memoizedProps, hits, seen, 8e3);
        collectUrls(fiber.pendingProps, hits, seen, 8e3);
        if (hits.some((h) => h.score >= 20)) return best(hits);
        all.push(...hits);
      }
      return best(all);
    }

    // Last resort, only run on click: search the React roots (via the devtools
    // hook) for fibers rendered inside the player.
    function devtoolsVideoUrl(video, player) {
      const hook = unsafeWindow.__REACT_DEVTOOLS_GLOBAL_HOOK__;
      if (!hook || !hook.renderers || !hook.getFiberRoots) return;
      // Only fibers rendered inside the player: their ancestors' props span the
      // whole page and return unrelated URLs.
      const inside = (node) => (player ? player.contains(node) : node === video);
      const hits = [];
      const seenProps = new Set();
      try {
        for (const id of hook.renderers.keys())
          for (const root of hook.getFiberRoots(id)) {
            const stack = [root.current || root];
            const seen = new Set();
            for (let n = 0; stack.length && n++ < 7e4; ) {
              const fiber = stack.pop();
              if (!fiber || seen.has(fiber)) continue;
              seen.add(fiber);
              const node = fiber.stateNode;
              if (node && node.nodeType === 1 && inside(node)) {
                collectUrls(fiber.memoizedProps, hits, seenProps, 3e3);
                collectUrls(fiber.pendingProps, hits, seenProps, 3e3);
              }
              if (fiber.child) stack.push(fiber.child);
              if (fiber.sibling) stack.push(fiber.sibling);
            }
          }
      } catch {}
      return best(hits);
    }

    const httpUrl = (url) => (url && /^https?:\/\//.test(url) ? url : undefined);

    // Picks the download URL at click time, so a story that advanced since the
    // last scan is not confused with the previous one. A blob: video source
    // (MSE playback) is skipped in favour of the real CDN URL.
    // The card on screen. Its element carries the card id (base64 "S:_ISC:…")
    // as data-id. The URL is only a fallback: it keeps the first card while
    // the viewer moves on to the next cards and buckets.
    function storyCardId(box) {
      const card = box && box.closest('[data-id^="UzpfSVND"]');
      return card ? card.getAttribute("data-id") : location.pathname.split("/").filter(Boolean).at(-1);
    }

    // Fallback for a card missing from the captured data: the video id from
    // the player's React props. The story <video> has no fiber of its own, so
    // its fiber is found from the nearest React root (only run on click).
    function storyVideoId(video) {
      if (!video) return;
      let host = video;
      const rootKey = (node) => Object.keys(node).find((k) => k.startsWith("__reactContainer$"));
      while (host && !rootKey(host)) host = host.parentElement;
      if (!host) return;
      const stack = [host[rootKey(host)]];
      let fiber;
      for (let n = 0; stack.length && n++ < 2e5; ) {
        const f = stack.pop();
        if (f.stateNode === video) {
          fiber = f;
          break;
        }
        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
      }
      for (let i = 0; fiber && i < 40; i++, fiber = fiber.return) {
        const id = fiber.memoizedProps && fiber.memoizedProps.videoFBID;
        if (id) return String(id);
      }
    }

    function storyMedia() {
      const { player, video, image } = currentStory();
      const box = player || video || image;
      // The card maps to its video in the GraphQL data (also for photo
      // stories Facebook turned into a video, e.g. with music).
      scanPageData();
      const card = storyCardId(box);
      const videoId = storyVideos.get(card) || storyVideoId(video);
      const known = videos.get(videoId);
      if (known) return { url: bestVideoUrl(known), ext: "mp4", box, videoId, card };
      if (!player && !video) {
        const url = httpUrl(image && (image.currentSrc || image.src));
        return url && { url, ext: (url.match(/\.(jpe?g|png|webp)(?:[?#]|$)/i) || [])[1] || "jpg", box: image, card };
      }
      const recentSniffed = sniffed.filter((s) => s.href === location.href).at(-1) || sniffed.at(-1);
      const performanceMp4 = performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .reverse()
        .find((u) => /\.fbcdn\.net\//i.test(u) && /\.mp4(?:[?#]|$)/i.test(u) && !/bytestart/i.test(u));
      const url =
        httpUrl(video && (video.currentSrc || video.src)) ||
        fiberVideoUrl(video) ||
        (recentSniffed && recentSniffed.url) ||
        performanceMp4 ||
        devtoolsVideoUrl(video, player);
      return url && { url, ext: "mp4", box: player || video, card };
    }

    // fb_<username or profile id>_<video id>.mp4 for videos, _<original file name> for photos
    function storyFilename(url, ext, box, videoId, card) {
      const skip = new Set(["stories", "profile.php", "l.php", "watch", "reel", "home.php", "groups", "marketplace", "gaming"]);
      let username;
      if (box) {
        const r = box.getBoundingClientRect();
        username = [...document.querySelectorAll("a[href]")]
          .flatMap((a) => {
            try {
              const u = new URL(a.href);
              const name = u.hostname.endsWith("facebook.com") ? (u.pathname.match(/^\/([^/?]+)/) || [])[1] : undefined;
              const ar = a.getBoundingClientRect();
              if (!name || skip.has(name) || ar.width < 1 || ar.height < 1) return [];
              return [{ name, distance: Math.abs(ar.top + ar.height / 2 - (r.top + 42)) + 0.15 * Math.abs(ar.left - r.left) }];
            } catch {
              return [];
            }
          })
          .sort((a, b) => a.distance - b.distance)
          .map((x) => x.name)[0];
      }
      const bucket = (location.pathname.match(/\/stories\/(\d+)/) || [])[1];
      let cardId;
      try {
        cardId = (atob(card).match(/\d{6,}/) || [])[0];
      } catch {}
      const name = videoId ? `${videoId}.mp4` : fileNameOf(url);
      return `fb_${safeName(username || bucket || "unknown")}_${safeName(/\.[a-z0-9]{2,5}$/i.test(name) ? name : `${cardId || "media"}.${ext}`)}`;
    }

    // The story and its file name are read at click time; the save itself may
    // wait in the download queue while the viewer moves on to the next story.
    function storyDownloadJob() {
      const media = storyMedia();
      const name = media && storyFilename(media.url, media.ext, media.box, media.videoId, media.card);
      return async () => {
        if (!media) throw new Error("Chưa lấy được link Story");
        await scSaveUrl(media.url, name);
      };
    }

    function syncStoryButton() {
      let button = document.getElementById("sc-facebook-story-dl");
      if (!isStoryPage()) return void (button && button.remove());
      const { video, box } = currentStory();
      if (!box) return void (button && button.remove());
      if (!button) {
        button = scButton("overlay", "download", "Tải Facebook Story");
        button.id = "sc-facebook-story-dl";
        button.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          scRun(button, storyDownloadJob());
        });
        document.body.append(button);
      }
      // Only position and label are refreshed here; rewriting the content would
      // re-trigger the DOM observer and wipe the ✓/× feedback.
      const r = box.getBoundingClientRect();
      // Inside the top-right corner, below the story header controls.
      button.style.left = `${Math.round(Math.max(8, r.right - 44))}px`;
      button.style.top = `${Math.round(Math.max(8, r.top + 64))}px`;
      button.dataset.label = video ? "Tải Facebook Story video" : "Tải Facebook Story ảnh";
      if (!button.dataset.state) button.title = button.dataset.label;
    }

    // ---- Photo download ----
    const photoIdOf = (href) => {
      try {
        const url = new URL(href, location.href);
        return url.searchParams.get("fbid") || (url.pathname.match(/\/photos\/(?:[^/]+\/)*?(\d{8,})/) || [])[1] || null;
      } catch {
        return null;
      }
    };
    const safeName = (s) => String(s).replace(/[\\/:*?"<>|]/g, "_");
    const fileNameOf = (url) => {
      try {
        return decodeURIComponent(new URL(url).pathname.split("/").pop()) || "photo.jpg";
      } catch {
        return "photo.jpg";
      }
    };
    // Profile vanity name (or numeric id) from a facebook.com profile link.
    const profileNameOf = (href) => {
      try {
        const url = new URL(href, location.href);
        if (!url.hostname.endsWith("facebook.com")) return null;
        const parts = url.pathname.split("/").filter(Boolean);
        const first = parts[0];
        if (first === "profile.php") return url.searchParams.get("id");
        // Group posts link the author as /groups/<group>/user/<id>/.
        if (first === "groups" && parts[2] === "user" && /^\d+$/.test(parts[3] || "")) return parts[3];
        // Paths that are Facebook features, not profiles.
        if (
          !first ||
          /^(photo|photo\.php|photos|groups|watch|reel|reels|stories|events|pages|permalink\.php|story\.php|hashtag|l\.php|share|sharer|sharer\.php|search|messages|notifications|friends|bookmarks|saved|marketplace|gaming|ads|business|help|privacy|policies|login|home\.php|media|video\.php|live)$/i.test(first)
        )
          return null;
        return first;
      } catch {
        return null;
      }
    };
    // Who posted: the first profile link of the post (its header comes first:
    // avatar and name; a group link resolves to nothing, so in groups the next
    // link, the member, wins), else the profile/viewer page owner, else the
    // GraphQL owner id, else the media id. Vanity names and numeric profile ids
    // both count.
    function mediaOwner(scope, fbid, ownerId = photos.get(fbid)?.ownerId) {
      const post = scope && scope.closest('[aria-posinset],[role="article"],[role="dialog"]');
      const fromPost = post && [...post.querySelectorAll("a[href]")].slice(0, 10).map((a) => profileNameOf(a.href)).find(Boolean);
      const fromPage = [
        location,
        ...document.querySelectorAll('[role="dialog"] h2 a[href], [role="complementary"] h2 a[href], [role="main"] h2 a[href]'),
      ]
        .map((a) => profileNameOf(a.href))
        .find(Boolean);
      return fromPost || fromPage || ownerId || fbid;
    }
    // Downloads the large viewer copy when known, otherwise the copy on screen.
    async function downloadPhoto(fbid, img, scope) {
      scanPageData();
      const photo = photos.get(fbid);
      const url = (photo && photo.uri) || img.currentSrc || img.src;
      if (!url || !/^https?:/.test(url)) throw new Error("Chưa lấy được link ảnh");
      await scSaveUrl(url, `fb_${safeName(mediaOwner(scope, fbid))}_${safeName(fileNameOf(url))}`);
    }
    // Photos Facebook leaves out of a post (the "+N" tile): the photo viewer's
    // own query (CometPhotoRootContentQuery with the post's pcb.<post id>
    // mediaset) answers one photo at full size plus the id of the next one, so
    // the set is walked from its last known photo until every photo is known.
    // The doc id and provided variables come from the page's module registry
    // (loaded on feed and post pages), the tokens from DTSGInitialData / LSD.
    const pageRequire = (name) => {
      try {
        return unsafeWindow.require(name);
      } catch {
        return null;
      }
    };
    async function viewerPhoto(nodeID, mediasetToken) {
      const op = pageRequire("CometPhotoRootContentQuery$Parameters");
      const dtsg = pageRequire("DTSGInitialData")?.token;
      const lsd = pageRequire("LSD")?.token;
      const user = pageRequire("CurrentUserInitialData")?.USER_ID || "0";
      if (!op?.params?.id || !dtsg || !lsd) throw new Error("Không đọc được truy vấn ảnh của Facebook");
      const provided = {};
      for (const [key, provider] of Object.entries(op.params.providedVariables || {})) {
        try {
          provided[key] = typeof provider.get === "function" ? provider.get() : provider;
        } catch {}
      }
      const variables = {
        isMediaset: true,
        renderLocation: "comet_media_viewer",
        nodeID,
        mediasetToken,
        scale: 1,
        feedLocation: "COMET_MEDIA_VIEWER",
        feedbackSource: 65,
        focusCommentID: null,
        useDefaultActor: false,
        shouldShowComments: false,
        ...provided,
      };
      const body = new URLSearchParams({
        av: user,
        __user: user,
        __a: "1",
        fb_dtsg: dtsg,
        jazoest: `2${[...dtsg].reduce((sum, c) => sum + c.charCodeAt(0), 0)}`,
        lsd,
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: op.params.name,
        server_timestamps: "true",
        variables: JSON.stringify(variables),
        doc_id: op.params.id,
      }).toString();
      const res = await fetch("/api/graphql/", {
        method: "POST",
        body,
        credentials: "include",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-FB-LSD": lsd, "X-FB-Friendly-Name": op.params.name },
      });
      let media = null;
      try {
        media = JSON.parse((await res.text()).replace(/^for \(;;\);/, "").split("\n")[0])?.data?.currMedia;
      } catch {}
      if (!media?.image?.uri) throw new Error(`Facebook không trả ảnh ${nodeID}`);
      return {
        id: String(media.id),
        uri: media.image.uri,
        ownerId: media.owner && media.owner.id,
        next: media.default_mediaset?.nextMedia?.edges?.[0]?.node?.id || null,
      };
    }
    function mediasetTokenOf(scope) {
      for (const link of scope.querySelectorAll('a[href*="set=pcb."]')) {
        const token = (link.href.match(/set=(pcb\.\d+)/) || [])[1];
        if (token) return token;
      }
      return (location.href.match(/set=(pcb\.\d+)/) || [])[1] || null;
    }
    async function fillHiddenPhotos(group, scope) {
      const token = mediasetTokenOf(scope);
      if (!token) return;
      const total = Math.max(group.count, group.ids.length);
      const start = group.ids[group.ids.length - 1];
      let next = (await viewerPhoto(start, token)).next;
      for (let steps = 0; next && String(next) !== start && group.ids.length < total && steps < total + 2; steps++) {
        await scSleep(300);
        const photo = await viewerPhoto(String(next), token);
        if (!group.ids.includes(photo.id)) {
          photos.set(photo.id, { uri: photo.uri, ownerId: photo.ownerId });
          group.ids.push(photo.id);
          photoGroups.set(photo.id, group);
        }
        next = photo.next;
      }
    }

    // All photos of a post, one after another; reports any it had no data for.
    async function downloadSet(group, scope) {
      scanPageData();
      let hiddenError = null;
      if (Math.max(group.count, group.ids.length) > group.ids.length) {
        try {
          await fillHiddenPhotos(group, scope);
        } catch (err) {
          hiddenError = err;
          console.warn(SC_TAG, "Hidden photos:", err);
        }
      }
      let missing = 0;
      for (const id of group.ids) {
        const photo = photos.get(id);
        if (!photo) {
          missing++;
          continue;
        }
        await scSaveUrl(photo.uri, `fb_${safeName(mediaOwner(scope, id))}_${safeName(fileNameOf(photo.uri))}`, {
          skipSaved: true,
        });
      }
      // Facebook lists at most a handful of photos for some posts (count > ids).
      const total = Math.max(group.count, group.ids.length);
      if (missing || total > group.ids.length)
        throw new Error(
          `Tải được ${group.ids.length - missing}/${total} ảnh — phần còn lại Facebook chưa gửi dữ liệu` +
            (hiddenError ? ` (${hiddenError.message})` : ""),
        );
    }
    // The photo group of a post: looked up from any of its photo links.
    function postGroupOf(scope) {
      for (const link of scope.querySelectorAll('a[href*="fbid="], a[href*="/photos/"]')) {
        const group = photoGroups.get(photoIdOf(link.href));
        if (group) return group;
      }
      return null;
    }
    function setButton(group, scope, style) {
      const total = Math.max(group.count, group.ids.length);
      const button = scButton(style, "stack", `Tải cả bộ ${total} ảnh`, { small: style === "inline" });
      button.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          e.stopPropagation();
          scRun(button, () => downloadSet(group, scope));
        },
        true,
      );
      return button;
    }
    // Feed posts with several photos: a stack button next to quick save.
    function decorateSets() {
      document.querySelectorAll(".sc-facebook-quick-save:not([data-sc-set])").forEach((save) => {
        // A post opened from a link shows in a dialog without article markup.
        const post = save.closest('[aria-posinset],[role="article"],[role="dialog"]');
        const group = post && postGroupOf(post);
        if (!group) return;
        save.dataset.scSet = "1";
        const button = setButton(group, post, "inline");
        button.classList.add("sc-facebook-quick-set");
        save.parentElement.append(button);
      });
    }

    function photoButton(fbid, img, scope) {
      const button = scButton("overlay", "download", "Tải ảnh gốc");
      const stop = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };
      ["pointerdown", "mousedown", "mouseup", "dblclick"].forEach((type) => button.addEventListener(type, stop, true));
      button.addEventListener(
        "click",
        (e) => {
          stop(e);
          scRun(button, () => downloadPhoto(fbid, img, scope));
        },
        true,
      );
      return button;
    }

    // Every photo link (feed, profile, albums) with a large enough image.
    function decoratePhotos() {
      document.querySelectorAll('a[href*="fbid="]:not([data-sc-photo]), a[href*="/photos/"]:not([data-sc-photo])').forEach((link) => {
        const fbid = photoIdOf(link.href);
        if (!fbid) return void (link.dataset.scPhoto = "0");
        const img = link.querySelector("img");
        if (!img) return;
        const r = img.getBoundingClientRect();
        if (r.width < 150 || r.height < 150) return;
        link.dataset.scPhoto = "1";
        if (getComputedStyle(link).position === "static") link.style.position = "relative";
        const button = photoButton(fbid, img, link);
        button.classList.add("sc-fb-photo-dl");
        link.append(button);
      });
    }

    // The photo viewer (/photo/?fbid=…, also opened as an overlay from the feed).
    function syncViewerButton() {
      let button = document.getElementById("sc-fb-photo-viewer-dl");
      const fbid = photoIdOf(location.href);
      const img =
        fbid &&
        largestFirst([...document.querySelectorAll('img[data-visualcompletion="media-vc-image"]')].filter(inViewport))[0];
      if (!img) {
        document.getElementById("sc-fb-photo-viewer-all")?.remove();
        return void (button && button.remove());
      }
      if (!button || button.dataset.fbid !== fbid) {
        if (button) button.remove();
        button = photoButton(fbid, img, img);
        button.id = "sc-fb-photo-viewer-dl";
        button.dataset.fbid = fbid;
        document.body.append(button);
      }
      const r = img.getBoundingClientRect();
      button.style.left = `${Math.round(Math.max(8, r.right - 44))}px`;
      button.style.top = `${Math.round(Math.max(8, r.top + 12))}px`;

      const group = photoGroups.get(fbid);
      let all = document.getElementById("sc-fb-photo-viewer-all");
      if (!group) return void (all && all.remove());
      if (!all || all.dataset.group !== group.ids[0]) {
        if (all) all.remove();
        all = setButton(group, img, "overlay");
        all.id = "sc-fb-photo-viewer-all";
        all.dataset.group = group.ids[0];
        document.body.append(all);
      }
      all.style.left = `${Math.round(Math.max(8, r.right - 84))}px`;
      all.style.top = button.style.top;
    }

    // ---- Video download (feed, reels, watch) ----
    const videoIdFromUrl = () =>
      (location.pathname.match(/\/(?:reel|videos)\/(?:[^/]+\/)?(\d{6,})/) || [])[1] || new URLSearchParams(location.search).get("v");
    // The video's id: its data-video-id, else the nearest reel/video/watch link
    // inside its own post (stops at a container holding other videos), else the
    // page URL (/reel/<id>, /videos/<id>, watch?v=<id>).
    function videoIdOf(video) {
      const own = video.closest("[data-video-id]")?.getAttribute("data-video-id");
      if (own && /^\d+$/.test(own)) return own;
      let el = video.parentElement;
      for (let i = 0; el && i < 14 && el.querySelectorAll("video").length < 2; i++, el = el.parentElement)
        for (const a of el.querySelectorAll('a[href*="/reel/"],a[href*="/videos/"],a[href*="watch/?v="],a[href*="watch?v="]')) {
          const m = a.href.match(/\/reel\/(\d+)|\/videos\/(?:[^/?]+\/)?(\d+)|[?&]v=(\d+)/);
          if (m) return m[1] || m[2] || m[3];
        }
      return videoIdFromUrl() || videoIdFromSegments();
    }
    // Last resort for players without any link (ads, some shared videos): the
    // segments a playing video fetched carry the file name of one of its DASH
    // streams, so the newest segment names point at the manifest they belong to.
    function videoIdFromSegments() {
      const names = performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .filter((u) => /\.fbcdn\.net\//i.test(u) && /\.mp4(?:[?#]|$)/i.test(u))
        .reverse()
        .map(fileNameOf);
      for (const name of names) for (const [id, entry] of videos) if (entry.dash && entry.dash.includes(name)) return id;
      return null;
    }
    async function downloadVideo(video) {
      scanPageData();
      const id = videoIdOf(video);
      if (!id) throw new Error("Không tìm được ID video");
      const data = videos.get(id);
      const url = data && bestVideoUrl(data);
      if (!url) throw new Error("Chưa có dữ liệu video này — cuộn lại hoặc tải lại trang");
      await scSaveUrl(url, `fb_${safeName(mediaOwner(video, id, data.ownerId))}_${id}.mp4`);
    }
    // Facebook lays a transparent click layer (it opens the video) over feed
    // players, covering anything placed inside them. The buttons therefore live
    // in <body> as fixed elements, kept on each video's top-right corner and
    // hidden when the video is off screen or under another layer (a dialog).
    const videoButtons = new Map(); // video -> button
    function placeVideoButtons() {
      for (const [video, button] of videoButtons) {
        if (!video.isConnected) {
          button.remove();
          videoButtons.delete(video);
          continue;
        }
        const r = video.getBoundingClientRect();
        const x = r.right - 44;
        const y = Math.max(r.top + 8, 8);
        let visible =
          !isStoryPage() && r.width >= 200 && r.height >= 150 && r.top < innerHeight - 40 && r.bottom > y + 40 && r.right > 0 && r.left < innerWidth;
        if (visible) {
          // Hidden under a dialog, the sticky header or navigation that does not
          // hold the video; the player's own click layer does not count.
          const top = document.elementsFromPoint(x + 16, y + 16).find((el) => el !== button && !button.contains(el));
          const layer = top && top.closest('[role="dialog"],[role="banner"],[role="navigation"]');
          visible = !!top && (!layer || layer.contains(video));
        }
        if (!visible) {
          button.style.setProperty("display", "none", "important");
          continue;
        }
        button.style.removeProperty("display");
        button.style.left = `${Math.round(x)}px`;
        button.style.top = `${Math.round(y)}px`;
      }
    }
    let placeFrame = 0;
    const schedulePlaceVideoButtons = () => {
      if (!placeFrame)
        placeFrame = requestAnimationFrame(() => {
          placeFrame = 0;
          placeVideoButtons();
        });
    };
    window.addEventListener("scroll", schedulePlaceVideoButtons, { capture: true, passive: true });
    window.addEventListener("resize", schedulePlaceVideoButtons, { passive: true });
    // Players also move without scrolling (feed inserts, autoplay resizing).
    setInterval(() => videoButtons.size && placeVideoButtons(), 1000);

    // Reel grids (a profile's Reels tab): thumbnail links to /reel/<id> whose
    // video data the page already loaded; each tile gets an overlay button.
    function decorateReelTiles() {
      document.querySelectorAll('a[href*="/reel/"]:not([data-sc-reel])').forEach((link) => {
        const id = (link.getAttribute("href").match(/\/reel\/(\d+)/) || [])[1];
        const img = link.querySelector("img");
        if (!id || link.querySelector("video")) return void (link.dataset.scReel = "0");
        if (!img) return;
        const r = img.getBoundingClientRect();
        if (r.width < 120 || r.height < 120) return;
        link.dataset.scReel = "1";
        if (getComputedStyle(link).position === "static") link.style.position = "relative";
        const button = scButton("overlay", "download", "Tải reel (nét nhất, không tiếng)");
        button.classList.add("sc-fb-reel-tile-dl");
        const stop = (e) => {
          e.preventDefault();
          e.stopPropagation();
        };
        ["pointerdown", "mousedown", "mouseup", "dblclick"].forEach((type) => button.addEventListener(type, stop, true));
        button.addEventListener(
          "click",
          (e) => {
            stop(e);
            scRun(button, async () => {
              scanPageData();
              const data = videos.get(id);
              const url = data && bestVideoUrl(data);
              if (!url) throw new Error("Chưa có dữ liệu reel này — cuộn lại hoặc mở reel rồi thử lại");
              await scSaveUrl(url, `fb_${safeName(mediaOwner(link, id, data.ownerId))}_${id}.mp4`);
            });
          },
          true,
        );
        link.append(button);
      });
    }

    function decorateVideos() {
      if (isStoryPage()) return;
      document.querySelectorAll("video:not([data-sc-video])").forEach((video) => {
        const r = video.getBoundingClientRect();
        if (r.width < 200 || r.height < 150) return;
        video.dataset.scVideo = "1";
        const button = scButton("overlay", "download", "Tải video (nét nhất, không tiếng)");
        button.classList.add("sc-fb-video-dl");
        const stop = (e) => {
          e.preventDefault();
          e.stopPropagation();
        };
        ["pointerdown", "mousedown", "mouseup", "dblclick"].forEach((type) => button.addEventListener(type, stop, true));
        button.addEventListener(
          "click",
          (e) => {
            stop(e);
            scRun(button, () => downloadVideo(video));
          },
          true,
        );
        document.body.append(button);
        videoButtons.set(video, button);
      });
      placeVideoButtons();
    }

    // Look comes from the shared kit; only placement and Facebook's icon colour here.
    GM_addStyle(
      ".sc-in.sc-facebook-quick-save{position:absolute;right:46px;top:1px;z-index:100;color:var(--secondary-icon,currentColor)!important}" +
        ".sc-in.sc-facebook-quick-unsave{color:var(--secondary-icon,currentColor)!important}" +
        "#sc-facebook-story-dl,#sc-fb-photo-viewer-dl,#sc-fb-photo-viewer-all{position:fixed;z-index:2147483647}" +
        ".sc-in.sc-facebook-quick-set{position:absolute;right:80px;top:1px;z-index:100;color:var(--secondary-icon,currentColor)!important}" +
        ".sc-ov.sc-fb-photo-dl,.sc-ov.sc-fb-reel-tile-dl{right:8px;top:8px}.sc-ov.sc-fb-video-dl{position:fixed;z-index:2147483646}",
    );

    scWatchDom(() => {
      scanPageData();
      decoratePhotos();
      decorateVideos();
      decorateReelTiles();
      syncViewerButton();
      decorateQuickSave();
      decorateSets();
      decorateQuickUnsave();
      syncStoryButton();
    });
  })();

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

// TikTok: download buttons in the feed's action bar (For You, Following, a
// video page) and on grid tiles (profile, explore, search). Videos save the
// largest bitrateInfo entry (e.g. 1080p H.265, with sound, no watermark)
// instead of playAddr (often 540p); photo posts save every image.
// Item data comes from the page: the first-load JSON and the item_list /
// search / detail API responses (the approach the Social AIO extension uses).
location.hostname.endsWith("tiktok.com") &&
  (() => {
    "use strict";

    const items = new Map(); // post id and video id -> itemStruct
    function remember(item) {
      if (!item || !item.id || !(item.video || item.imagePost)) return;
      items.set(String(item.id), item);
      if (item.video && item.video.id) items.set(String(item.video.id), item);
      if (items.size > 4000) items.delete(items.keys().next().value);
    }
    function scanApi(text) {
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return;
      }
      const list = data.itemList || data.item_list || data.items || (Array.isArray(data.data) ? data.data : []);
      for (const entry of list) remember((entry && entry.item) || entry);
      if (data.itemInfo) remember(data.itemInfo.itemStruct);
      // story/batch/item_list nests one item list per author.
      for (const value of Object.values(data))
        if (Array.isArray(value))
          for (const group of value) {
            const nested = group && (group.itemList || group.item_list || group.items);
            if (Array.isArray(nested)) nested.forEach((entry) => remember((entry && entry.item) || entry));
          }
    }
    function scanPageData() {
      const script = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
      if (!script || script.dataset.scScanned === script.textContent.length.toString()) return;
      script.dataset.scScanned = script.textContent.length.toString();
      try {
        const scope = JSON.parse(script.textContent).__DEFAULT_SCOPE__ || {};
        remember(scope["webapp.video-detail"]?.itemInfo?.itemStruct);
      } catch {}
    }

    // Page hook at document-start, before TikTok keeps its own fetch reference.
    (() => {
      const page = unsafeWindow;
      if (page.__scTiktokHook) return;
      page.__scTiktokHook = true;
      const wanted = (url) => /\/api\//.test(url) && /item_list|search|item\/detail|related/.test(url);
      const pageFetch = page.fetch.bind(page);
      page.fetch = async (input, init) => {
        const res = await pageFetch(input, init);
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (wanted(url))
          res
            .clone()
            .text()
            .then(scanApi)
            .catch(() => {});
        return res;
      };
      const open = page.XMLHttpRequest.prototype.open;
      page.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        if (wanted(String(url)))
          this.addEventListener(
            "loadend",
            () => {
              try {
                if (this.responseType === "" || this.responseType === "text") scanApi(this.responseText);
              } catch {}
            },
            { once: true },
          );
        return open.call(this, method, url, ...rest);
      };
    })();

    const safeName = (s) => String(s).replace(/[\\/:*?"<>|]/g, "_");
    const area = (play) => (play.Width || 0) * (play.Height || 0);
    // The sharpest stream: largest bitrateInfo picture, then highest bitrate.
    function bestVideoUrl(video) {
      const best = [...(video.bitrateInfo || [])]
        .filter((b) => b.PlayAddr && b.PlayAddr.UrlList && b.PlayAddr.UrlList.length)
        .sort((a, b) => area(b.PlayAddr) - area(a.PlayAddr) || (b.Bitrate || 0) - (a.Bitrate || 0))[0];
      return (best && best.PlayAddr.UrlList[0]) || video.playAddr || video.downloadAddr || null;
    }
    // tt_<username>_<post id>.mp4, or tt_<username>_<post id>_<n>.<ext> for photos.
    async function downloadItem(id) {
      scanPageData();
      const item = items.get(String(id));
      if (!item) throw new Error("Chưa có dữ liệu bài này — cuộn lại hoặc mở bài rồi thử lại");
      const user = safeName((item.author && (item.author.uniqueId || item.author.id)) || "tiktok");
      const images = item.imagePost && item.imagePost.images;
      if (images && images.length) {
        for (const [index, image] of images.entries()) {
          const url = image.imageURL && image.imageURL.urlList && image.imageURL.urlList[0];
          if (!url) continue;
          const ext = (new URL(url).pathname.match(/\.(jpe?g|png|webp|heic)/i) || [, "jpg"])[1].toLowerCase();
          await scSaveUrl(url, `tt_${user}_${item.id}_${index + 1}.${ext}`, { skipSaved: images.length > 1 });
        }
        return;
      }
      const url = item.video && bestVideoUrl(item.video);
      if (!url) throw new Error("Không có link video");
      // The video CDN answers 403 without TikTok's cookies and Referer.
      await scSaveUrl(url, `tt_${user}_${item.id}.mp4`, { referer: `${location.origin}/` });
    }

    const idFromHref = (href) => ((href || "").match(/\/(?:video|photo)\/(\d+)/) || [])[1] || null;
    const stopEvents = (button) => {
      const stop = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };
      ["pointerdown", "mousedown", "mouseup", "dblclick"].forEach((type) => button.addEventListener(type, stop, true));
      return stop;
    };

    // Feed items (For You, Following, a video page): first in the action bar.
    // The check is on the bar itself, not a mark on the post: on a video page
    // TikTok re-renders the first post's bar after load, dropping the button.
    function decorateFeed() {
      document.querySelectorAll('article, [data-e2e="recommend-list-item-container"]').forEach((post) => {
        const bar = post.querySelector('[class*="SectionActionBarContainer"]');
        if (!bar || bar.querySelector(".sc-tt-action") || !post.querySelector('[data-e2e="feed-video"], [id*="xgwrapper"]')) return;
        const button = scButton("inline", "download", "Tải video/ảnh (bản nét nhất)");
        button.classList.add("sc-tt-action");
        const stop = stopEvents(button);
        button.addEventListener(
          "click",
          (e) => {
            stop(e);
            scRun(button, () => {
              // Resolved at click time: TikTok recycles feed containers.
              const id =
                post.querySelector('[id*="xgwrapper"]')?.id.split("-").at(-1) ||
                idFromHref(post.querySelector('a[href*="/video/"], a[href*="/photo/"]')?.getAttribute("href")) ||
                idFromHref(location.pathname);
              if (!id) throw new Error("Không tìm được ID video");
              return downloadItem(id);
            });
          },
          true,
        );
        bar.prepend(button);
      });
    }

    // Browse mode (a post opened from a profile/explore grid): an overlay at
    // the top-right corner of the shown video/photo. The media fills the whole
    // stage with object-fit: contain, so the corner is computed from its
    // natural size. The id comes from the URL at click time.
    let browseButton = null;
    function decorateBrowse() {
      const stage = document.querySelector('[data-e2e="browse-video"], [class*="DivPhotoVideoContainer"]');
      if (!stage || !idFromHref(location.pathname)) return void browseButton?.remove();
      const box = stage.getBoundingClientRect();
      if (!box.width || !box.height) return;
      if (!browseButton) {
        browseButton = scButton("overlay", "download", "Tải video/ảnh (bản nét nhất)");
        browseButton.classList.add("sc-tt-browse");
        const stop = stopEvents(browseButton);
        browseButton.addEventListener(
          "click",
          (e) => {
            stop(e);
            scRun(browseButton, () => downloadItem(idFromHref(location.pathname)));
          },
          true,
        );
      }
      if (browseButton.parentElement !== stage) {
        if (getComputedStyle(stage).position === "static") stage.style.position = "relative";
        stage.append(browseButton);
      }
      const media = document
        .elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        .find((el) => (el.tagName === "VIDEO" && el.videoWidth) || (el.tagName === "IMG" && el.naturalWidth && stage.contains(el)));
      const [w, h] = media ? (media.tagName === "VIDEO" ? [media.videoWidth, media.videoHeight] : [media.naturalWidth, media.naturalHeight]) : [9, 16];
      const shown = w * Math.min(box.width / w, box.height / h);
      browseButton.style.right = `${Math.max(0, (box.width - shown) / 2) + 12}px`;
    }
    window.addEventListener("resize", () => decorateBrowse());

    // Story viewer (#stories-player, opened from an avatar): an overlay below
    // the card's header. The URL follows the story shown (/video/<id> or
    // /photo/<id>) and the items come from the story/item_list responses.
    let storyButton = null;
    function decorateStory() {
      const card = document.querySelector('#stories-player [class*="SectionMediaCardContainer"]');
      if (!card || !idFromHref(location.pathname)) return void storyButton?.remove();
      if (!storyButton) {
        storyButton = scButton("overlay", "download", "Tải story (bản nét nhất)");
        storyButton.classList.add("sc-tt-browse", "sc-tt-story");
        const stop = stopEvents(storyButton);
        storyButton.addEventListener(
          "click",
          (e) => {
            stop(e);
            scRun(storyButton, () => downloadItem(idFromHref(location.pathname)));
          },
          true,
        );
      }
      if (storyButton.parentElement !== card) {
        if (getComputedStyle(card).position === "static") card.style.position = "relative";
        card.append(storyButton);
      }
    }

    // Grid tiles (profile, explore, search, "you may like"): overlay buttons.
    function decorateTiles() {
      document.querySelectorAll('a[href*="/video/"]:not([data-sc-tt]), a[href*="/photo/"]:not([data-sc-tt])').forEach((link) => {
        const id = idFromHref(link.getAttribute("href"));
        if (!id || link.closest("article, [data-e2e='recommend-list-item-container']")) return void (link.dataset.scTt = "0");
        // The largest media: profile tiles hold a zero-height <picture> next to
        // the <img>/<canvas> that are actually shown.
        const size = [...link.querySelectorAll("img, video, picture, canvas")]
          .map((el) => el.getBoundingClientRect())
          .sort((a, b) => b.width * b.height - a.width * a.height)[0];
        if (!size || size.width < 100 || size.height < 100) return;
        link.dataset.scTt = "1";
        const tile = link.parentElement || link;
        if (getComputedStyle(tile).position === "static") tile.style.position = "relative";
        const button = scButton("overlay", "download", "Tải video/ảnh (bản nét nhất)");
        button.classList.add("sc-tt-tile");
        const stop = stopEvents(button);
        button.addEventListener(
          "click",
          (e) => {
            stop(e);
            scRun(button, () => downloadItem(id));
          },
          true,
        );
        tile.append(button);
      });
    }

    // TikTok's own action buttons are 48px grey circles with white icons.
    GM_addStyle(
      ".sc-in.sc-tt-action{width:48px!important;height:48px!important;margin-bottom:12px!important;background:rgba(127,127,127,.22)!important;color:#fff!important}.sc-in.sc-tt-action:hover{background:rgba(127,127,127,.36)!important}.sc-ov.sc-tt-tile{right:8px;top:8px;z-index:2!important}.sc-ov.sc-tt-browse{top:72px;z-index:5!important;width:52px!important;height:52px!important}.sc-ov.sc-tt-browse .sc-icon{width:28px;height:28px}.sc-ov.sc-tt-story{top:100px;right:16px;z-index:10!important}",
    );

    scWatchDom(() => {
      scanPageData();
      decorateFeed();
      decorateBrowse();
      decorateStory();
      decorateTiles();
    });
  })();

// YouTube: a download button on the watch page and on Shorts that hands the
// link to ytg.exe (D:/AgentWorks/yt-dlp-gui), the command-line twin of the
// yt-dlp GUI. A browser cannot start programs, so the button opens
// ytg:<url-encoded link>; Windows runs tools/ytg/ytg-handler.ps1 for that
// scheme (registered once with tools/ytg/ytg-protocol.reg), which starts
// ytg in a console window showing the progress. Quality and folder come from
// ytg's own settings.
location.hostname.endsWith("youtube.com") &&
  (() => {
    "use strict";

    // The video on screen, as a clean link: watch?v=<id> or shorts/<id>.
    function currentVideoUrl() {
      const shorts = location.pathname.match(/^\/shorts\/([\w-]{6,})/);
      if (shorts) return `https://www.youtube.com/shorts/${shorts[1]}`;
      const id = new URLSearchParams(location.search).get("v");
      return id ? `https://www.youtube.com/watch?v=${id}` : null;
    }

    function ytgButton(extraClass) {
      const button = scButton("inline", "download", "Tải bằng ytg (yt-dlp)");
      button.classList.add("sc-yt", extraClass);
      button.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          e.stopPropagation();
          const url = currentVideoUrl();
          if (!url) return void scSetState(button, "error", "Không thấy link video");
          // Chrome asks once whether to open ytg; nothing reports back, so
          // the button only confirms that the link was handed over.
          // Launch from a hidden frame, not by navigating the tab: Opera
          // closed the YouTube tab after handing location.href to ytg.
          const frame = document.createElement("iframe");
          frame.style.display = "none";
          frame.src = `ytg:${encodeURIComponent(url)}`;
          document.body.append(frame);
          setTimeout(() => frame.remove(), 5000);
          scSetState(button, "done", "Đã gửi sang ytg — xem tiến trình trong cửa sổ console");
        },
        true,
      );
      return button;
    }

    function decorate() {
      // Watch page: after Like/Share in the row under the title.
      const row = document.querySelector("ytd-watch-metadata #top-level-buttons-computed");
      if (row && !row.querySelector(".sc-yt")) row.append(ytgButton("sc-yt-watch"));
      // Shorts: first in each reel's action column (only the active reel is
      // on screen; the link is read from the URL at click time).
      // Like YouTube's own items: a round button with a label underneath.
      document.querySelectorAll("reel-action-bar-view-model").forEach((bar) => {
        if (bar.querySelector(".sc-yt")) return;
        const item = document.createElement("div");
        item.className = "sc-yt-item";
        const label = document.createElement("span");
        label.textContent = "Tải";
        item.append(ytgButton("sc-yt-shorts"), label);
        bar.prepend(item);
      });
    }

    // Measured from YouTube's own buttons: 36 px grey pills on watch pages;
    // on Shorts 48 px circles (white 10 % fill, #f1f1f1 icon), a 12/18 px
    // label 4 px below and 8 px to the next item.
    GM_addStyle(
      ".sc-in.sc-yt-watch{width:36px!important;height:36px!important;margin-left:8px!important;background:var(--yt-spec-badge-chip-background,rgba(127,127,127,.2))!important;color:var(--yt-spec-text-primary,currentColor)!important}" +
        ".sc-in.sc-yt-watch:hover{background:var(--yt-spec-10-percent-layer,rgba(127,127,127,.32))!important}" +
        ".sc-in.sc-yt-watch .sc-icon{width:20px;height:20px}" +
        ".sc-yt-item{display:flex;flex-direction:column;align-items:center;padding-bottom:8px;color:#f1f1f1;font:12px/18px Roboto,Arial,sans-serif}" +
        ".sc-yt-item>span{margin-top:4px}" +
        ".sc-in.sc-yt-shorts{width:48px!important;height:48px!important;background:rgba(255,255,255,.1)!important;color:#f1f1f1!important}" +
        ".sc-in.sc-yt-shorts:hover{background:rgba(255,255,255,.2)!important}" +
        ".sc-in.sc-yt-shorts[data-state=done],.sc-in.sc-yt-watch[data-state=done]{color:#1d9e5f!important}" +
        ".sc-in.sc-yt-shorts[data-state=error],.sc-in.sc-yt-watch[data-state=error]{color:#e0393e!important}" +
        ".sc-in.sc-yt-shorts .sc-icon{width:24px;height:24px}",
    );

    scWatchDom(decorate);
  })();
