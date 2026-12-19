// @ts-check
// Content script spec. Navigates to a Wiktionary URL (intercepted with a local
// HTML fixture) and asserts the panel renders given mocked MediaWiki API responses.
// The content script uses a single Action API call (generator=images + prop=imageinfo)
// with formatversion=2, so pages come back as an array.

const { test, expect, chromium } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { enableInspectHook } = require('./_helpers');

const extensionPath = path.resolve(__dirname, '../../src');
const waterFixture = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/wiktionary-water.html'),
  'utf8'
);

const WATER_URL = 'https://en.wiktionary.org/wiki/water';

/**
 * A 16-bit PCM WAV of a 440 Hz tone: real audio for FFmpeg to convert
 * without touching the network.
 * @param {number} seconds
 * @param {number} rate
 * @param {number} [channels]
 */
function toneWav(seconds, rate, channels = 1) {
  const n = Math.round(seconds * rate);
  const block = 2 * channels;
  const b = Buffer.alloc(44 + n * block);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * block, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * block, 28); b.writeUInt16LE(block, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * block, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate));
    for (let c = 0; c < channels; c++) b.writeInt16LE(s, 44 + i * block + c * 2);
  }
  return b;
}

/**
 * Container, channel count, sample rate and bit depth of a WAV or FLAC file.
 * @param {Buffer} buf
 */
function audioHeader(buf) {
  const magic = buf.toString('latin1', 0, 4);
  if (magic === 'RIFF') {
    return { container: 'wav', channels: buf.readUInt16LE(22), rate: buf.readUInt32LE(24), bits: buf.readUInt16LE(34) };
  }
  if (magic === 'fLaC') {
    // STREAMINFO body starts at 8; after 10 bytes of block and frame sizes
    // come 20 bits of sample rate, 3 of channels - 1, 5 of bits - 1.
    const o = 18;
    return {
      container: 'flac',
      channels: ((buf[o + 2] >> 1) & 7) + 1,
      rate: (buf[o] << 12) | (buf[o + 1] << 4) | (buf[o + 2] >> 4),
      bits: (((buf[o + 2] & 1) << 4) | (buf[o + 3] >> 4)) + 1,
    };
  }
  return { container: magic, channels: 0, rate: 0, bits: 0 };
}

/**
 * Build a canned Action API response (formatversion=2, so pages is an array).
 * @param {Array<{title: string, url: string, mime?: string, mediatype?: string}>} entries
 */
function actionApiResponse(entries) {
  return {
    query: {
      pages: entries.map((entry, i) => ({
        pageid: i + 1,
        title: entry.title,
        imageinfo: [{
          url: entry.url,
          mime: entry.mime || 'application/ogg',
          mediatype: entry.mediatype || 'AUDIO',
          size: 12345,
        }],
      })),
    },
  };
}

