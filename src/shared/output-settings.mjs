// @ts-check
// Allowlisted conversion output settings. Pure: no chrome.* or DOM.
// Defaults reproduce the original Praat-ready recipe identically:
// 16-bit PCM WAV, 48 kHz, mono, triangular dither.

/** @typedef {'wav16' | 'wav24' | 'flac'} OutputFormat */
/** @typedef {'48000' | '44100' | 'source'} OutputSampleRate */
/** @typedef {'1' | 'source'} OutputChannels */
/** @typedef {{ outputFormat: OutputFormat, sampleRate: OutputSampleRate, channels: OutputChannels }} OutputSettings */

const VALID_FORMATS = new Set(['wav16', 'wav24', 'flac']);
const VALID_RATES = new Set(['48000', '44100', 'source']);
const VALID_CHANNELS = new Set(['1', 'source']);

/** @type {Readonly<OutputSettings>} */
export const DEFAULT_OUTPUT_SETTINGS = Object.freeze({
  outputFormat: 'wav16',
  sampleRate: '48000',
  channels: '1',
});

/**
 * Coerce arbitrary storage/message input into allowlisted output settings.
 * @param {any} raw
 * @returns {OutputSettings}
 */
export function normalizeOutputSettings(raw) {
  const outputFormat = raw && VALID_FORMATS.has(raw.outputFormat)
    ? raw.outputFormat
    : DEFAULT_OUTPUT_SETTINGS.outputFormat;
  const sampleRate = raw && VALID_RATES.has(raw.sampleRate)
    ? raw.sampleRate
    : DEFAULT_OUTPUT_SETTINGS.sampleRate;
  const channels = raw && VALID_CHANNELS.has(raw.channels)
    ? raw.channels
    : DEFAULT_OUTPUT_SETTINGS.channels;
  return { outputFormat, sampleRate, channels };
}

/** @param {any} settings @returns {'wav' | 'flac'} */
export function outputExtension(settings) {
  return normalizeOutputSettings(settings).outputFormat === 'flac' ? 'flac' : 'wav';
}

/** @param {any} settings @returns {'audio/wav' | 'audio/flac'} */
export function outputMimeType(settings) {
  return normalizeOutputSettings(settings).outputFormat === 'flac' ? 'audio/flac' : 'audio/wav';
}

/**
 * Short disambiguation tag appended when the converted extension matches
 * the source extension (e.g., WAV -> WAV or FLAC -> FLAC).
 * @param {any} settings
 * @returns {string}
 */
export function outputTag(settings) {
  const s = normalizeOutputSettings(settings);
  if (s.outputFormat === 'wav16' && s.sampleRate === '48000' && s.channels === '1') {
    return '48k-mono';
  }
  const parts = [];
  if (s.outputFormat === 'wav24') parts.push('24bit');
  else if (s.outputFormat === 'wav16') parts.push('16bit');
  if (s.sampleRate === '48000') parts.push('48k');
  else if (s.sampleRate === '44100') parts.push('44.1k');
  if (s.channels === '1') parts.push('mono');
  return parts.length ? parts.join('-') : 'converted';
}

/** @param {any} settings @returns {string} */
export function formatOutputSummary(settings) {
  const s = normalizeOutputSettings(settings);
  const fmt = s.outputFormat === 'flac'
    ? 'FLAC (lossless)'
    : s.outputFormat === 'wav24'
      ? '24-bit Linear PCM'
      : '16-bit Linear PCM';
  const rate = s.sampleRate === 'source'
    ? 'source rate'
    : s.sampleRate === '44100'
      ? '44.1 kHz'
      : '48 kHz';
  const ch = s.channels === 'source' ? 'source channels' : 'mono';
  const dither = s.outputFormat === 'wav16' ? ', TPDF-dithered' : '';
  return `${fmt}, ${rate}, ${ch}${dither}.`;
}

/**
 * Build allowlisted FFmpeg arguments with fixed MEMFS filenames so nothing
 * derived from the page or storage reaches FFmpeg's CLI parser.
 * @param {any} settings
 * @param {string} [inName]
 * @returns {{ args: string[], outName: 'out.wav' | 'out.flac' }}
 */
export function buildTranscodeArgs(settings, inName = 'in.bin') {
  const s = normalizeOutputSettings(settings);
  /** @type {'out.wav' | 'out.flac'} */
  const outName = s.outputFormat === 'flac' ? 'out.flac' : 'out.wav';
  const args = ['-i', inName, '-vn', '-t', '120'];
  if (s.outputFormat === 'wav16') {
    args.push('-af', 'aresample=dither_method=triangular', '-c:a', 'pcm_s16le');
  } else if (s.outputFormat === 'wav24') {
    args.push('-c:a', 'pcm_s24le');
  } else {
    args.push('-c:a', 'flac');
  }
  if (s.sampleRate !== 'source') args.push('-ar', s.sampleRate);
  if (s.channels !== 'source') args.push('-ac', s.channels);
  args.push('-y', outName);
  return { args, outName };
}
