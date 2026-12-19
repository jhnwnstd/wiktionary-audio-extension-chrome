// @ts-check
// Service worker entry. Manifest declares "type": "module"; shared logic
// imported from src/shared/.

import {
  PREFETCH_CACHE_MAX_BYTES,
  PREFETCH_CONCURRENCY,
  DISMISSED_URLS_MAX,
  TRANSCODE_TIMEOUT_MS,
  DOWNLOAD_WAIT_TIMEOUT_MS,
} from './shared/limits.mjs';
import { isAllowedAudioUrl } from './shared/audio-allowlist.mjs';
import { pathWithFolder } from './shared/paths.mjs';
import { ByteBoundedCache } from './shared/byte-bounded-cache.mjs';
import { fetchValidatedAudio } from './shared/fetch-audio.mjs';
import { arrayBufferToBase64 } from './shared/base64.mjs';
import { originalDownloadName, convertedDownloadName } from './shared/download-names.mjs';
import { DEFAULT_OUTPUT_SETTINGS, normalizeOutputSettings } from './shared/output-settings.mjs';
import { createDownloadClaims } from './shared/download-claims.mjs';

const DEBUG = false;
const log = DEBUG ? console.log.bind(console) : () => {};
const logError = console.error.bind(console);

/**
 * Send one request to the offscreen document on a fresh port and resolve
 * with its reply. Rejects on timeout or if the offscreen side goes away
 * first, closing the port either way. On success the port is closed too,
 * unless `keepOpen`: then the caller owns it, and closing it is what tells
 * offscreen the reply's blob URL is no longer needed.
 *
 * @param {object} message
 * @param {number} timeoutMs
 * @param {boolean} [keepOpen]
 * @returns {Promise<{ reply: any, port: any }>}
 */
function offscreenRequest(message, timeoutMs, keepOpen = false) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'ffmpeg' });
    /** @param {Error} err */
    const fail = (err) => {
      clearTimeout(timer);
      try { port.disconnect(); } catch { /* already gone */ }
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`offscreen timeout (${timeoutMs}ms)`)), timeoutMs);
    port.onDisconnect.addListener(() => {
      fail(new Error(chrome.runtime.lastError?.message || 'offscreen disconnected'));
    });
    port.onMessage.addListener((/** @type {any} */ reply) => {
      clearTimeout(timer);
      if (!keepOpen) port.disconnect();
      resolve({ reply, port });
    });
    // A synchronous throw would otherwise reject without fail(), leaving the
    // timer and port alive until the timeout.
    try { port.postMessage(message); }
    catch (err) { fail(err instanceof Error ? err : new Error(String(err))); }
  });
}

async function ensureOffscreen() {
  // WORKERS covers ffmpeg.wasm's worker; BLOBS (Chrome 116+) covers the
  // URL.createObjectURL calls in the transcode success path. Feature-detect
  // BLOBS so the call doesn't fail on Chrome 109-115, which doesn't know
  // the enum value.
  const reasons = [chrome.offscreen.Reason.WORKERS];
  if ('BLOBS' in chrome.offscreen.Reason) {
    reasons.push(chrome.offscreen.Reason.BLOBS);
  }
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons,
      justification: 'Run ffmpeg.wasm for audio conversion and mint blob URLs for converted output'
    });
  } catch { /* already exists; Chrome enforces single offscreen doc */ }

  // Retry: createDocument can return before the module is ready to respond.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await offscreenRequest({ type: 'PING' }, 3000);
      return;
    } catch {
      log('[Background] Ping attempt', attempt, 'failed, retrying...');
      if (attempt < 4) await new Promise(r => setTimeout(r, 500 * attempt));
    }
  }
  throw new Error('Offscreen document failed to respond after retries');
}

// Load the FFmpeg wasm core without transcoding when the mode will need it.
// Fired on page discovery and popup open so the ~350-650 ms cold start
// overlaps user-think time. Opportunistic: a cold load on first click is the
// fallback, so callers ignore failures.
async function prewarmIfConverting() {
  const { mode } = await chrome.storage.sync.get({ mode: 'original' });
  if (mode !== 'convert' && mode !== 'both') return;
  await ensureOffscreen();
  await offscreenRequest({ type: 'PREWARM' }, 30_000);
}

/**
 * Convert validated audio bytes to WAV in the offscreen document, which has
 * no network access of its own. Ports carry JSON, so the bytes travel as
 * base64; the WAV comes back as a blob URL instead, since it is larger. The
 * caller must call `release` once chrome.downloads is done with that URL;
 * offscreen revokes it then, or as soon as this worker dies.
 *
 * @param {ArrayBuffer} bytes
 * @param {import('./shared/output-settings.mjs').OutputSettings} settings
 * @returns {Promise<{ blobUrl: string, release: () => void }>}
 */
