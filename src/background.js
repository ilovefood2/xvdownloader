/*
 * X Video Downloader — background service worker
 *
 * Resolves a tweet's video to a direct MP4 URL using X's public syndication
 * endpoint (cdn.syndication.twimg.com/tweet-result), then hands the URL to the
 * downloads API.
 */
"use strict";

// YouTube's InnerTube player endpoint (youtubei/v1/player) returns HTTP 403 to
// any request that carries an Origin header — and Chrome forces an
// `Origin: chrome-extension://<id>` header onto every fetch the service worker
// makes (it's a forbidden header, so it can't be removed from fetch() itself).
// Strip it via declarativeNetRequest, scoped to the player endpoint and excluded
// for youtube.com-initiated requests so the user's own YouTube playback is
// untouched. Media requests get their own per-download rule below.
const YT_ORIGIN_RULE_ID = 4801;
async function ensureYouTubeOriginRule() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [YT_ORIGIN_RULE_ID],
      addRules: [
        {
          id: YT_ORIGIN_RULE_ID,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "origin", operation: "remove" }],
          },
          condition: {
            urlFilter: "||youtube.com/youtubei/v1/player",
            excludedInitiatorDomains: ["youtube.com"],
          },
        },
      ],
    });
  } catch (e) {
    console.warn("[XVD] could not register YouTube origin rule:", e.message);
  }
}
ensureYouTubeOriginRule();

// Many generic video CDNs (e.g. Referer-gated HLS sites) reject requests that
// don't carry the page's Referer/Origin, so an extension fetch gets a 403. We
// spoof those headers for the duration of a download — scoped to the extension's
// own tab-less requests (tabIds:[-1]) so normal browsing is never affected, and
// to the media host so unrelated downloads are untouched.
const MEDIA_REFERER_RULE_BASE = 5000;
const MEDIA_REFERER_RULE_SPAN = 2000;

function mediaRefererRuleId(jobId) {
  return MEDIA_REFERER_RULE_BASE + (Math.abs(jobId) % MEDIA_REFERER_RULE_SPAN);
}

// Derive the host plus a coarse parent domain (so segments served from a sibling
// subdomain still match), for use as declarativeNetRequest `requestDomains`.
function mediaRuleDomains(urls) {
  const domains = new Set();
  for (const url of urls) {
    if (!url) continue;
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (!host) continue;
      domains.add(host);
      const parts = host.split(".");
      if (parts.length >= 3) domains.add(parts.slice(-2).join("."));
    } catch {
      /* ignore unparseable urls */
    }
  }
  return [...domains];
}

async function setMediaRefererRule(jobId, pageUrl, urls) {
  try {
    new URL(pageUrl); // validate
  } catch {
    return false;
  }
  const requestDomains = mediaRuleDomains(urls);
  if (!requestDomains.length) return false;

  try {
    const id = mediaRefererRuleId(jobId);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [
        {
          id,
          priority: 2,
          action: {
            type: "modifyHeaders",
            // Set the page Referer, and REMOVE the Origin header entirely.
            // Chrome forces an `Origin: chrome-extension://<id>` onto our
            // fetches, and many media CDNs (TikTok, YouTube) return 403 to any
            // request carrying an Origin — native players send none for media.
            requestHeaders: [
              { header: "referer", operation: "set", value: pageUrl },
              { header: "origin", operation: "remove" },
            ],
          },
          condition: {
            tabIds: [-1],
            requestDomains,
          },
        },
      ],
    });
    return true;
  } catch (e) {
    console.warn("[XVD] could not set media referer rule:", e.message);
    return false;
  }
}

async function clearMediaRefererRule(jobId) {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [mediaRefererRuleId(jobId)],
    });
  } catch {
    /* ignore */
  }
}

/**
 * Token expected by the syndication endpoint. Derived purely from the tweet id
 * (same algorithm the X web widget uses).
 */
function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, "");
}

/** True when an array looks like a list of media variants. */
function isVariantList(arr) {
  return (
    Array.isArray(arr) &&
    arr.some((v) => v && (v.content_type || v.type) && v.url)
  );
}

/**
 * Collect every video variant list found anywhere in the tweet payload.
 *
 * The syndication payload nests media in different places depending on the
 * tweet (mediaDetails, extended_entities, quoted_tweet, sensitive-media
 * wrappers, cards, …), so we recursively walk the whole object and pick up any
 * `variants` / `video_info.variants` array we encounter, deduped by URL.
 */
function collectVideos(data) {
  const videos = [];
  const seen = new Set();

  const add = (variants) => {
    if (!isVariantList(variants)) return;
    const key = variants.map((v) => v && v.url).join("|");
    if (seen.has(key)) return;
    seen.add(key);
    videos.push(variants);
  };

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node.video_info) add(node.video_info.variants);
    add(node.variants);
    for (const key in node) visit(node[key]);
  };

  visit(data);
  return videos;
}

