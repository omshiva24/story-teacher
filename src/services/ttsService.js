/*! Story Teacher · © 2026 P Om Shiva (M.Tech CSE, Pondicherry University). All rights reserved. Copying or reuse without written permission is not allowed. */
'use strict';

/**
 * Human-sounding narration with Gemini text-to-speech.
 * - A female or male storyteller voice, told to read warmly for children.
 * - The TTS model is found automatically from the models this key can use,
 *   fastest first (Gemini 3.8 Flash-Lite TTS is Google's low-latency voice).
 * - If one voice model is slow or missing, the next one is tried, and the
 *   one that works is remembered.
 * - Audio is cached (same story text → same audio), so a replay costs nothing.
 * - Any failure throws quickly, and the browser falls back to its own voices.
 */

const crypto = require('crypto');
const { AppError } = require('../utils/errors');

const VOICES = Object.freeze({ female: 'Kore', male: 'Puck' });
// Fastest first: Flash-Lite TTS is built for low latency.
const PREFERRED_MODELS = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'gemini-3.5-flash-tts',
  'gemini-3-flash-tts',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-flash-tts',
];
const MAX_TEXT = 900;
const STYLE_WORDS = 'a warm, friendly storyteller talking to a child: natural pauses, gentle excitement, clear Indian English';
// Older voice models follow a spoken instruction placed before the text.
const STYLE = `Read this aloud like ${STYLE_WORDS}. Read only the text after the colon:`;
// A model that failed is skipped for this long, so later requests go straight to one that works.
const BAD_MODEL_MS = 10 * 60 * 1000;

/**
 * Gemini 3.8 and later voice models read their input word for word, so an
 * instruction in front of the text would be spoken aloud. For them the style
 * goes in speech metadata instead.
 * @param {string} modelName
 * @returns {boolean}
 */
function readsVerbatim(modelName) {
  const match = /gemini-(\d+)(?:\.(\d+))?/.exec(String(modelName));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2] || 0);
  return major > 3 || (major === 3 && minor >= 8);
}

/**
 * Orders the voice models this key can see: preferred ones first, then any other Flash TTS model.
 * @param {string[]} names
 * @returns {string[]}
 */
function rankModels(names) {
  const preferred = PREFERRED_MODELS.filter((p) => names.includes(p));
  const flash = names.filter((n) => /flash/.test(n) && !preferred.includes(n));
  const rest = names.filter((n) => !preferred.includes(n) && !flash.includes(n));
  return [...preferred, ...flash, ...rest];
}

/**
 * Newer models return a ready WAV file; older ones return raw PCM that needs a header.
 * @param {Buffer} bytes
 * @param {string} mimeType
 * @returns {Buffer}
 */
function toWav(bytes, mimeType) {
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return bytes;
  return pcmToWav(bytes, sampleRateOf(mimeType));
}

/**
 * Wraps raw 16-bit mono PCM in a WAV header so every browser can play it.
 * @param {Buffer} pcm
 * @param {number} sampleRate
 * @returns {Buffer}
 */