async function transcodeToWav(bytes, settings) {
  // One deadline for document startup and the conversion together, so the
  // panel's budget (CONVERT_MESSAGE_TIMEOUT_MS) can count on it.
  const deadline = Date.now() + TRANSCODE_TIMEOUT_MS;
  await ensureOffscreen();
  const message = { type: 'TRANSCODE', audio: arrayBufferToBase64(bytes), settings };
  const { reply, port } = await offscreenRequest(message, Math.max(0, deadline - Date.now()), true);
  const release = () => port.disconnect();
  if (!reply?.ok || typeof reply.blobUrl !== 'string' || !reply.blobUrl.startsWith('blob:')) {
    release();
    throw new Error(reply?.error || 'Transcode failed');
  }
  return { blobUrl: reply.blobUrl, release };
}

// Prefetched audio bytes, populated on PREFETCH_AUDIO. SW-restart loses it;
// content script will re-send.
/** @type {ByteBoundedCache<ArrayBuffer>} */
const audioCache = new ByteBoundedCache(PREFETCH_CACHE_MAX_BYTES);

// One entry per URL being fetched, prefetch or click. .controller lets
// PANEL_DISMISSED abort it; .done lets a second caller share it.
/** @type {Map<string, { controller: AbortController, done: Promise<ArrayBuffer | null> }>} */
const inflightFetches = new Map();

// URLs a user-initiated download currently owns. dismissUrls consults this;
// see src/shared/download-claims.mjs for why it exists and why it refcounts.
const claims = createDownloadClaims();

// Tombstones for dismissed URLs. An abort can lose the race with a fetch
// that has already delivered its bytes; this guard keeps those bytes from
// repopulating the cache dismissal just cleared. A subsequent PREFETCH_AUDIO
// or DOWNLOAD_AUDIO clears the tombstone. Set iterates in insertion order, so
// the front of the set is the oldest entry, for the LRU cap.
/** @type {Set<string>} */
const dismissedUrls = new Set();

/** @param {string} url */
function dismissUrl(url) {
  // delete+re-add refreshes recency for a repeat dismissal.
  if (dismissedUrls.has(url)) {
    dismissedUrls.delete(url);
  } else if (dismissedUrls.size >= DISMISSED_URLS_MAX) {
    const oldest = dismissedUrls.values().next().value;
    if (oldest !== undefined) dismissedUrls.delete(oldest);
  }
  dismissedUrls.add(url);
}

/**
 * The one way audio bytes are fetched: cached bytes, else the fetch already
 * in flight for this URL, else a new validated fetch (allowlist, redirect
 * target, Content-Type, size; see shared/fetch-audio.mjs). Sharing means the
 * prefetch pool and a click never fetch one URL twice, and PANEL_DISMISSED
 * always has exactly one controller to abort. Resolves to null on failure.
 * @param {string} url
 * @returns {Promise<ArrayBuffer | null>}
 */
function audioBytes(url) {
  const cached = audioCache.peek(url);
  if (cached) return Promise.resolve(cached);
  const inflight = inflightFetches.get(url);
  if (inflight) return inflight.done;
  const controller = new AbortController();
  const done = fetchValidatedAudio(url, { signal: controller.signal })
    .then((bytes) => {
      // A dismissal that lands after the bytes did leaves a tombstone, which
      // keeps them out of the cache; the caller still gets them.
      if (!dismissedUrls.has(url)) audioCache.set(url, bytes, bytes.byteLength);
      return bytes;
    }, () => null)
    .finally(() => inflightFetches.delete(url));
  inflightFetches.set(url, { controller, done });
  return done;
}

// Fetch the page's audio into audioCache with bounded concurrency, and
// pre-warm FFmpeg if the mode will convert. Best effort throughout.
/** @param {unknown[]} urls */
async function prefetchAudio(urls) {
  prewarmIfConverting().catch(() => { /* opportunistic */ });

  /** @type {Set<string>} */
  const todo = new Set();
  for (const u of urls) {
    if (typeof u !== 'string' || !isAllowedAudioUrl(u)) continue;
    dismissedUrls.delete(u);  // re-engagement
    todo.add(u);
  }
  const queue = [...todo];

  // Stop once this batch holds a full cache's worth: past that, every new
  // file would evict one fetched earlier in the same batch, which sits higher
  // in the panel. Real entries stay far below (fr/chat: 43 files, 3.2 MB).
  let cursor = 0;
  let batchBytes = 0;
  const worker = async () => {
    while (cursor < queue.length && batchBytes < PREFETCH_CACHE_MAX_BYTES) {
      const bytes = await audioBytes(queue[cursor++]);
      if (bytes) batchBytes += bytes.byteLength;
    }
  };
  await Promise.all(Array.from({ length: PREFETCH_CONCURRENCY }, worker));
  log(`[Background] Prefetch done. Cache: ${audioCache.size()} items, ${(audioCache.bytes() / 1024).toFixed(0)} KB`);
}