/** Pick the highest-bitrate MP4 url from a list of variants. */
function bestMp4(variants) {
  const mp4s = variants.filter(
    (v) => v && (v.content_type === "video/mp4" || v.type === "video/mp4") && v.url
  );
  if (!mp4s.length) return null;
  mp4s.sort(
    (a, b) => (b.bitrate || b.bit_rate || 0) - (a.bitrate || a.bit_rate || 0)
  );
  return mp4s[0].url;
}

/** Find the HLS (m3u8) playlist url among a list of variants, if any. */
function getHls(variants) {
  const m = variants.find(
    (v) =>
      v &&
      v.url &&
      (/mpegurl/i.test(v.content_type || v.type || "") ||
        /\.m3u8(\?|$)/i.test(v.url))
  );
  return m ? m.url : null;
}

/** Pick the best MP4 and the HLS playlist (kept so HLS can serve as fallback). */
function pickSource(lists, index) {
  const chosen = lists[Math.min(index || 0, lists.length - 1)];
  let mp4 = bestMp4(chosen);
  for (let i = 0; !mp4 && i < lists.length; i++) mp4 = bestMp4(lists[i]);

  let hls = getHls(chosen);
  for (let i = 0; !hls && i < lists.length; i++) hls = getHls(lists[i]);

  return { url: mp4 || null, hls: hls || null };
}

async function resolveVideoUrl(tweetId, index) {
  const token = syndicationToken(tweetId);
  const url =
    "https://cdn.syndication.twimg.com/tweet-result?id=" +
    encodeURIComponent(tweetId) +
    "&token=" +
    encodeURIComponent(token) +
    "&lang=en";

  const resp = await fetch(url, {
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error("Syndication HTTP " + resp.status);
  }
  const data = await resp.json();

  // Sensitive / protected / deleted tweets come back as a tombstone with no
  // media; surface that instead of a generic "no video".
  if (data.__typename === "TweetTombstone" || data.tombstone) {
    throw new Error("Tweet unavailable (sensitive or protected)");
  }

  const videos = collectVideos(data);
  if (!videos.length) throw new Error("No video found");

  const src = pickSource(videos, index);
  return {
    url: src.url,
    hls: src.hls,
    text: typeof data.text === "string" ? data.text : "",
    author: (data.user && data.user.screen_name) || "",
  };
}

/** Resolve from variants sniffed off X's API by the content script. */
function resolveFromCached(cached, index) {
  const lists = (cached && cached.lists) || [];
  if (!lists.length) throw new Error("No video found");

  const src = pickSource(lists, index);
  return { url: src.url, hls: src.hls, text: cached.text || "", author: "" };
}

/** Turn arbitrary tweet text into a safe, readable filename fragment. */
function sanitizeName(s) {
  return (s || "")
    .replace(/https?:\/\/\S+/g, " ") // drop t.co / other links
    .replace(/[@#]/g, "") // drop handle/hashtag sigils
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "") // characters illegal in filenames
    .replace(/\p{Cf}/gu, "") // Chrome rejects invisible format controls in download filenames
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "")
    .replace(/&gt;/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildFilename(meta, tweetId, ext) {
  const author = sanitizeName(meta.author);
  let title = sanitizeName(meta.text);
  if (title.length > 80) title = title.slice(0, 80).trim();

  // Prefer "author - tweet text"; fall back gracefully when text is empty.
  let base = [author, title].filter(Boolean).join(" - ");
  if (!base) base = `x_${tweetId}`;

  // Append the tweet id so names stay unique across similar tweets.
  base = `${base} (${tweetId})`;

  // Guard against an over-long path component.
  if (base.length > 150) base = base.slice(0, 150).trim();
  return `${base}.${ext || "mp4"}`;
}

// --- HLS assembly via an offscreen document -------------------------------
// Service workers can't create blob URLs, so segment merging happens in an
// offscreen document (which also gets host-permission CORS for fetches).
let creatingOffscreen = null;
const OFFSCREEN_VERSION = "1.11.59";

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "XVD_OFFSCREEN_VERSION",
        target: "offscreen",
      });
      if (response?.version === OFFSCREEN_VERSION) return;
    } catch {
      /* stale offscreen document has no version responder */
    }
    await chrome.offscreen.closeDocument();
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: `src/offscreen.html?v=${OFFSCREEN_VERSION}`,
      reasons: ["BLOBS"],
      justification: "Merge HLS video segments into a downloadable file.",
    });
  }
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

// Fetch the media in the offscreen document and get back a blob URL to
// download. Handles both direct MP4 and HLS.
async function prepareViaOffscreen(meta, jobId, credentials, options = {}) {
  await ensureOffscreen();
  // No overall timeout here: a download can be paused indefinitely by the user.
  // Per-request timeouts in the offscreen doc still guard against dead requests.
  const res = await chrome.runtime.sendMessage({
    type: "XVD_PREPARE",
    target: "offscreen",
    jobId,
    direct: meta.url || null,
    directSingleGet: meta.directSingleGet === true,
    hls: meta.hls || null,
    mux: meta.mux || null,
    credentials,
    allowTsFallback: options.allowTsFallback === true,
  });
  if (!res || !res.ok) throw new Error((res && res.error) || "Download failed");
  return res; // { ok, blobUrl, ext }
}

