// What the two download modes name their output. Pure: no chrome.* or DOM.
//
// Both names are derived from the same clamped filename, so the collision
// test is provably identical on each side: Original and Convert land on one
// name exactly when the clamped source is already a .wav, and Chrome would
// then save the second as "... (1).wav" with nothing to say which file is
// which. That is not a rare case. LinguaLibre records in WAV, so every LL-Q*
// item on a Wiktionary entry hits it, and for a Praat-oriented tool the
// ambiguity is the damaging kind: you cannot tell the lossy source from the
// standardized conversion.
//
// Any other source keeps its plain name. Its own extension already
// distinguishes it from the .wav conversion, so there is nothing to
// disambiguate and no reason to churn the names users already have.

import { AUDIO_EXT_RE } from './audio-info.mjs';
import { DEFAULT_OUTPUT_SETTINGS, outputExtension, outputTag } from './output-settings.mjs';

const TRAILING_EXT_RE = /\.[^.]+$/;

/**
 * True when the clamped source filename already has the same extension as
 * the configured converted output (e.g., WAV -> WAV, FLAC -> FLAC).
 * @param {string} clamped
 * @param {any} settings
 */
function collidesWithOutput(clamped, settings) {
  const ext = outputExtension(settings);
  return new RegExp(`\\.${ext}$`, 'i').test(clamped);
}

/**
 * Clamp a filename's trailing extension to an audio type. If the trailing
 * extension already matches AUDIO_EXT_RE it is returned unchanged; otherwise
 * any non-audio extension is stripped and `.ogg` (Wikimedia's legacy default)
 * appended. Defense in depth, so an upstream mediatype misclassification
 * can't round-trip a deceptive extension to the user's disk.
 * @param {unknown} filename
 * @returns {string}
 */
export function ensureAudioExtension(filename) {
  if (typeof filename !== 'string' || !filename) return 'audio.ogg';
  if (AUDIO_EXT_RE.test(filename)) return filename;
  const stripped = filename.replace(/\.[a-z0-9]+$/i, '');
  return (stripped || 'audio') + '.ogg';
}

/**
 * Filename for an Original-mode download.
 * @param {unknown} filename  source filename, e.g. `english_water_Speaker.wav`
 * @param {any} [settings]
 * @returns {string}
 */
export function originalDownloadName(filename, settings = DEFAULT_OUTPUT_SETTINGS) {
  const clamped = ensureAudioExtension(filename);
  if (!collidesWithOutput(clamped, settings)) return clamped;
  const ext = outputExtension(settings);
  return clamped.replace(new RegExp(`\\.${ext}$`, 'i'), `_raw.${ext}`);
}

/**
 * Filename for a Convert-mode download.
 * @param {unknown} filename  source filename
 * @param {any} [settings]
 * @returns {string}
 */
export function convertedDownloadName(filename, settings = DEFAULT_OUTPUT_SETTINGS) {
  const clamped = ensureAudioExtension(filename);
  const ext = outputExtension(settings);
  const stem = clamped.replace(TRAILING_EXT_RE, '') || 'audio';
  return collidesWithOutput(clamped, settings)
    ? `${stem}_${outputTag(settings)}.${ext}`
    : `${stem}.${ext}`;
}
