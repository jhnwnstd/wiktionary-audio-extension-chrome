// offscreen.js: FFmpeg.wasm audio conversion (MV3 module, CSP safe).
//
// No network access of its own: the service worker fetches and validates
// the audio and sends the bytes. Every request arrives on its own port, and
// the port's lifetime bounds everything done for it. The SW closes the port
// when it is finished with the reply, when it gives up (TRANSCODE_TIMEOUT_MS),
// or by dying; on close, this side stops a conversion still running and
// revokes the WAV blob URL it handed out.

import { PER_FILE_MAX_BYTES, OUTPUT_MAX_BYTES } from "./shared/limits.mjs";
import { base64ToBytes } from "./shared/base64.mjs";
import { buildTranscodeArgs, normalizeOutputSettings, outputMimeType } from "./shared/output-settings.mjs";
import { FFmpeg } from "./vendor/ffmpeg/ffmpeg.mjs";

const DEBUG = false;
const log = DEBUG ? console.log.bind(console) : () => {};
const logError = console.error.bind(console);

const coreURL = chrome.runtime.getURL("vendor/ffmpeg/core/ffmpeg-core.js");
const wasmURL = chrome.runtime.getURL("vendor/ffmpeg/core/ffmpeg-core.wasm");

const ffmpeg = new FFmpeg();
let loaded = false;
/** @type {Promise<void> | null} */
let loadPromise = null;

// Kill the worker and forget it was loaded. terminate() rejects every call
// pending on it, so whoever awaits the old worker fails fast, and the next
// loadFFmpeg() starts a clean one.
function resetFFmpeg() {
  try { ffmpeg.terminate(); } catch { /* already dead */ }
  loaded = false;
  loadPromise = null;
}

async function loadFFmpeg() {
  if (loaded) return;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const start = Date.now();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      await Promise.race([
        ffmpeg.load({ coreURL, wasmURL }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('FFmpeg load timeout (60s)')), 60_000);
        }),
      ]);
      loaded = true;
      log(`[Offscreen] FFmpeg loaded in ${Date.now() - start}ms`);
    } catch (error) {
      logError('[Offscreen] FFmpeg load failed:', error);
      // A load that lost the race may still settle later and swap the worker
      // mid-transcode; resetting kills it so a retry starts clean.
      resetFFmpeg();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  })();

  return loadPromise;
}

// Default recipe: 16-bit PCM WAV, mono, 48 kHz, TPDF dither. Custom choices
// come through normalizeOutputSettings() and buildTranscodeArgs(), strictly
// allowlisted. No normalization or trimming (lossy source, can't restore
// fidelity). `-t 120` caps output duration as a DoS guard. File names in
// FFmpeg's memory FS are fixed, so nothing derived from the page or storage
// reaches its argument list.
/**
 * @param {Uint8Array} input
 * @param {import('./shared/output-settings.mjs').OutputSettings} settings
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function runTranscode(input, settings) {
  const { args, outName } = buildTranscodeArgs(settings, 'in.bin');
  try {
    await ffmpeg.writeFile('in.bin', input);
    const code = await ffmpeg.exec(args);
    // exec resolves with FFmpeg's exit code instead of rejecting, and a
    // failed run can still leave a partial or empty output file behind.
    if (code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
    const out = await ffmpeg.readFile(outName);
    if (!out.byteLength) throw new Error('empty output');
    // Final DoS guard if `-t 120` didn't bound output.
    if (out.byteLength > OUTPUT_MAX_BYTES) throw new Error('output over limit');
    return out;
  } finally {
    for (const name of ['in.bin', outName]) {
      try { await ffmpeg.deleteFile(name); } catch { /* never written, or worker reset */ }
    }
  }
}

// One conversion at a time: FFmpeg's memory FS and its single worker are
// shared, so concurrent runs would race on in.bin / out.wav. Queued tasks
// never reject. PING and PREWARM bypass the queue (loadFFmpeg has its own
// loadPromise guard).
/** @type {Promise<void>} */
let transcodeQueue = Promise.resolve();

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ffmpeg') return;
  // Defense in depth: reject ports from any sender other than this
  // extension. manifest.json declares no externally_connectable so no
  // external page can reach this listener today, but if a future commit
  // ever adds that key, this guard preserves isolation.
  if (port.sender?.id !== chrome.runtime.id) {
    try { port.disconnect(); } catch { /* already gone */ }
    return;
  }

  let portAlive = true;
  let converting = false;
  port.onDisconnect.addListener(() => {
    portAlive = false;
    // Nobody is waiting for this conversion any more. exec runs
    // synchronously inside the worker, so killing the worker is the only way
    // to stop it, and it frees the queue for the next request.
    if (converting) resetFFmpeg();
  });
  /** @param {object} msg @returns {boolean} */
  const safePost = (msg) => {
    if (!portAlive) return false;
    try { port.postMessage(msg); return true; }
    catch { portAlive = false; return false; }
  };

  port.onMessage.addListener((msg) => {
    if (msg?.type === 'PING') {
      safePost({ type: 'PONG' });
      return;
    }

    if (msg?.type === 'PREWARM') {
      // Load FFmpeg without transcoding. Cold load on first real click is
      // the fallback if this fails.
      loadFFmpeg().then(
        () => safePost({ type: 'PREWARMED', ok: true }),
        () => safePost({ type: 'PREWARMED', ok: false }),
      );
      return;
    }

    if (msg?.type !== 'TRANSCODE' || typeof msg.audio !== 'string') {
      safePost({ ok: false, error: 'invalid request' });
      return;
    }
    const audio = msg.audio;
    const settings = normalizeOutputSettings(msg.settings);

    transcodeQueue = transcodeQueue.then(async () => {
      if (!portAlive) return;  // the SW gave up while this waited its turn
      try {
        // Defense in depth: the SW already enforced the per-file cap.
        const input = base64ToBytes(audio);
        if (!input.byteLength || input.byteLength > PER_FILE_MAX_BYTES) throw new Error('input size out of range');
        await loadFFmpeg();
        if (!portAlive) return;
        converting = true;
        let out;
        try { out = await runTranscode(input, settings); }
        finally { converting = false; }

        // Blob URL handoff: the bytes stay in this document instead of being
        // marshaled through the port. The SW holds the port open until
        // chrome.downloads has read the file, so the URL lives exactly that
        // long: revoked on close, including when the SW dies.
        const blobUrl = URL.createObjectURL(new Blob([out], { type: outputMimeType(settings) }));
        if (portAlive) port.onDisconnect.addListener(() => URL.revokeObjectURL(blobUrl));
        if (!safePost({ ok: true, blobUrl })) URL.revokeObjectURL(blobUrl);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError('[Offscreen] Transcode error:', message);
        safePost({ ok: false, error: message });
      }
    });
  });
});