// PANEL_DISMISSED: tombstone, abort, evict. Tombstone goes first so late-
// landing bytes can't repopulate.
//
// Claimed URLs are skipped wholesale. Dismissal only ever means "stop doing
// speculative work for me"; it is never a cancel for a download the user
// asked for, whose own fetch the abort would otherwise fail.
/** @param {unknown[]} urls */
function dismissUrls(urls) {
  for (const url of urls) {
    if (typeof url !== 'string') continue;
    if (claims.has(url)) continue;
    dismissUrl(url);
    inflightFetches.get(url)?.controller.abort();
    audioCache.delete(url);
  }
}

// Module-scope map keyed by chrome.downloads.download id. The top-level
// chrome.downloads.onChanged listener below routes terminal events into
// the matching entry's resolve. Per-call listener registration would die
// with MV3 SW idle eviction during the wait window; top-level registration
// survives because MV3 re-runs the SW module on event delivery.
/** @type {Map<number, { resolve: (state: string) => void, timer: ReturnType<typeof setTimeout> }>} */
const pendingDownloads = new Map();

chrome.downloads.onChanged.addListener(/** @param {any} delta */ delta => {
  const pending = pendingDownloads.get(delta.id);
  if (!pending) return;
  const next = delta.state?.current;
  if (next === 'complete' || next === 'interrupted') {
    pendingDownloads.delete(delta.id);
    clearTimeout(pending.timer);
    pending.resolve(next);
  }
});

// Resolve when a download reaches a terminal state. Returns 'complete' or
// 'interrupted' so callers distinguish a real save from a cancel / block.
/**
 * @param {number} downloadId
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
function waitForDownloadComplete(downloadId, timeoutMs = DOWNLOAD_WAIT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingDownloads.delete(downloadId);
      reject(new Error(`download timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    pendingDownloads.set(downloadId, { resolve, timer });
    // Race guard: download may already be terminal before the listener
    // would have seen its delta. Re-check current state once and self-
    // resolve from the map.
    chrome.downloads.search({ id: downloadId }, /** @param {any[]} items */ (items) => {
      // chrome.runtime.lastError on search means the downloads database
      // is busy or unavailable. The onChanged listener and timeout still
      // provide the safety net; a no-op here is correct.
      if (chrome.runtime.lastError) return;
      const item = items?.[0];
      if (item && (item.state === 'complete' || item.state === 'interrupted')) {
        const p = pendingDownloads.get(downloadId);
        if (p) {
          pendingDownloads.delete(downloadId);
          clearTimeout(p.timer);
          p.resolve(item.state);
        }
      }
    });
  });
}

// Accept messages only from our own extension pages or content scripts on
// HTTPS Wiktionary tabs. HTTP is rejected (downgrade defense).
/** @param {any} sender */
function isAllowedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const extPrefix = chrome.runtime.getURL('');
  if (typeof sender.url === 'string' && sender.url.startsWith(extPrefix)) return true;
  const tabUrl = sender.tab?.url;
  if (typeof tabUrl !== 'string') return false;
  try {
    const u = new URL(tabUrl);
    return u.protocol === 'https:' && u.hostname.endsWith('.wiktionary.org');
  } catch { return false; }
}

