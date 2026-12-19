// @ts-check
// Fast, zero-spread ArrayBuffer -> Base64 encoder for Original-mode data URLs.
// Avoids `String.fromCharCode(...chunk)` stack/arg-list overhead and the
// intermediate 1:1 binary string copy required by `btoa()`.

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LUT = new Uint8Array(64);
for (let i = 0; i < 64; i++) B64_LUT[i] = B64_ALPHABET.charCodeAt(i);
const DECODER = new TextDecoder();

/** @param {ArrayBuffer} arrayBuffer @returns {string} */
export function arrayBufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const len = bytes.length;
  if (len === 0) return '';

  const out = new Uint8Array(Math.ceil(len / 3) * 4);
  const mainLen = len - (len % 3);
  let i = 0;
  let o = 0;
  for (; i < mainLen; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[o++] = B64_LUT[(n >> 18) & 63];
    out[o++] = B64_LUT[(n >> 12) & 63];
    out[o++] = B64_LUT[(n >> 6) & 63];
    out[o++] = B64_LUT[n & 63];
  }
  if (i < len) {
    const a = bytes[i];
    const hasSecond = i + 1 < len;
    const b = hasSecond ? bytes[i + 1] : 0;
    const n = (a << 16) | (b << 8);
    out[o++] = B64_LUT[(n >> 18) & 63];
    out[o++] = B64_LUT[(n >> 12) & 63];
    out[o++] = hasSecond ? B64_LUT[(n >> 6) & 63] : 61; // '='
    out[o++] = 61; // '='
  }
  return DECODER.decode(out);
}
