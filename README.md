# Wiktionary Audio Downloader

[![CI](https://github.com/jhnwnstd/wiktionary-audio-extension-chrome/actions/workflows/ci.yml/badge.svg)](https://github.com/jhnwnstd/wiktionary-audio-extension-chrome/actions/workflows/ci.yml)

Chrome extension that downloads Wiktionary pronunciation audio and converts it to WAV or FLAC locally.

By default, converted output is 16-bit PCM WAV at 48 kHz, mono, with triangular dither. The popup's output settings also offer 24-bit WAV or FLAC, a 44.1 kHz or source sample rate, and source channels. The original source files (OGG, Opus, MP3) are also downloadable as-is.

## Features

- Praat-ready WAV output by default, with 24-bit WAV and FLAC options
- Original source files (OGG, Opus, MP3) downloadable as-is
- Finds pronunciation audio across Wiktionary language editions
- Plays a preview before download
- Names files with parsed metadata, for example `english_australian_water.ogg`

## Install

1. Download `wiktionary-audio-downloader-*.zip` from the [latest release](https://github.com/jhnwnstd/wiktionary-audio-extension-chrome/releases/latest) and unzip it.
2. Enter `chrome://extensions` in the address bar.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the unzipped `wiktionary-audio-downloader-*` folder.

## Usage

1. Open a Wiktionary entry, such as [friendo on Wiktionary](https://en.wiktionary.org/wiki/friendo).
2. Open the extension popup and choose Original, Convert, or Both. The converted format, sample rate, and channels are under Output settings.
3. Use the on-page panel to preview one file, download one file, or download all files.

Batch downloads are grouped into a single subfolder named `Wiktionary-{edition}-{page}`.

When the source and the converted file share an extension, such as a WAV source converted to WAV, the original is tagged `_raw` and the conversion gets a tag naming its settings: `_48k-mono.wav` for the default, `_24bit-48k-mono.wav` for 24-bit. Other files keep their plain names.

## Supported browsers

The extension requires Manifest V3 and `chrome.offscreen`, which is available in Chrome 109 and newer. Other Chromium based browsers should work if they support the same extension APIs.

## Permissions

- `downloads` to save audio files
- `storage` to remember the selected mode and output settings
- `offscreen` to run local FFmpeg.wasm conversion
- Host access limited to Wiktionary and Wikimedia

The extension collects no data and contacts no third-party servers. See [PRIVACY.md](PRIVACY.md).

## Development

```bash
git clone https://github.com/jhnwnstd/wiktionary-audio-extension-chrome.git
cd wiktionary-audio-extension-chrome
npm install
npm run check       # lint + typecheck + unit tests
npm run test:e2e    # Playwright tests against local fixtures
npm run test:live   # live tests against real Wiktionary URLs
npm run package     # build dist/wiktionary-audio-downloader-<version>.zip
```

Vendored FFmpeg core: `@ffmpeg/core@0.12.10` at `src/vendor/ffmpeg/core/`. Conversion args are built by `buildTranscodeArgs` in `src/shared/output-settings.mjs`; the e2e tests run every output format through the vendored core.

## License

[GPL-3.0-only](LICENSE)
