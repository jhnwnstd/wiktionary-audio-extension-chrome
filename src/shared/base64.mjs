// @ts-check
// Base64 for the two places bytes must travel as text: the Original-mode
// data URL, and audio handed to the offscreen document (runtime ports carry
// JSON, not ArrayBuffers). Current Chrome has native Uint8Array toBase64 /
// fromBase64; measured in Chrome 148 at 500 KB, toBase64 takes 0.07 ms
// against 14.6 ms for the btoa fallback. The fallbacks keep older supported
// Chrome versions working; the encoder is chunked so the spread cannot
// overflow the call stack.

/** @param {ArrayBuffer} arrayBuffer @returns {string} */
export function arrayBufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  // @ts-ignore: toBase64 is newer than the TypeScript lib in use.
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin);
}

/** Throws on malformed input. @param {string} b64 @returns {Uint8Array} */
export function base64ToBytes(b64) {
  // @ts-ignore: fromBase64 is newer than the TypeScript lib in use.
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