// Revoke blob URLs once their download settles so memory is reclaimed.
const pendingRevokes = new Map(); // downloadId -> blobUrl
const pendingDownloadSettlements = new Map(); // downloadId -> { resolve, reject }

function revokePendingBlob(downloadId) {
  const blobUrl = pendingRevokes.get(downloadId);
  if (!blobUrl) return;
  pendingRevokes.delete(downloadId);
  chrome.runtime
    .sendMessage({ type: "XVD_REVOKE", target: "offscreen", blobUrl })
    .catch(() => {});
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !delta.state) return;
  const state = delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;

  revokePendingBlob(delta.id);

  const settlement = pendingDownloadSettlements.get(delta.id);
  if (settlement) {
    pendingDownloadSettlements.delete(delta.id);
    if (state === "complete") settlement.resolve();
    else settlement.reject(new Error(delta.error?.current || "Browser download interrupted"));
  }
});

function waitForDownloadSettlement(downloadId) {
  return new Promise((resolve, reject) => {
    pendingDownloadSettlements.set(downloadId, { resolve, reject });
    chrome.downloads.search({ id: downloadId }, (items) => {
      const item = items && items[0];
      if (!item || item.state === "in_progress") return;

      const pending = pendingDownloadSettlements.get(downloadId);
      if (!pending) return;
      pendingDownloadSettlements.delete(downloadId);
      revokePendingBlob(downloadId);
      if (item.state === "complete") pending.resolve();
      else pending.reject(new Error(item.error || "Browser download interrupted"));
    });
  });
}

async function startDownload(meta, tweetId, jobId) {
  if (!meta.url && !meta.hls) throw new Error("No downloadable video found");

  console.log("[XVD] preparing", {
    via: meta.url ? "direct" : "hls",
    src: meta.url || meta.hls,
  });

  // X CDN URLs are self-authorizing; cookies break CORS on ACAO: * responses.
  const prepared = await prepareViaOffscreen(meta, jobId, "omit");
  const filename = buildFilename(meta, tweetId, prepared.ext);

  const download = await new Promise((resolve) =>
    chrome.downloads.download(
      { url: prepared.blobUrl, filename, saveAs: false },
      (id) => resolve({ id, error: chrome.runtime.lastError && chrome.runtime.lastError.message })
    )
  );
  if (download.id == null) throw new Error(download.error || "Download blocked");
  const id = download.id;
  pendingRevokes.set(id, prepared.blobUrl);
  await waitForDownloadSettlement(id);
  return prepared.blobUrl;
}

async function startGenericDownload(meta, requestedFilename, jobId) {
  const source = {
    url: meta.url || null,
    directSingleGet: meta.directSingleGet === true,
    hls: meta.hls || null,
    mux: meta.mux || null,
  };
  // Most sites need cookies for restricted streams; YouTube's signed googlevideo
  // URLs are issued for an anonymous context and break if cookies are attached.
  let credentials = "include";

  if (meta.youtubeVideoId) {
    try {
      console.log("[XVD] resolving YouTube media", meta.youtubeVideoId);
      const resolved = await resolveYouTubeMedia(
        meta.youtubeVideoId,
        jobs.get(jobId)?.tabId,
        jobs.get(jobId)?.frameId,
        (text) => reportStage(jobId, text)
      );
      source.url = resolved.url || null;
      source.directSingleGet = resolved.directSingleGet === true;
      source.mux = resolved.mux || null;
      source.hls = null;
      credentials = "omit";
      reportStage(jobId, "Starting...");
    } catch (e) {
      console.warn("[XVD] YouTube resolver failed:", e.message);
      // Sniffed googlevideo URLs do not carry the fresh proof token. Retrying
      // one after authorization fails only adds a second, misleading HTTP 403.
      throw e;
    }
  }

  if (!source.url && !source.hls && !source.mux) {
    throw new Error("No downloadable video found");
  }

  console.log("[XVD] preparing generic media", {
    via: source.mux ? "mux" : source.hls ? "hls" : "direct",
    src: source.mux ? source.mux.videoUrl : source.hls || source.url,
  });

  // Spoof the page Referer and remove Chrome's forced extension Origin for
  // extension-owned media requests. This is scoped to the media host and to
  // tabless extension requests, so it does not affect the user's playback.
  const refererActive =
    meta.pageUrl
      ? await setMediaRefererRule(jobId, meta.pageUrl, [
          source.hls,
          source.url,
          // Include every mux mirror host so backups are Referer-spoofed too.
          ...((source.mux && source.mux.videoUrls) || [source.mux && source.mux.videoUrl]),
          ...((source.mux && source.mux.audioUrls) || [source.mux && source.mux.audioUrl]),
        ])
      : false;

  try {
    let prepared;
    try {
      prepared = await prepareViaOffscreen(
        {
          url: source.hls || source.mux ? null : source.url,
          directSingleGet: source.directSingleGet,
          hls: source.hls || null,
          mux: source.mux || null,
        },
        jobId,
        credentials,
        { allowTsFallback: true }
      );
    } catch (e) {
      if (source.mux && source.url) {
        // The adaptive remux failed (often ffmpeg OOM) — fall back to the
        // progressive MP4 so the download still succeeds at lower quality.
        console.log("[XVD] YouTube mux failed, falling back to progressive MP4:", e.message);
        prepared = await prepareViaOffscreen(
          { url: source.url, directSingleGet: source.directSingleGet, hls: null, mux: null },
          jobId,
          credentials
        );
      } else if (source.hls && source.url) {
        console.log("[XVD] generic HLS failed, falling back to direct media:", e.message);
        prepared = await prepareViaOffscreen({ url: source.url, hls: null }, jobId, credentials);
      } else {
        throw e;
      }
    }

    const filename = buildGenericFilename(requestedFilename, prepared.ext);

    const id = await new Promise((resolve) =>
      chrome.downloads.download(
        { url: prepared.blobUrl, filename, saveAs: false },
        resolve
      )
    );
    if (id == null) {
      throw new Error(
        (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
          "Download blocked"
      );
    }
    pendingRevokes.set(id, prepared.blobUrl);
    await waitForDownloadSettlement(id);
    return prepared.blobUrl;
  } finally {
    if (refererActive) await clearMediaRefererRule(jobId);
  }
}

function isHttpMediaUrl(url, extPattern) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("blob:") || url.startsWith("data:")) return false;

  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      extPattern.test(parsed.pathname + parsed.search)
    );
  } catch {
    return false;
  }
}

function isHttpUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

// Clamp a caller-supplied concurrent-thread count to a sane 1..6, or 0 when
// unset (meaning "use the downloader default").
function clampConcurrency(value) {
  const n = Math.floor(Number(value) || 0);
  if (n <= 0) return 0;
  return Math.min(6, Math.max(1, n));
}

// Build a deduped list of valid http(s) URLs for a stream, primary first, from a
// caller-supplied candidate list plus a guaranteed primary URL.
function sanitizeUrlList(list, primary) {
  const out = [];
  const add = (u) => {
    if (isHttpUrl(u) && !out.includes(u)) out.push(u);
  };
  add(primary);
  if (Array.isArray(list)) list.forEach(add);
  return out;
}

function isHttpMp4Url(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("blob:") || url.startsWith("data:")) return false;

  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      (/\.mp4(?:[/?#]|$)/i.test(parsed.pathname + parsed.search) ||
        isYouTubeProgressiveMp4(parsed) ||
        isTikTokMediaUrl(parsed))
    );
  } catch {
    return false;
  }
}

// TikTok serves MP4s from signed CDN URLs that carry no `.mp4` extension, so
// accept its known media hosts explicitly (the content script extracts the URL
// from the page's embedded JSON). Excludes the tiktok.com page host itself.
function isTikTokMediaUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  const isTikTokCdn =
    /(^|\.)tiktokcdn(-us|-eu)?\.com$/.test(host) ||
    /(^|\.)tiktokv\.com$/.test(host) ||
    /(^|\.)muscdn\.com$/.test(host) ||
    /(^|\.)byteoversea\.com$/.test(host) ||
    (/(^|\.)tiktok\.com$/.test(host) && host !== "tiktok.com" && host !== "www.tiktok.com");
  return isTikTokCdn && /\/(video|tos|aweme|obj)\//i.test(parsed.pathname);
}

function isYouTubeProgressiveMp4(parsed) {
  const itag = parsed.searchParams.get("itag") || "";
  const mime = parsed.searchParams.get("mime") || "";
  return (
    /(^|\.)googlevideo\.com$/i.test(parsed.hostname) &&
    /\/videoplayback$/i.test(parsed.pathname) &&
    /video\/mp4/i.test(mime) &&
    /^(18|22)$/i.test(itag)
  );
}

function isHttpHlsUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("blob:") || url.startsWith("data:")) return false;

  try {
    const parsed = new URL(url);
    if (/(^|\.)youtube\.com$/i.test(parsed.hostname) || parsed.hostname === "youtu.be") {
      return false; // YouTube media is resolved via the video id, not as HLS.
    }
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      (/\.m3u8(?:[/?#]|$)/i.test(parsed.pathname + parsed.search) ||
        /(?:^|\/)(?:master)?playlist(?:\/|$)/i.test(parsed.pathname) ||
        /(?:^|\/)hls(?:\/|$)/i.test(parsed.pathname) ||
        /(?:^|\/)m3u8(?:\/|$)/i.test(parsed.pathname))
    );
  } catch {
    return false;
  }
}

