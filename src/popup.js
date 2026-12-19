// @ts-check
// popup.js: Settings for download mode and optional conversion output profile.

import {
  DEFAULT_OUTPUT_SETTINGS,
  formatOutputSummary,
  normalizeOutputSettings,
} from './shared/output-settings.mjs';

/** @type {HTMLInputElement[]} */
const radios = /** @type {HTMLInputElement[]} */ (
  [...document.querySelectorAll('input[name="mode"]')]
);
const wavWarning = /** @type {HTMLElement} */ (document.getElementById('wav-warning'));
const outputSummary = /** @type {HTMLElement} */ (document.getElementById('output-summary'));
const outputFormatEl = /** @type {HTMLSelectElement} */ (document.getElementById('output-format'));
const sampleRateEl = /** @type {HTMLSelectElement} */ (document.getElementById('sample-rate'));
const channelsEl = /** @type {HTMLSelectElement} */ (document.getElementById('channels'));
const statusEl = /** @type {HTMLElement} */ (document.getElementById('status'));
/** @type {number | null} */
let statusTimer = null;

/** @returns {'original' | 'convert' | 'both'} */
function getSelectedMode() {
  const v = radios.find(r => r.checked)?.value;
  return v === 'convert' || v === 'both' ? v : 'original';
}

function getOutputSettings() {
  return normalizeOutputSettings({
    outputFormat: outputFormatEl.value,
    sampleRate: sampleRateEl.value,
    channels: channelsEl.value,
  });
}

function updateWarningVisibility() {
  const mode = getSelectedMode();
  wavWarning.classList.toggle('show', mode === 'convert' || mode === 'both');
  outputSummary.textContent = formatOutputSummary(getOutputSettings());
}

/**
 * @param {string} message
 * @param {'success' | 'error'} type
 * @param {number} [duration]
 */
function showStatus(message, type, duration = 1500) {
  statusEl.textContent = message;
  statusEl.className = `status ${type}`;
  statusEl.style.display = 'block';
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    statusEl.style.display = 'none';
    statusTimer = null;
  }, duration);
}

async function loadSettings() {
  try {
    const stored = await chrome.storage.sync.get({
      mode: 'original',
      ...DEFAULT_OUTPUT_SETTINGS,
    });
    const radio = radios.find(r => r.value === stored.mode);
    if (radio) radio.checked = true;
    const settings = normalizeOutputSettings(stored);
    outputFormatEl.value = settings.outputFormat;
    sampleRateEl.value = settings.sampleRate;
    channelsEl.value = settings.channels;
    updateWarningVisibility();
  } catch {
    showStatus('Could not load settings', 'error', 3000);
  }
}

// UI changes apply synchronously (radio state + summary); storage.set is
// then awaited.
async function saveSettings() {
  const mode = getSelectedMode();
  const outputSettings = getOutputSettings();
  updateWarningVisibility();
  try {
    await chrome.storage.sync.set({ mode, ...outputSettings });
    // Switching INTO Convert/Both is a "download imminent" signal too.
    notifyPopupOpened();
  } catch {
    showStatus('Failed to save', 'error', 3000);
  }
}

// Popup open is the strongest "download imminent" signal we get.
function notifyPopupOpened() {
  try {
    chrome.runtime.sendMessage({ type: 'POPUP_OPENED' });
  } catch { /* opportunistic */ }
}

radios.forEach(r => r.addEventListener('change', saveSettings));
[outputFormatEl, sampleRateEl, channelsEl].forEach(el => el.addEventListener('change', saveSettings));
loadSettings();
notifyPopupOpened();
