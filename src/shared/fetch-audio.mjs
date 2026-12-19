// @ts-check
// Single source of truth for validated Wikimedia audio fetches, shared by
// the service worker (prefetch + click fallback) and the offscreen document
// (FFmpeg input fetch). Enforces timeout, abort forwarding, post-redirect
// origin allowlist, audio Content-Type, declared Content-Length cap, and
// post-read byte bounds.

import { AUDIO_FETCH_TIMEOUT_MS, PER_FILE_MAX_BYTES } from './limits.mjs';
import { isAllowedAudioUrl } from './audio-allowlist.mjs';
import { isAudioContentType } from './content-type.mjs';

/**
 * Fetch and validate audio bytes from an allowlisted Wikimedia URL.
 * Throws a descriptive Error on any transport, policy, or size rejection.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<ArrayBuffer>}
 */
export async function fetchValidatedAudio(url, {
  signal,
  timeoutMs = AUDIO_FETCH_TIMEOUT_MS,
  maxBytes = PER_FILE_MAX_BYTES,
  fetchImpl = fetch,
} = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    // redirect:'follow' is required (Wikimedia CDN routing); the post-fetch
    // allowlist re-check is what makes that safe.
    const r = await fetchImpl(url, { credentials: 'omit', signal: controller.signal });
    if (!r.ok) throw new Error(`Fetch failed: ${r.status}`);
    if (!isAllowedAudioUrl(r.url)) throw new Error('redirect outside allowlist');
    if (!isAudioContentType(r.headers.get('Content-Type'))) {
      throw new Error('non-audio Content-Type');
    }
    // Number.isFinite filters NaN/Infinity from a malformed header.
    const declared = parseInt(r.headers.get('Content-Length') || '0', 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort();
      throw new Error('declared size over limit');
    }
    const bytes = await r.arrayBuffer();
    if (bytes.byteLength === 0) throw new Error('Empty audio data');
    if (bytes.byteLength > maxBytes) throw new Error('input over limit');
    return bytes;
  } catch (err) {
    if (timedOut) throw new Error(`audio fetch timeout (${timeoutMs}ms)`);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}