function pcmToWav(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Reads "rate=24000" from a mime type like "audio/L16;codec=pcm;rate=24000". */
function sampleRateOf(mimeType) {
  const match = /rate=(\d{4,6})/.exec(String(mimeType || ''));
  return match ? Number(match[1]) : 24000;
}

/**
 * Makes the text safe and short enough for one audio clip.
 * @param {unknown} text
 * @returns {string}
 */
function cleanSpeechText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[<>{}[\]\\`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

/**
 * @param {{ apiKey: string, model?: string, sdk?: object, timeoutMs?: number, maxEntries?: number }} options
 */
function createTtsService({ apiKey, model = '', sdk, timeoutMs = 12000, maxEntries = 40, now = Date.now }) {
  const audioCache = new Map(); // insertion order = age, for a simple LRU
  let clientPromise = null;
  let modelPromise = null;
  let disabledUntil = 0;
  let workingModel = '';
  const badUntil = new Map(); // model -> time it may be tried again

  function getClient() {
    if (!clientPromise) {
      clientPromise = Promise.resolve(sdk || import('@google/genai'))
        .then(({ GoogleGenAI }) => new GoogleGenAI({ apiKey }))
        .catch((err) => {
          clientPromise = null;
          throw err;
        });
    }
    return clientPromise;
  }

  /** Configured model, else the TTS models this key can see, fastest first. */
  function findModels() {
    if (model) return Promise.resolve([model]);
    if (!modelPromise) {
      modelPromise = (async () => {
        const ai = await getClient();
        const names = [];
        const pager = await ai.models.list({ config: { pageSize: 100 } });
        for await (const m of pager) {
          const name = String((m && m.name) || '').replace(/^models\//, '');
          if (/tts/i.test(name)) names.push(name);
        }
        const ranked = rankModels(names);
        if (ranked.length === 0) throw new AppError(503, 'TTS_UNAVAILABLE', 'No natural voice is available right now.');
        return ranked;
      })().catch((err) => {
        modelPromise = null;
        throw err;
      });
    }
    return modelPromise;
  }

  /** The model to try first: the last one that worked, then the ranked list, skipping recent failures. */
  async function candidates() {
    const ranked = await findModels();
    const ordered = [...new Set([workingModel, ...ranked].filter(Boolean))];
    const usable = ordered.filter((name) => !(badUntil.get(name) > now()));
    return usable.length > 0 ? usable : ordered;
  }

  /** One request to one voice model, within the time left. */
  async function callModel(ai, modelName, clean, voiceName, ms) {
    const verbatim = readsVerbatim(modelName);
    const part = verbatim ? { text: clean, speechMetadata: { style: STYLE_WORDS } } : { text: `${STYLE} ${clean}` };
    let timer;
    const call = ai.models.generateContent({
      model: modelName,
      contents: [{ role: 'user', parts: [part] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
      },
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AppError(504, 'TTS_TIMEOUT', 'The voice took too long.')), ms);
    });
    const response = await Promise.race([call, timeout]).finally(() => clearTimeout(timer));
    const parts = response?.candidates?.[0]?.content?.parts || [];
    const audio = parts.find((p) => p && p.inlineData && typeof p.inlineData.data === 'string');
    if (!audio) throw new AppError(502, 'TTS_FAILED', 'No audio came back.');
    return toWav(Buffer.from(audio.inlineData.data, 'base64'), audio.inlineData.mimeType);
  }

  function isQuota(err) {
    return /quota|RESOURCE_EXHAUSTED|429/i.test(String((err && err.message) || '')) || (err && err.status === 429);
  }

  function remember(key, wav) {
    audioCache.set(key, wav);
    while (audioCache.size > maxEntries) audioCache.delete(audioCache.keys().next().value);
  }

  /**
   * @param {string} text
   * @param {'female'|'male'} voice
   * @returns {Promise<Buffer>} WAV audio
   */
  async function synthesize(text, voice) {
    if (!apiKey) throw new AppError(503, 'TTS_UNAVAILABLE', 'Natural voice is not set up.');
    const clean = cleanSpeechText(text);
    if (!clean) throw new AppError(400, 'INVALID_INPUT', 'Nothing to read.');
    const voiceName = VOICES[voice] || VOICES.female;
    const key = crypto.createHash('sha256').update(`${voiceName}|${clean}`).digest('hex');
    if (audioCache.has(key)) {
      const wav = audioCache.get(key);
      audioCache.delete(key);
      audioCache.set(key, wav);
      return wav;
    }
    if (now() < disabledUntil) throw new AppError(503, 'TTS_BUSY', 'Natural voice is resting. Using the device voice.');

    const deadline = now() + timeoutMs;
    let lastError = null;
    try {
      const [ai, names] = await Promise.all([getClient(), candidates()]);
      for (const modelName of names) {
        const left = deadline - now();
        if (left <= 0) break;
        try {
          const wav = await callModel(ai, modelName, clean, voiceName, left);
          workingModel = modelName;
          badUntil.delete(modelName);
          remember(key, wav);
          return wav;
        } catch (err) {
          lastError = err;
          badUntil.set(modelName, now() + BAD_MODEL_MS);
          if (workingModel === modelName) workingModel = '';
          console.warn(`[tts] ${modelName} failed, trying the next voice model:`, redact(err));
        }
      }
    } catch (err) {
      lastError = err;
    }
    // Out of quota: stop asking for a while; the browser voice takes over.
    if (isQuota(lastError)) disabledUntil = now() + 10 * 60 * 1000;
    if (lastError instanceof AppError) throw lastError;
    if (lastError) console.warn('[tts] natural voice failed:', redact(lastError));
    throw new AppError(503, 'TTS_FAILED', 'Natural voice is not available right now.');
  }

  /** Diagnostic for the status page: which model, and does a tiny clip work. */
  async function checkStatus() {
    try {
      const started = now();
      const wav = await synthesize('Hello!', 'female');
      return { ok: true, model: workingModel || model || null, ms: now() - started, bytes: wav.length };
    } catch (err) {
      return { ok: false, code: (err && err.code) || null, message: String((err && err.message) || '').slice(0, 120) };
    }
  }

  return { synthesize, checkStatus, voices: Object.keys(VOICES) };
}

/** Removes anything that looks like an API key from an error message. */
function redact(err) {
  return String((err && err.message) || err || '')
    .replace(/AIza[\w-]+|AQ\.[\w.-]+/g, '[key]')
    .slice(0, 200);
}

module.exports = { createTtsService, pcmToWav, sampleRateOf, cleanSpeechText, readsVerbatim, rankModels, toWav, VOICES };