chrome.runtime.onMessage.addListener(
  /**
   * @param {any} msg  arbitrary content; we narrow on `msg.type`
   * @param {any} sender
   * @param {(response: DownloadResponse) => void} sendResponse
   */
  (msg, sender, sendResponse) => {
  if (!isAllowedSender(sender)) {
    sendResponse({ ok: false, error: 'sender not allowed' });
    return false;
  }

  // Fire-and-forget; respond immediately, the network work is opportunistic.
  if (msg?.type === 'PREFETCH_AUDIO') {
    prefetchAudio(Array.isArray(msg.urls) ? msg.urls : []);
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'PANEL_DISMISSED') {
    dismissUrls(Array.isArray(msg.urls) ? msg.urls : []);
    sendResponse({ ok: true });
    return false;
  }

  // Popup open == "download imminent"; pre-warm FFmpeg if mode requires it.
  if (msg?.type === 'POPUP_OPENED') {
    prewarmIfConverting().catch(() => { /* opportunistic */ });
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type !== 'DOWNLOAD_AUDIO') return false;

  const { url, originalFilename, mode, folder } = msg;
  // Shape checks at the privileged boundary. isAllowedSender already
  // filtered the source; these prevent malformed internal messages from
  // dropping into the wrong branch.
  if (!isAllowedAudioUrl(url)) {
    sendResponse({ ok: false, error: 'url not allowed' });
    return false;
  }
  if (typeof originalFilename !== 'string' || !originalFilename) {
    sendResponse({ ok: false, error: 'invalid filename' });
    return false;
  }
  // One message, one file. 'both' is a panel-level preference that the panel
  // fans out into an 'original' and a 'convert' request (subModesFor in
  // content/ui.mjs), so it is not a valid mode here. Accepting it previously
  // routed it to the Original branch, silently downloading one file for a
  // request that asked for two.
  if (mode !== 'original' && mode !== 'convert') {
    sendResponse({ ok: false, error: 'invalid mode' });
    return false;
  }
  if (folder !== undefined && typeof folder !== 'string') {
    sendResponse({ ok: false, error: 'invalid folder' });
    return false;
  }
  // Claim the URL and clear any prior dismissal tombstone before the first
  // await. A PANEL_DISMISSED arriving while this download runs must not
  // tombstone, abort or evict any of it; clearing here also closes the race
  // where a click arrives after panel re-expand before PREFETCH_AUDIO lands.
  claims.retain(url);
  dismissedUrls.delete(url);
  let release = () => {};

  (async () => {
    // Both modes hand chrome.downloads bytes this worker already validated,
    // so it never fetches audio itself. One fetch at most (joined or new),
    // which keeps this inside AUDIO_FETCH_TIMEOUT_MS for the panel's budget.
    const [bytes, rawSettings] = await Promise.all([
      audioBytes(url),
      chrome.storage.sync.get({ ...DEFAULT_OUTPUT_SETTINGS }).catch(() => DEFAULT_OUTPUT_SETTINGS),
    ]);
    if (!bytes) throw new Error('audio fetch failed');
    const outputSettings = normalizeOutputSettings(rawSettings);
    let source;
    let filename;
    if (mode === 'convert') {
      const converted = await transcodeToWav(bytes, outputSettings);
      release = converted.release;
      source = converted.blobUrl;
      filename = convertedDownloadName(originalFilename, outputSettings);
    } else {
      // The saved extension comes from the filename, which
      // originalDownloadName clamps to an audio type and tags `_raw` when the
      // source matches the converted output extension; the data URL's MIME plays no part.
      source = `data:application/octet-stream;base64,${arrayBufferToBase64(bytes)}`;
      filename = originalDownloadName(originalFilename, outputSettings);
    }
    log('[Background] Downloading', mode, filename, folder ? `-> ${folder}/` : '');
    // chrome.downloads.download resolves once the download is INITIATED
    // (returns the downloadId), not when the file actually lands. We then
    // wait for the terminal state so the panel only flips to "Downloaded"
    // when a file actually reached disk; user cancellations and policy
    // blocks become 'interrupted' and surface as a failure.
    const downloadId = await chrome.downloads.download({
      url: source,
      filename: pathWithFolder(folder, filename),
      saveAs: false,
    });
    if (typeof downloadId !== 'number') {
      throw new Error('download did not start');
    }
    return waitForDownloadComplete(downloadId);
  })().then(
    state => sendResponse(state === 'complete' ? { ok: true } : { ok: false, error: state }),
    error => {
      logError('[Background] Download error:', error.message);
      sendResponse({ ok: false, error: error.message });
    },
  ).finally(() => {
    release();  // Convert: offscreen revokes the WAV blob URL
    claims.release(url);
  });

  return true; // Keep channel open for async response
});

// Test-only cache introspection. Gated on globalThis.__WAD_TEST__, which
// only the Playwright harness sets; pages can't reach it.
/** @returns {{ cachedCount: number, cachedUrls: string[], totalBytes: number } | null} */
globalThis._wadInspectAudioCache = () => {
  if (!globalThis.__WAD_TEST__) return null;
  return {
    cachedCount: audioCache.size(),
    cachedUrls: [...audioCache.keys()],
    totalBytes: audioCache.bytes(),
  };
};