function sanitizeGenericName(value) {
  return String(value || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 150);
}

function buildGenericFilename(requestedFilename, ext) {
  const extension = (ext || "mp4").replace(/[^a-z0-9]/gi, "") || "mp4";
  let base = sanitizeGenericName(requestedFilename).replace(/\.[a-z0-9]{2,5}$/i, "");

  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) {
    base = "video";
  }

  return `${base}.${extension}`;
}

// Each YouTube authorization request gets a deadline: a stalled fetch must end
// in a named error instead of leaving the button on "Authorizing..." forever.
async function fetchYouTube(label, url, options, read, ms = 20000) {
  try {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
    if (!response.ok) throw new Error(label + " HTTP " + response.status);
    return await read(response);
  } catch (e) {
    if (e?.name === "TimeoutError") throw new Error(label + " timed out");
    if (e?.name === "TypeError") throw new Error(label + " request failed: " + e.message);
    throw e;
  }
}

// Tell the tab which authorization step is running, so a slow step is visible.
function reportStage(jobId, text) {
  const job = jobs.get(jobId);
  if (!job || job.tabId == null) return;
  chrome.tabs
    .sendMessage(job.tabId, { type: "XVD_STAGE", requestId: job.requestId, text })
    .catch(() => {});
}

function sanitizeYouTubeVideoId(value) {
  const id = String(value || "").trim();
  return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}