test.describe('content script audio discovery', () => {
  /** @type {import('@playwright/test').BrowserContext} */
  let context;

  test.beforeEach(async () => {
    context = await chromium.launchPersistentContext('', {
      channel: process.env.PW_CHANNEL || 'chromium',
      headless: true,
      acceptDownloads: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
    await enableInspectHook(context);

    // Always intercept the Wiktionary page itself with the local fixture.
    await context.route(WATER_URL, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: waterFixture })
    );
  });

  test.afterEach(async () => {
    // Guard against beforeEach having failed to launch: an undefined
    // context would throw a TypeError here and mask the real error.
    if (context) await context.close();
  });

  test('discovers audio via Action API generator=images', async () => {
    /** @type {string[]} */
    const apiUrls = [];
    await context.route('**/w/api.php**', (route) => {
      apiUrls.push(route.request().url());
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          actionApiResponse([
            {
              title: 'File:En-us-water.ogg',
              url: 'https://upload.wikimedia.org/wikipedia/commons/4/4c/En-us-water.ogg',
            },
            {
              title: 'File:En-uk-water.ogg',
              url: 'https://upload.wikimedia.org/wikipedia/commons/5/5d/En-uk-water.ogg',
            },
          ])
        ),
      });
    });

    const page = await context.newPage();
    await page.goto(WATER_URL);

    await expect(page.getByTestId('wad-panel')).toBeVisible();
    await expect(page.getByTestId('wad-audio-item')).toHaveCount(2);
    await expect(page.getByTestId('wad-download-all')).toBeVisible();
    // Parser -> human-readable display end-to-end.
    await expect(page.getByTestId('wad-audio-filename').first()).toHaveText("English American 'water' .ogg");
    await expect(page.getByTestId('wad-audio-filename').nth(1)).toHaveText("English British 'water' .ogg");

    // Query shape, asserted on the real outgoing request rather than by
    // grepping the source. redirects=1 is load-bearing: MediaWiki serves a
    // redirect target's content at the redirect URL, so without it a query
    // for the redirect title returns that page's own empty image list and no
    // panel renders. formatversion=2 is what audioItemsFromPages' array-
    // shaped input assumes.
    expect(apiUrls.length).toBeGreaterThanOrEqual(1);
    const params = new URL(apiUrls[0]).searchParams;
    expect(params.get('redirects')).toBe('1');
    expect(params.get('formatversion')).toBe('2');
    expect(params.get('generator')).toBe('images');
  });

  test('filters out non-audio files using mediatype (BITMAP, VIDEO)', async () => {
    // Mix audio + image + video pages. Only the audio one should survive.
    // The video case is critical: a .ogg URL that's actually video must be
    // rejected on the mediatype signal, since the URL extension alone would
    // otherwise match the AUDIO_EXT_RE whitelist.
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          query: {
            pages: [
              {
                pageid: 1,
                title: 'File:Water_drop.jpg',
                imageinfo: [{ url: 'https://upload.wikimedia.org/x/Water_drop.jpg', mime: 'image/jpeg', mediatype: 'BITMAP' }],
              },
              {
                pageid: 2,
                title: 'File:Water-flowing.ogv',
                imageinfo: [{ url: 'https://upload.wikimedia.org/x/Water-flowing.ogv', mime: 'video/ogg', mediatype: 'VIDEO' }],
              },
              {
                pageid: 3,
                title: 'File:Water-but-actually-video.ogg',
                // Pathological case: extension says .ogg but mediatype says
                // it's video. The new strict-mediatype path must reject it.
                imageinfo: [{ url: 'https://upload.wikimedia.org/x/Water-but-actually-video.ogg', mime: 'video/ogg', mediatype: 'VIDEO' }],
              },
              {
                pageid: 4,
                title: 'File:En-us-water.ogg',
                imageinfo: [{ url: 'https://upload.wikimedia.org/x/En-us-water.ogg', mime: 'application/ogg', mediatype: 'AUDIO' }],
              },
            ],
          },
        }),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);

    await expect(page.getByTestId('wad-panel')).toBeVisible();
    await expect(page.getByTestId('wad-audio-item')).toHaveCount(1);
    // Single item -> no "Download All" button is rendered.
    await expect(page.getByTestId('wad-download-all')).toHaveCount(0);
  });

  // Failure-mode coverage: if the MediaWiki API returns 5xx the extension
  // must fail quietly. No panel, no console crash, no infinite spinner.
  test('renders nothing when the API returns 500', async () => {
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({ status: 500, contentType: 'text/plain', body: 'boom' })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);

    // Give the content script time to attempt discovery + decide not to inject.
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    await expect(page.getByTestId('wad-panel')).toHaveCount(0);
  });

  // Minimize collapses the body/footer; clicking again restores them. Button
  // text toggles between minus (U+2212) and plus. Validates the only on-panel
  // user control beyond preview/download.
  test('minimize button toggles body visibility', async () => {
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          actionApiResponse([
            { title: 'File:En-us-water.ogg', url: 'https://upload.wikimedia.org/x/En-us-water.ogg' },
            { title: 'File:En-uk-water.ogg', url: 'https://upload.wikimedia.org/x/En-uk-water.ogg' },
          ])
        ),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);

    const body = page.locator('.audio-panel-body');
    const minimize = page.getByTestId('wad-minimize');

    await expect(body).toBeVisible();
    await minimize.click();
    await expect(body).toBeHidden();
    await expect(minimize).toHaveText('+');

    await minimize.click();
    await expect(body).toBeVisible();
    await expect(minimize).toHaveText('−');
  });

  // Regression test for the prefetch cache wiring (background.js audioCache).
  // The cache is silent in failure: if the wiring breaks, downloads still work
  // via the URL fallback path and the existing UI tests pass. This test pins
  // the cache HIT behavior so a regression is caught explicitly.
  //
  // Setup:
  //   * Mock the audio URL with a counter-instrumented route.
  //   * Wait until background.js has the URL in its cache (via the
  //     globalThis._wadInspectAudioCache introspection hook).
  //   * Click Download.
  //   * Assert the click did NOT trigger a second network fetch, proving
  //     the cached-bytes path was taken (Original mode uses a data: URL when
  //     bytes are cached, which doesn't hit the network).
  test('Original download uses prefetched cache (no second network fetch)', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    // OggS magic + a few padding bytes. chrome.downloads doesn't validate
    // the file contents, it just needs non-empty bytes to save.
    const FAKE_OGG = Buffer.from([
      0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);

    let audioFetchCount = 0;
    await context.route(AUDIO_URL, async (route) => {
      audioFetchCount++;
      await route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG });
    });

    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([{ title: 'File:En-us-water.ogg', url: AUDIO_URL }])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    // Wait for background.js to finish prefetching this URL. SW evaluate
    // reads the introspection hook directly; no message round-trip needed.
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) serviceWorker = await context.waitForEvent('serviceworker');
    await expect
      .poll(async () => serviceWorker.evaluate(
        (url) => globalThis._wadInspectAudioCache().cachedUrls.includes(url),
        AUDIO_URL,
      ))
      .toBe(true);

    // Sanity: prefetch did exactly one fetch.
    expect(audioFetchCount).toBe(1);

    // Click Download. With the cache populated, background uses a data: URL
    // built from the cached bytes, so no second network fetch should occur.
    const downloadBtn = page.getByTestId('wad-download').first();
    await downloadBtn.click();
    await expect(downloadBtn).toContainText(/Downloaded/, { timeout: 15_000 });

    // The assertion that earns the test: the click triggered zero new fetches.
    // A regression that bypasses the cache would bump this to 2.
    expect(audioFetchCount).toBe(1);
  });

  // Regression: successful Download buttons stay green/Downloaded (no auto-
  // reset), and when EVERY individual button has been clicked successfully,
  // the Download All button auto-flips to Downloaded too, so the user can
  // tell at a glance which items they've already saved.
  test('Downloaded state persists; all-individual completes auto-flips Download All', async () => {
    const URL_A = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const URL_B = 'https://upload.wikimedia.org/x/En-uk-water.ogg';
    const FAKE_OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
    await context.route(URL_A, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route(URL_B, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([
          { title: 'File:En-us-water.ogg', url: URL_A },
          { title: 'File:En-uk-water.ogg', url: URL_B },
        ])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    const btnA = page.getByTestId('wad-download').nth(0);
    const btnB = page.getByTestId('wad-download').nth(1);
    const btnAll = page.getByTestId('wad-download-all');

    // Click the first individual download, wait for Downloaded.
    await btnA.click();
    await expect(btnA).toContainText(/Downloaded/, { timeout: 15_000 });

    // Confirm persistence: well past the old 2 s auto-reset window, button
    // A is still in Downloaded state. The other buttons are unchanged.
    await page.waitForTimeout(2500);
    await expect(btnA).toContainText(/Downloaded/);
    await expect(btnB).not.toContainText(/Downloaded/);
    await expect(btnAll).not.toContainText(/Downloaded/);

    // Downloaded buttons stay clickable so the user can re-download.
    await expect(btnA).toBeEnabled();

    // Click the second individual download. Now both items are downloaded,
    // so Download All should auto-flip to Downloaded without being clicked.
    await btnB.click();
    await expect(btnB).toContainText(/Downloaded/, { timeout: 15_000 });
    await expect(btnAll).toContainText(/Downloaded/, { timeout: 5_000 });
  });

  // Symmetric direction: clicking Download All should flip every individual
  // row's button to Downloaded too, mirroring the all-individual-flips-the-
  // batch behavior above.
  test('Download All flips each row\'s individual button to Downloaded', async () => {
    const URL_A = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const URL_B = 'https://upload.wikimedia.org/x/En-uk-water.ogg';
    const FAKE_OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
    await context.route(URL_A, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route(URL_B, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([
          { title: 'File:En-us-water.ogg', url: URL_A },
          { title: 'File:En-uk-water.ogg', url: URL_B },
        ])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    const btnA = page.getByTestId('wad-download').nth(0);
    const btnB = page.getByTestId('wad-download').nth(1);
    const btnAll = page.getByTestId('wad-download-all');

    // Before: nothing is Downloaded.
    await expect(btnA).not.toContainText(/Downloaded/);
    await expect(btnB).not.toContainText(/Downloaded/);

    await btnAll.click();

    // Download All shows 2/2 Downloaded once everything settles.
    await expect(btnAll).toContainText(/2\/2/, { timeout: 30_000 });

    // Symmetric flip: every row's individual button is also Downloaded.
    await expect(btnA).toContainText(/Downloaded/);
    await expect(btnB).toContainText(/Downloaded/);
  });

  // Regression: minimize >2s -> background evicts cached bytes and aborts
  // in-flight prefetch. Re-opening after dismissal triggers a fresh prefetch.
  // This pins the "user signaled disengagement" cleanup path.
  // Regression for the dismiss-aborts-real-download bug: when the click
  // path issues its own validated fetch (source='click' inflight entry),
  // a PANEL_DISMISSED that fires during that fetch must NOT abort it.
  // Only opportunistic prefetches should be abortable on dismiss.
  //
  // Setup that forces the click path to its own-fetch branch: the prefetch
  // is made to fail, so when the click hits ensureValidatedBytes there is
  // no cached bytes and no in-flight prefetch to await. It registers
  // source='click' and fetches itself.
  test('PANEL_DISMISSED does not abort a click-initiated Original download', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const FAKE_OGG = Buffer.from([
      0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);

    let fetchCount = 0;
    await context.route(AUDIO_URL, async (route) => {
      fetchCount++;
      if (fetchCount === 1) {
        // First fetch is the auto-prefetch; fail it so the click path
        // is forced into its own-fetch branch.
        await route.abort();
      } else {
        // Click-path fetch: delay long enough for the dismiss timer
        // (minimize + 2 s) to land while we're still in flight.
        await new Promise(r => setTimeout(r, 4000));
        await route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG });
      }
    });

    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([{ title: 'File:En-us-water.ogg', url: AUDIO_URL }])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    // Wait long enough for the prefetch to have failed (it aborts fast).
    await page.waitForTimeout(300);

    const downloadBtn = page.getByTestId('wad-download').first();
    await downloadBtn.click();
    await expect(downloadBtn).toHaveText('Downloading...');
    await expect(downloadBtn).toBeDisabled();

    // Minimize while the click-path fetch is in flight (~500 ms in);
    // the dismiss timer (2 s) will fire ~2.5 s into the fetch.
    await page.waitForTimeout(500);
    await page.getByTestId('wad-minimize').click();

    // The fetch still has ~3 s left; PANEL_DISMISSED will fire mid-fetch.
    // The fix asserts: the click-source inflight survives, fetch completes,
    // button reaches Downloaded. Pre-fix it would have flipped to Failed.
    await expect(downloadBtn).toContainText(/Downloaded/, { timeout: 10_000 });
  });

  // Companion to the test above, covering the other half of the claim guard.
  // That one pins "the fetch is not aborted"; this one pins "the URL is not
  // tombstoned or evicted either". Background holds a download claim for the
  // whole of a user-initiated download (src/shared/download-claims.mjs), and
  // dismissUrls skips claimed URLs outright. Without that, PANEL_DISMISSED
  // tombstoned the URL mid-download, which blocked addToCache here and, on
  // the Convert path, made addTranscoded revoke the blob URL that
  // chrome.downloads was about to read.
  //
  // Setup differs from the test above on purpose: the prefetch is allowed to
  // succeed, so the click path takes its await-the-inflight-prefetch branch
  // rather than fetching for itself.
  test('PANEL_DISMISSED leaves an active download\'s URL cached, not tombstoned', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const FAKE_OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);

    let fetchCount = 0;
    await context.route(AUDIO_URL, async (route) => {
      fetchCount++;
      // Slow enough that the dismiss timer (minimize + 2 s) lands while the
      // download is still waiting on these bytes.
      await new Promise(r => setTimeout(r, 4000));
      await route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG });
    });
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([{ title: 'File:En-us-water.ogg', url: AUDIO_URL }])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    const downloadBtn = page.getByTestId('wad-download').first();
    await downloadBtn.click();          // claims the URL
    await page.waitForTimeout(500);
    await page.getByTestId('wad-minimize').click();   // dismiss fires mid-fetch

    await expect(downloadBtn).toContainText(/Downloaded/, { timeout: 20_000 });

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    const cached = await sw.evaluate(
      (url) => globalThis._wadInspectAudioCache().cachedUrls.includes(url),
      AUDIO_URL,
    );
    // The assertion that earns the test. Pre-fix this was false: the dismiss
    // aborted the in-flight prefetch and tombstoned the URL, so the click
    // path had to refetch and the bytes never landed in the cache.
    expect(cached).toBe(true);
    expect(fetchCount).toBe(1);
  });

  test('minimize >2s evicts the prefetch cache; reopening re-prefetches', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const FAKE_OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
    await context.route(AUDIO_URL, async (route) => {
      await route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG });
    });
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([{ title: 'File:En-us-water.ogg', url: AUDIO_URL }])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    const cacheHasUrl = () => sw.evaluate(
      (url) => globalThis._wadInspectAudioCache().cachedUrls.includes(url),
      AUDIO_URL,
    );

    // Wait for initial prefetch to populate the cache.
    await expect.poll(cacheHasUrl).toBe(true);

    // Click minimize. The 2s dismiss timer is now armed.
    await page.getByTestId('wad-minimize').click();

    // Poll until the cache empties. The dismiss message fires at ~2s; poll
    // a few seconds past that to give it room.
    await expect.poll(cacheHasUrl, { timeout: 5000 }).toBe(false);

    // Click minimize again to restore the panel. Should re-fire PREFETCH_AUDIO.
    await page.getByTestId('wad-minimize').click();
    await expect.poll(cacheHasUrl, { timeout: 5000 }).toBe(true);
  });

  // Geometry sweep. Verifies the clamp()-based responsive sizing keeps the
  // panel inside the viewport on the screen sizes from the test matrix. Uses
  // 20 mocked items so the body fills past its height cap and the assertions
  // actually exercise the clamp ceiling.
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1366, height: 768 },
    { width: 1536, height: 864 },
    { width: 1920, height: 1080 },
  ]) {
    test(`panel fits viewport at ${viewport.width}x${viewport.height}`, async () => {
      await context.route('**/w/api.php**', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            actionApiResponse(
              Array.from({ length: 20 }, (_, i) => ({
                title: `File:En-us-word${i}.ogg`,
                url: `https://upload.wikimedia.org/x/En-us-word${i}.ogg`,
              }))
            )
          ),
        })
      );

      const page = await context.newPage();
      await page.setViewportSize(viewport);
      await page.goto(WATER_URL);

      const panel = page.getByTestId('wad-panel');
      await expect(panel).toBeVisible();
      const box = await panel.boundingBox();
      if (!box) throw new Error('panel has no bounding box');

      // Width ceiling = clamp top (380). Floor is 260, but at 1280+ the
      // 22vw middle term always exceeds 260 so the floor is not exercised.
      expect(box.width).toBeLessThanOrEqual(380);
      expect(box.width).toBeGreaterThanOrEqual(260);

      // Panel must not extend past the viewport in either axis. 16px is the
      // resolved edge-gap on these widths (1.25vw > 16 -> clamped to 16).
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);

      // Height ceiling = header + body(clamp(180, 55vh, 500)) + footer. The
      // header/footer total ~100px; cap is whichever of 55vh / 500 is smaller.
      const bodyCap = Math.min(500, viewport.height * 0.55);
      expect(box.height).toBeLessThanOrEqual(bodyCap + 120);
    });
  }

  // Closure-binding regression. The shadow root is open (so Playwright +
  // tooling can pierce it), which also means a hostile page script could in
  // principle reach into the panel via host.shadowRoot. The defence is NOT
  // shadow opacity; it is that each button's click handler captures its own
  // AudioItem in a closure. No DOM attribute the page can rewrite (testid,
  // data-i, textContent, any data-* we ever add later) can retarget a real
  // user click to a different item.
  test('shadow-DOM click handler resists page DOM tampering', async () => {
    const URL_A = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const URL_B = 'https://upload.wikimedia.org/x/En-uk-water.ogg';
    const FAKE_OGG = Buffer.from([
      0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    await context.route(URL_A, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route(URL_B, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([
          { title: 'File:En-us-water.ogg', url: URL_A },
          { title: 'File:En-uk-water.ogg', url: URL_B },
        ])),
      })
    );

    // Monkey-patch chrome.downloads.download in the SW to capture the opts
    // it's called with. We then assert on the captured filename: data: URL
    // downloads from the cached-bytes path don't always fire Playwright's
    // download event, but the SW call is deterministic.
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await sw.evaluate(() => {
      globalThis.__capturedDownloads = [];
      const orig = chrome.downloads.download;
      chrome.downloads.download = function(opts, cb) {
        globalThis.__capturedDownloads.push({ filename: opts.filename, url: opts.url });
        return orig.call(this, opts, cb);
      };
    });

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();
    await expect(page.getByTestId('wad-audio-item')).toHaveCount(2);

    // Simulate a hostile page script reaching into the (open) shadow root
    // and rewriting everything it can on the FIRST download button to make
    // it impersonate the second. If the handler resolved its target item
    // from any DOM attribute or text, the click would download item B.
    await page.evaluate(() => {
      let host = null;
      for (const el of document.documentElement.querySelectorAll('div')) {
        if (el.shadowRoot && el.shadowRoot.querySelector('[data-testid="wad-panel"]')) {
          host = el;
          break;
        }
      }
      if (!host || !host.shadowRoot) throw new Error('panel host not found');
      const buttons = host.shadowRoot.querySelectorAll('[data-testid="wad-download"]');
      if (buttons.length !== 2) throw new Error(`expected 2 download buttons, got ${buttons.length}`);
      // Rewrite anything a page might exploit.
      buttons[0].setAttribute('data-i', '1');
      buttons[0].setAttribute('data-preview', '1');
      buttons[0].setAttribute('data-target-item', '1');
      buttons[0].textContent = '(impersonating B)';
    });

    // Click the first row's last button (we just clobbered its testid, so a
    // testid query would be wrong). A real Playwright click is isTrusted.
    const firstRow = page.getByTestId('wad-audio-item').nth(0);
    const dlBtn = firstRow.locator('button').last();
    await dlBtn.click();
    // Confirm the click reached our handler at all: the button text flips.
    await expect(dlBtn).toContainText(/Downloaded/, { timeout: 15_000 });

    // Read what the SW actually passed to chrome.downloads.download.
    const captured = await sw.evaluate(() => globalThis.__capturedDownloads);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    // The closure-captured item is A (En-us → "american" in the friendly
    // name). If tampering had succeeded, the filename would say "british".
    const filename = String(captured[captured.length - 1].filename).toLowerCase();
    expect(filename).toContain('american');
    expect(filename).not.toContain('british');
  });

  // A WAV source is the one case where Original and Convert would write the
  // same filename (LinguaLibre records in WAV, so it is common on real
  // entries). Original picks up a `_raw` tag; the live suite asserts the
  // matching `_48k-mono` conversion, which needs real FFmpeg. Every other
  // source keeps its plain name, asserted by the .ogg tests above.
  test('WAV source: Original download is tagged _raw', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/LL-Q1860_%28eng%29-Speaker-water.wav';
    // RIFF header; chrome.downloads only needs non-empty bytes to save.
    const FAKE_WAV = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
    await context.route(AUDIO_URL, (route) =>
      route.fulfill({ status: 200, contentType: 'audio/wav', body: FAKE_WAV })
    );
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([
          { title: 'File:LL-Q1860_(eng)-Speaker-water.wav', url: AUDIO_URL, mime: 'audio/wav' },
        ])),
      })
    );

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await sw.evaluate(() => {
      globalThis.__wadDownloads = [];
      const orig = chrome.downloads.download;
      chrome.downloads.download = function (opts, cb) {
        globalThis.__wadDownloads.push(opts.filename);
        return orig.call(this, opts, cb);
      };
    });

    const page = await context.newPage();
    await page.goto(WATER_URL);
    await expect(page.getByTestId('wad-panel')).toBeVisible();

    const downloadBtn = page.getByTestId('wad-download').first();
    await downloadBtn.click();
    await expect(downloadBtn).toContainText(/Downloaded/, { timeout: 15_000 });

    const captured = await sw.evaluate(() => globalThis.__wadDownloads);
    expect(captured).toEqual(['english_water_Speaker_raw.wav']);
  });

  // Regression: in Original mode the button used to stay enabled while the
  // request ran, so a double-click started two downloads and Chrome saved
  // the second copy as "... (1).ogg".
  test('Original: a double-click saves the file once', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/En-us-water.ogg';
    const FAKE_OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
    await context.route(AUDIO_URL, (route) => route.fulfill({ status: 200, contentType: 'audio/ogg', body: FAKE_OGG }));
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([{ title: 'File:En-us-water.ogg', url: AUDIO_URL }])),
      })
    );

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await sw.evaluate(() => {
      globalThis.__wadDownloadCount = 0;
      const orig = chrome.downloads.download;
      chrome.downloads.download = function (opts, cb) {
        globalThis.__wadDownloadCount++;
        return orig.call(this, opts, cb);
      };
    });

    const page = await context.newPage();
    await page.goto(WATER_URL);
    const btn = page.getByTestId('wad-download').first();
    await btn.dblclick();
    await expect(btn).toContainText(/Downloaded/, { timeout: 15_000 });
    // Give a second request, if one had started, time to reach the SW.
    await page.waitForTimeout(1000);
    expect(await sw.evaluate(() => globalThis.__wadDownloadCount)).toBe(1);
  });

  // PRIVACY.md promises requests go out without cookies. Preview plays
  // through a media element in the page, which by default sends cookies
  // cross-site; upload.wikimedia.org sets a SameSite=None WMF-Uniq ID cookie.
  test('Preview plays without sending cookies to upload.wikimedia.org', async () => {
    const AUDIO_URL = 'https://upload.wikimedia.org/x/En-us-water.wav';
    await context.addCookies([{
      name: 'WMF-Uniq', value: 'tracker', domain: 'upload.wikimedia.org', path: '/',
      secure: true, httpOnly: true, sameSite: 'None',
    }]);
    /** @type {string[]} */
    const cookies = [];
    let hits = 0;
    const wav = toneWav(1, 8000);
    await context.route(AUDIO_URL, async (route) => {
      hits++;
      const sent = (await route.request().allHeaders()).cookie;
      if (sent) cookies.push(sent);
      await route.fulfill({
        status: 200,
        contentType: 'audio/wav',
        headers: { 'access-control-allow-origin': '*' },
        body: wav,
      });
    });
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([{ title: 'File:En-us-water.wav', url: AUDIO_URL, mime: 'audio/wav' }])),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);
    const preview = page.getByTestId('wad-preview').first();
    await preview.click();
    await expect(preview).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    expect(hits).toBeGreaterThan(0);
    expect(cookies).toEqual([]);
  });

  // Convert end to end against the real vendored FFmpeg core, offline. The
  // WAV must land on disk with the fixed recipe (48 kHz, mono, 16-bit PCM)
  // under the `_48k-mono` name, and the blob URL the offscreen document
  // handed out must be revoked once the download has completed: the SW
  // closes the request's port, and offscreen ties the URL to that port.
  test('Convert: WAV lands with the fixed recipe and its blob URL is revoked after', async () => {
    test.setTimeout(90_000);
    const AUDIO_URL = 'https://upload.wikimedia.org/x/LL-Q1860_%28eng%29-Speaker-water.wav';
    await context.route(AUDIO_URL, (route) =>
      route.fulfill({ status: 200, contentType: 'audio/wav', body: toneWav(1, 8000) })
    );
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionApiResponse([
          { title: 'File:LL-Q1860_(eng)-Speaker-water.wav', url: AUDIO_URL, mime: 'audio/wav' },
        ])),
      })
    );

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await sw.evaluate(async () => {
      await chrome.storage.sync.set({ mode: 'convert' });
      globalThis.__wadDownloads = [];
      const orig = chrome.downloads.download;
      chrome.downloads.download = async function (opts) {
        const id = await orig.call(this, opts);
        globalThis.__wadDownloads.push({ id, filename: opts.filename, url: opts.url });
        return id;
      };
    });

    const page = await context.newPage();
    await page.goto(WATER_URL);
    const btn = page.getByTestId('wad-download').first();
    await btn.click();
    await expect(btn).toContainText(/Downloaded/, { timeout: 60_000 });

    const [saved] = await sw.evaluate(() => globalThis.__wadDownloads);
    expect(saved.filename).toBe('english_water_Speaker_48k-mono.wav');
    expect(saved.url).toMatch(/^blob:chrome-extension:/);

    // The bytes on disk are FFmpeg's output, not the 8 kHz source.
    const [item] = await sw.evaluate((id) => chrome.downloads.search({ id }), saved.id);
    const wav = fs.readFileSync(item.filename);
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.toString('latin1', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(20)).toBe(1);      // PCM
    expect(wav.readUInt16LE(22)).toBe(1);      // mono
    expect(wav.readUInt32LE(24)).toBe(48000);  // sample rate
    expect(wav.readUInt16LE(34)).toBe(16);     // bits per sample

    // Blob URLs are scoped to the extension origin, so an extension page can
    // resolve one minted by the offscreen document until it is revoked.
    const extensionId = sw.url().split('/')[2];
    const probe = await context.newPage();
    await probe.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect.poll(
      () => probe.evaluate((u) => fetch(u).then(() => 'live', () => 'revoked'), saved.url),
      { timeout: 5_000 },
    ).toBe('revoked');
  });

  // Every non-default output setting, through the real vendored core. The
  // default recipe is covered above. A WAV source converted to WAV gets a
  // settings tag; to FLAC it keeps its plain name. Stereo sources show that
  // "source" channels and rate pass through untouched.
  const OUTPUT_CASES = [
    { settings: { outputFormat: 'wav24', sampleRate: '48000', channels: '1' }, srcChannels: 1,
      file: 'english_water_Speaker_24bit-48k-mono.wav', header: { container: 'wav', channels: 1, rate: 48000, bits: 24 } },
    { settings: { outputFormat: 'flac', sampleRate: '48000', channels: '1' }, srcChannels: 1,
      file: 'english_water_Speaker.flac', header: { container: 'flac', channels: 1, rate: 48000, bits: 16 } },
    { settings: { outputFormat: 'wav16', sampleRate: '44100', channels: '1' }, srcChannels: 1,
      file: 'english_water_Speaker_16bit-44.1k-mono.wav', header: { container: 'wav', channels: 1, rate: 44100, bits: 16 } },
    { settings: { outputFormat: 'wav24', sampleRate: 'source', channels: 'source' }, srcChannels: 2,
      file: 'english_water_Speaker_24bit.wav', header: { container: 'wav', channels: 2, rate: 8000, bits: 24 } },
    { settings: { outputFormat: 'flac', sampleRate: 'source', channels: 'source' }, srcChannels: 2,
      file: 'english_water_Speaker.flac', header: { container: 'flac', channels: 2, rate: 8000, bits: 16 } },
  ];
  for (const c of OUTPUT_CASES) {
    const { outputFormat, sampleRate, channels } = c.settings;
    test(`Convert output ${outputFormat} / ${sampleRate} / ${channels} from ${c.srcChannels}ch`, async () => {
      test.setTimeout(90_000);
      const AUDIO_URL = 'https://upload.wikimedia.org/x/LL-Q1860_%28eng%29-Speaker-water.wav';
      await context.route(AUDIO_URL, (route) =>
        route.fulfill({ status: 200, contentType: 'audio/wav', body: toneWav(1, 8000, c.srcChannels) })
      );
      await context.route('**/w/api.php**', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(actionApiResponse([
            { title: 'File:LL-Q1860_(eng)-Speaker-water.wav', url: AUDIO_URL, mime: 'audio/wav' },
          ])),
        })
      );

      let [sw] = context.serviceWorkers();
      if (!sw) sw = await context.waitForEvent('serviceworker');
      await sw.evaluate(async (settings) => {
        await chrome.storage.sync.set({ mode: 'convert', ...settings });
        globalThis.__wadDownloads = [];
        const orig = chrome.downloads.download;
        chrome.downloads.download = async function (opts) {
          const id = await orig.call(this, opts);
          globalThis.__wadDownloads.push({ id, filename: opts.filename });
          return id;
        };
      }, c.settings);

      const page = await context.newPage();
      await page.goto(WATER_URL);
      const btn = page.getByTestId('wad-download').first();
      await btn.click();
      await expect(btn).toContainText(/Downloaded/, { timeout: 60_000 });

      const [saved] = await sw.evaluate(() => globalThis.__wadDownloads);
      expect(saved.filename).toBe(c.file);
      const [item] = await sw.evaluate((id) => chrome.downloads.search({ id }), saved.id);
      expect(audioHeader(fs.readFileSync(item.filename))).toEqual(c.header);
    });
  }

  test('renders nothing when no audio is discovered', async () => {
    await context.route('**/w/api.php**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ query: { pages: [] } }),
      })
    );

    const page = await context.newPage();
    await page.goto(WATER_URL);

    // Give the content script a moment to run discovery + decide not to inject.
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    await expect(page.getByTestId('wad-panel')).toHaveCount(0);
  });
});