function decodeYouTubeString(value) {
  try {
    return JSON.parse(`"${String(value).replace(/"/g, '\\"')}"`);
  } catch {
    return String(value || "").replace(/\\\//g, "/");
  }
}

function extractYouTubeConfigValue(text, key) {
  const match = text.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`));
  return match ? decodeYouTubeString(match[1]) : "";
}

function extractYouTubeObjectAt(text, markerIndex) {
  const start = text.indexOf("{", markerIndex);
  if (start < 0) return "";

  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      return text.slice(start, i + 1);
    }
  }
  return "";
}

function extractYouTubePageConfig(text) {
  const contextIndex = text.indexOf('"INNERTUBE_CONTEXT"');
  const markerIndex = text.lastIndexOf("ytcfg.set(", contextIndex);
  if (contextIndex < 0 || markerIndex < 0) return null;

  try {
    return JSON.parse(extractYouTubeObjectAt(text, markerIndex));
  } catch {
    return null;
  }
}

function extractYouTubePlayerPath(text) {
  const jsUrl = extractYouTubeConfigValue(text, "jsUrl");
  if (jsUrl) return jsUrl;

  const playerUrl = extractYouTubeConfigValue(text, "PLAYER_JS_URL");
  if (playerUrl) return playerUrl;

  const match = text.match(/\/s\/player\/[^"']+\/base\.js/);
  return match ? decodeYouTubeString(match[0]) : "";
}

function extractSignatureTimestamp(text) {
  const match =
    text.match(/signatureTimestamp["']?\s*[:=]\s*(\d+)/) ||
    text.match(/\bsts["']?\s*[:=]\s*(\d+)/);
  const value = parseInt((match && match[1]) || "0", 10);
  // Real signature timestamps are ~5-digit day counts (e.g. 19800+). Reject
  // tiny incidental matches like `"sts":1` so we fall back to the player
  // base.js, which always carries the genuine value.
  return Number.isFinite(value) && value >= 10000 ? value : 0;
}

async function fetchYouTubePlayerSource(watchHtml) {
  const playerPath = extractYouTubePlayerPath(watchHtml);
  if (!playerPath) {
    return {
      playerUrl: "",
      playerJs: "",
      signatureTimestamp: extractSignatureTimestamp(watchHtml),
    };
  }

  const playerUrl = new URL(playerPath, "https://www.youtube.com").href;
  const playerJs = await fetchYouTube(
    "YouTube player script",
    playerUrl,
    { credentials: "omit", cache: "no-store" },
    (response) => response.text(),
    30000
  );
  return {
    playerUrl,
    playerJs,
    signatureTimestamp:
      extractSignatureTimestamp(watchHtml) || extractSignatureTimestamp(playerJs),
  };
}

function pickYouTubeProgressiveMp4(playerResponse) {
  const formats = playerResponse?.streamingData?.formats || [];
  const mp4s = formats
    .filter(
      (format) =>
        format?.url &&
        /video\/mp4/i.test(format.mimeType || "") &&
        format.audioQuality
    )
    .sort(
      (a, b) =>
        (Number(b.height) || 0) - (Number(a.height) || 0) ||
        (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)
    );

  return mp4s[0] || null;
}

// Prefer the highest reliable browser-muxable stream. H.264-in-MP4 is much more
// predictable in ffmpeg.wasm than AV1-in-MP4, and still beats YouTube's 360p
// progressive fallback. The muxer mounts inputs via WORKERFS, so only the muxed
// output occupies the 2 GB heap.
const YT_MAX_MUX_HEIGHT = 4320;
const YT_MAX_MUX_VIDEO_BYTES = 1280 * 1024 * 1024;
const YT_MUX_CHUNK_CONCURRENCY = 3;

function youtubeVideoCodecRank(format) {
  const mime = String(format?.mimeType || "").toLowerCase();
  if (mime.includes("avc1")) return 3;
  if (mime.includes("hvc1") || mime.includes("hev1")) return 2;
  if (mime.includes("av01")) return 1;
  return 0;
}

// Pick the best directly-fetchable video-only + audio-only MP4 streams for the
// offscreen ffmpeg step to merge. Prefer the most compatible codec first, then
// the highest resolution/bitrate that fits the memory budget.
function pickYouTubeAdaptiveMux(playerResponse) {
  const formats = playerResponse?.streamingData?.adaptiveFormats || [];
  const direct = (format) =>
    format && format.url && !format.signatureCipher && !format.cipher;
  const bytesOf = (format) => Number(format.contentLength) || 0;

  const videos = formats
    .filter(
      (format) =>
        direct(format) &&
        /video\/mp4/i.test(format.mimeType || "") &&
        (Number(format.height) || 0) <= YT_MAX_MUX_HEIGHT
    )
    .sort(
      (a, b) =>
        youtubeVideoCodecRank(b) - youtubeVideoCodecRank(a) ||
        (Number(b.height) || 0) - (Number(a.height) || 0) ||
        (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)
    );

  // Best quality within budget; if every stream is over/unknown, take the
  // smallest known size, else just the lowest resolution.
  const video =
    videos.find((f) => bytesOf(f) > 0 && bytesOf(f) <= YT_MAX_MUX_VIDEO_BYTES) ||
    videos
      .filter((f) => bytesOf(f) > 0)
      .sort((a, b) => bytesOf(a) - bytesOf(b))[0] ||
    videos[videos.length - 1];

  const audio = formats
    .filter(
      (format) => direct(format) && /audio\/mp4/i.test(format.mimeType || "")
    )
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0];

  if (!video || !audio) return null;
  return {
    videoUrl: video.url,
    audioUrl: audio.url,
    videoBytes: bytesOf(video),
    audioBytes: bytesOf(audio),
    chunkConcurrency: YT_MUX_CHUNK_CONCURRENCY,
  };
}

function parseYouTubeFormatUrl(format) {
  const cipher = new URLSearchParams(format?.signatureCipher || format?.cipher || "");
  const rawUrl = format?.url || cipher.get("url");
  if (!rawUrl) return null;

  try {
    return {
      format,
      url: new URL(rawUrl),
      signature: cipher.get("s") || "",
      signatureParam: cipher.get("sp") || "signature",
    };
  } catch {
    return null;
  }
}

function youtubeGvsContentBinding(pageConfig, videoId) {
  const experiments = JSON.stringify(pageConfig?.WEB_PLAYER_CONTEXT_CONFIGS || {});
  if (/html5_generate_content_po_token(?:%3D|=)true/i.test(experiments)) {
    return videoId;
  }
  return pageConfig?.INNERTUBE_CONTEXT?.client?.visitorData || videoId;
}

async function requestYouTubeHelper(
  tabId,
  frameId,
  contentBinding,
  player,
  nChallenges,
  sigChallenges,
  onStage
) {
  if (!Number.isInteger(tabId)) throw new Error("YouTube tab was unavailable");
  onStage("Getting token...");
  const tokenResult = await chrome.tabs.sendMessage(
    tabId,
    { type: "XVD_YOUTUBE_HELPER_PAGE", contentBinding },
    { frameId: Number.isInteger(frameId) ? frameId : 0 }
  );
  if (!tokenResult?.ok || !tokenResult.poToken) {
    throw new Error(tokenResult?.error || "YouTube proof-token helper failed");
  }

  if (!nChallenges.length && !sigChallenges.length) {
    return { poToken: tokenResult.poToken, nSolutions: {}, sigSolutions: {} };
  }
  onStage("Solving...");
  await ensureOffscreen();
  const solveResult = await chrome.runtime.sendMessage({
    type: "XVD_YOUTUBE_SOLVE",
    target: "offscreen",
    playerUrl: player.playerUrl,
    // Hand over the script already fetched here instead of downloading the
    // multi-megabyte player a second time in the offscreen document.
    playerJs: player.playerJs,
    nChallenges,
    sigChallenges,
  });
  if (!solveResult?.ok) {
    throw new Error(solveResult?.error || "YouTube player challenge solver failed");
  }
  return {
    poToken: tokenResult.poToken,
    nSolutions: solveResult.nSolutions || {},
    sigSolutions: solveResult.sigSolutions || {},
  };
}

async function authorizeYouTubeFormats(
  data,
  pageConfig,
  videoId,
  player,
  tabId,
  frameId,
  onStage
) {
  const formatEntries = [
    ...(data?.streamingData?.formats || []),
    ...(data?.streamingData?.adaptiveFormats || []),
  ]
    .map(parseYouTubeFormatUrl)
    .filter(Boolean);
  if (!formatEntries.length) throw new Error("No downloadable YouTube formats found");

  const nChallenges = [
    ...new Set(formatEntries.map((entry) => entry.url.searchParams.get("n")).filter(Boolean)),
  ];
  const sigChallenges = [
    ...new Set(formatEntries.map((entry) => entry.signature).filter(Boolean)),
  ];
  const helper = await requestYouTubeHelper(
    tabId,
    frameId,
    youtubeGvsContentBinding(pageConfig, videoId),
    player,
    nChallenges,
    sigChallenges,
    onStage
  );

  const authorizedByFormat = new Map();
  for (const entry of formatEntries) {
    if (entry.signature) {
      const solved = helper.sigSolutions?.[entry.signature];
      if (!solved) throw new Error("YouTube signature challenge could not be solved");
      entry.url.searchParams.set(entry.signatureParam, solved);
    }

    const nValue = entry.url.searchParams.get("n");
    if (nValue) {
      const solved = helper.nSolutions?.[nValue];
      if (!solved) throw new Error("YouTube stream challenge could not be solved");
      entry.url.searchParams.set("n", solved);
    }

    entry.url.searchParams.set("pot", helper.poToken);
    authorizedByFormat.set(entry.format, {
      ...entry.format,
      url: entry.url.href,
      cipher: null,
      signatureCipher: null,
    });
  }

  const mapFormats = (formats) =>
    (formats || []).map((format) => authorizedByFormat.get(format)).filter(Boolean);
  return {
    ...data,
    streamingData: {
      ...data.streamingData,
      formats: mapFormats(data.streamingData?.formats),
      adaptiveFormats: mapFormats(data.streamingData?.adaptiveFormats),
    },
  };
}

async function resolveYouTubeMedia(videoId, tabId, frameId, onStage = () => {}) {
  const id = sanitizeYouTubeVideoId(videoId);
  if (!id) throw new Error("Invalid YouTube video id");
  onStage("Loading player...");

  const watchUrl =
    "https://m.youtube.com/watch?v=" +
    encodeURIComponent(id) +
    "&app=m&bpctr=9999999999&has_verified=1";
  // Anonymous MWEB supplies normal HTTPS formats once each URL carries a fresh
  // proof-of-origin token. The signed-in WEB client now exposes only SABR.
  const watchHtml = await fetchYouTube(
    "YouTube watch page",
    watchUrl,
    {
      credentials: "omit",
      cache: "no-store",
      headers: {
        "Accept-Language": "en-US,en;q=0.9",
      },
    },
    (response) => response.text()
  );
  const pageConfig = extractYouTubePageConfig(watchHtml);
  const context = pageConfig?.INNERTUBE_CONTEXT;
  const apiKey = pageConfig?.INNERTUBE_API_KEY;
  const clientName = pageConfig?.INNERTUBE_CONTEXT_CLIENT_NAME;
  const clientVersion = pageConfig?.INNERTUBE_CONTEXT_CLIENT_VERSION;
  if (!context?.client || !apiKey || !clientVersion) {
    throw new Error("YouTube MWEB client configuration was not found");
  }
  const player = await fetchYouTubePlayerSource(watchHtml);
  const { signatureTimestamp } = player;

  const headers = {
    "Content-Type": "application/json",
    "X-Youtube-Client-Name": String(clientName || 2),
    "X-Youtube-Client-Version": clientVersion,
  };
  if (context.client.visitorData) {
    headers["X-Goog-Visitor-Id"] = context.client.visitorData;
  }

  const playerRequest = {
    context,
    videoId: id,
    playbackContext: {
      contentPlaybackContext: {
        html5Preference: "HTML5_PREF_WANTS",
        ...(signatureTimestamp ? { signatureTimestamp } : {}),
      },
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };
  let data = await fetchYouTube(
    "YouTube player",
    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=" +
      encodeURIComponent(apiKey),
    {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      headers,
      body: JSON.stringify(playerRequest),
    },
    (response) => response.json()
  );
  if (data?.playabilityStatus?.status === "LOGIN_REQUIRED" && Number.isInteger(tabId)) {
    onStage("Using signed-in session...");
    const session = await chrome.tabs.sendMessage(tabId, {
      type: "XVD_YOUTUBE_HELPER_PAGE",
      action: "player",
      playerRequest,
      apiKey,
    }, { frameId: Number.isInteger(frameId) ? frameId : 0 });
    if (!session?.ok || !session.playerResponse) {
      throw new Error(session?.error || "YouTube signed-in player request failed");
    }
    data = session.playerResponse;
    pageConfig.INNERTUBE_CONTEXT = session.context;
  }
  if (data?.playabilityStatus?.status && data.playabilityStatus.status !== "OK") {
    throw new Error(
      data.playabilityStatus.reason ||
        "YouTube player status " + data.playabilityStatus.status
    );
  }

  const authorized = await authorizeYouTubeFormats(
    data,
    pageConfig,
    id,
    player,
    tabId,
    frameId,
    onStage
  );

  // Prefer the higher-quality muxed adaptive streams (up to 4K). Keep the
  // progressive MP4, when present, as a fallback URL in case the in-browser
  // remux fails (e.g. ffmpeg runs out of memory).
  const progressive = pickYouTubeProgressiveMp4(authorized);
  const mux = pickYouTubeAdaptiveMux(authorized);

  if (mux) {
    return { mux, url: progressive ? progressive.url : null };
  }

  if (progressive) {
    return { url: progressive.url };
  }

  throw new Error("No downloadable YouTube MP4 found");
}

// Active jobs, so segment-progress from the offscreen doc can be forwarded to
// the tab/button that started the download.
let jobSeq = 0;
const jobs = new Map(); // jobId -> { tabId, requestId }

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Progress relayed from the offscreen document → forward to the origin tab.
  if (msg && msg.type === "XVD_PROGRESS") {
    const job = jobs.get(msg.jobId);
    if (job && job.tabId != null) {
      chrome.tabs
        .sendMessage(job.tabId, {
          type: "XVD_PROGRESS",
          requestId: job.requestId,
          done: msg.done,
          total: msg.total,
          phase: msg.phase,
        })
        .catch(() => {});
    }
    return false;
  }

  // Pause/resume/cancel from a button → look up the job and relay to offscreen.
  if (
    msg &&
    (msg.type === "XVD_PAUSE" ||
      msg.type === "XVD_RESUME" ||
      msg.type === "XVD_CANCEL")
  ) {
    for (const [jobId, job] of jobs) {
      if (job.requestId === msg.requestId) {
        chrome.runtime
          .sendMessage({ type: msg.type, target: "offscreen", jobId })
          .catch(() => {});
        break;
      }
    }
    return false;
  }

  if (msg && msg.type === "XVD_GENERIC_DOWNLOAD") {
    (async () => {
      const direct = isHttpMp4Url(msg.direct) ? msg.direct : null;
      const hls = isHttpHlsUrl(msg.hls) ? msg.hls : null;
      const mux =
        msg.mux && isHttpUrl(msg.mux.videoUrl) && isHttpUrl(msg.mux.audioUrl)
          ? {
              videoUrl: msg.mux.videoUrl,
              audioUrl: msg.mux.audioUrl,
              // Backup mirror URLs for the same stream (primary kept first), so a
              // flaky CDN mirror can be retried against an alternate host.
              videoUrls: sanitizeUrlList(msg.mux.videoUrls, msg.mux.videoUrl),
              audioUrls: sanitizeUrlList(msg.mux.audioUrls, msg.mux.audioUrl),
              // Some CDNs (Bilibili) reject the default parallel Range chunking;
              // the resolver can cap the video fetch to fewer concurrent threads.
              chunkConcurrency: clampConcurrency(msg.mux.chunkConcurrency),
              // …and opt audio back into a single GET when Range-chunking it would
              // truncate (Bilibili's audio host misreports the Range total).
              audioSingleGet: msg.mux.audioSingleGet === true,
            }
          : null;

      const jobId = ++jobSeq;
      jobs.set(jobId, {
        tabId: sender && sender.tab && sender.tab.id,
        frameId: sender && sender.frameId,
        requestId: msg.requestId,
      });

      try {
        const url = await startGenericDownload(
          {
            url: direct,
            hls,
            mux,
            youtubeVideoId: sanitizeYouTubeVideoId(msg.youtubeVideoId),
            pageUrl: (sender && sender.url) || msg.pageUrl || null,
          },
          msg.filename,
          jobId
        );
        sendResponse({ ok: true, url });
      } catch (e) {
        console.warn("[XVD] generic download failed:", (e && e.message) || e);
        sendResponse({ ok: false, error: (e && e.message) || "Error" });
      } finally {
        jobs.delete(jobId);
      }
    })();

    return true;
  }

  if (msg.type !== "XVD_DOWNLOAD") return false;

  (async () => {
    const jobId = ++jobSeq;
    jobs.set(jobId, {
      tabId: sender && sender.tab && sender.tab.id,
      requestId: msg.requestId,
    });
    try {
      // Prefer variants sniffed from X's own API (works for sensitive tweets);
      // fall back to the public syndication endpoint when nothing was cached.
      let meta;
      if (msg.cached && msg.cached.lists && msg.cached.lists.length) {
        meta = resolveFromCached(msg.cached, msg.index);
      } else {
        meta = await resolveVideoUrl(msg.tweetId, msg.index);
      }
      if (!meta.author && msg.author) meta.author = msg.author;

      const url = await startDownload(meta, msg.tweetId, jobId);
      sendResponse({ ok: true, url });
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) || "Error" });
    } finally {
      jobs.delete(jobId);
    }
  })();

  // Keep the message channel open for the async response.
  return true;
});
