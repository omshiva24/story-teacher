'use strict';

const { createTtsService, pcmToWav, sampleRateOf, cleanSpeechText, readsVerbatim, rankModels, toWav, VOICES } = require('../src/services/ttsService');

function fakeSdk({ models = ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash'], fail = null } = {}) {
  const calls = [];
  const sdk = {
    GoogleGenAI: function GoogleGenAI() {
      this.models = {
        list: async () => (async function* gen() {
          for (const name of models) yield { name: `models/${name}` };
        })(),
        generateContent: async (request) => {
          calls.push(request);
          if (fail) throw fail;
          return { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(480).toString('base64') } }] } }] };
        },
      };
    },
  };
  return { sdk, calls };
}

describe('tts helpers', () => {
  test('wraps PCM in a valid WAV header', () => {
    const wav = pcmToWav(Buffer.alloc(100), 24000);
    expect(wav.length).toBe(144);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt32LE(40)).toBe(100);
  });

  test('reads the sample rate from the mime type', () => {
    expect(sampleRateOf('audio/L16;codec=pcm;rate=16000')).toBe(16000);
    expect(sampleRateOf('')).toBe(24000);
  });

  test('knows which voice models read their input word for word', () => {
    expect(readsVerbatim('gemini-3.8-flash-lite-tts')).toBe(true);
    expect(readsVerbatim('gemini-4-flash-tts')).toBe(true);
    expect(readsVerbatim('gemini-2.5-flash-preview-tts')).toBe(false);
    expect(readsVerbatim('gemini-3.5-flash-tts')).toBe(false);
    expect(readsVerbatim('some-voice')).toBe(false);
  });

  test('ranks the fastest voice models first', () => {
    expect(rankModels(['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts', 'other-tts', 'gemini-3.8-flash-lite-tts'])).toEqual([
      'gemini-3.8-flash-lite-tts',
      'gemini-3.8-flash-tts',
      'gemini-2.5-flash-preview-tts',
      'other-tts',
    ]);
  });

  test('keeps WAV audio as it is and wraps raw PCM', () => {
    const wav = pcmToWav(Buffer.alloc(10), 24000);
    expect(toWav(wav, 'audio/wav')).toBe(wav);
    const wrapped = toWav(Buffer.alloc(10), 'audio/L16;codec=pcm;rate=16000');
    expect(wrapped.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wrapped.readUInt32LE(24)).toBe(16000);
  });

  test('cleans and limits the text', () => {
    expect(cleanSpeechText('  Hi <b>there</b>  {x} ')).toBe('Hi b there /b x');
    expect(cleanSpeechText('a'.repeat(2000))).toHaveLength(900);
    expect(cleanSpeechText(42)).toBe('');
  });
});

describe('createTtsService', () => {
  test('finds a TTS model and returns WAV audio in the chosen voice', async () => {
    const { sdk, calls } = fakeSdk();
    const tts = createTtsService({ apiKey: 'k', sdk });
    const wav = await tts.synthesize('Meera saw a plant.', 'male');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(calls[0].model).toBe('gemini-2.5-flash-preview-tts');
    expect(calls[0].config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe(VOICES.male);
    expect(calls[0].contents[0].parts[0].text).toContain('Meera saw a plant.');
  });

  test('caches audio for the same text and voice', async () => {
    const { sdk, calls } = fakeSdk();
    const tts = createTtsService({ apiKey: 'k', sdk });
    await tts.synthesize('Hello there.', 'female');
    await tts.synthesize('Hello there.', 'female');
    await tts.synthesize('Hello there.', 'male');
    expect(calls).toHaveLength(2);
  });

  test('fails clearly without a key, without a TTS model, or on errors', async () => {
    await expect(createTtsService({ apiKey: '' }).synthesize('Hi', 'female')).rejects.toMatchObject({ code: 'TTS_UNAVAILABLE' });
    const noModel = createTtsService({ apiKey: 'k', sdk: fakeSdk({ models: ['gemini-3.8-flash'] }).sdk });
    await expect(noModel.synthesize('Hi', 'female')).rejects.toMatchObject({ code: 'TTS_UNAVAILABLE' });
    const broken = createTtsService({ apiKey: 'k', sdk: fakeSdk({ fail: new Error('boom AIzaSECRET') }).sdk });
    await expect(broken.synthesize('Hi', 'female')).rejects.toMatchObject({ code: 'TTS_FAILED' });
  });

  test('rests after a quota error so the device voice takes over', async () => {
    const quota = Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
    const { sdk, calls } = fakeSdk({ fail: quota });
    const tts = createTtsService({ apiKey: 'k', sdk });
    await expect(tts.synthesize('One', 'female')).rejects.toMatchObject({ code: 'TTS_FAILED' });
    await expect(tts.synthesize('Two', 'female')).rejects.toMatchObject({ code: 'TTS_BUSY' });
    expect(calls).toHaveLength(1);
  });

  test('uses Flash-Lite TTS first and sends it only the story text', async () => {
    const wav = pcmToWav(Buffer.alloc(48), 24000);
    const calls = [];
    const sdk = {
      GoogleGenAI: function GoogleGenAI() {
        this.models = {
          list: async () => (async function* gen() {
            for (const name of ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-lite-tts']) yield { name: `models/${name}` };
          })(),
          generateContent: async (request) => {
            calls.push(request);
            return { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }] } }] };
          },
        };
      },
    };
    const tts = createTtsService({ apiKey: 'k', sdk });
    const out = await tts.synthesize('Meera saw a plant.', 'female');
    expect(calls[0].model).toBe('gemini-3.8-flash-lite-tts');
    expect(calls[0].contents[0].parts[0].text).toBe('Meera saw a plant.');
    expect(calls[0].contents[0].parts[0].speechMetadata.style).toMatch(/storyteller/);
    expect(out.equals(wav)).toBe(true); // not wrapped twice
  });

  test('moves to the next voice model when one fails, and remembers the one that works', async () => {
    const calls = [];
    const sdk = {
      GoogleGenAI: function GoogleGenAI() {
        this.models = {
          list: async () => (async function* gen() {
            for (const name of ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts']) yield { name: `models/${name}` };
          })(),
          generateContent: async (request) => {
            calls.push(request.model);
            if (request.model === 'gemini-3.8-flash-lite-tts') throw Object.assign(new Error('not found'), { status: 404 });
            return { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(48).toString('base64') } }] } }] };
          },
        };
      },
    };
    const tts = createTtsService({ apiKey: 'k', sdk });
    await tts.synthesize('First.', 'female');
    await tts.synthesize('Second.', 'female');
    expect(calls).toEqual(['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-3.8-flash-tts']);
  });

  test('gives up within the time limit so the device voice can take over', async () => {
    const sdk = {
      GoogleGenAI: function GoogleGenAI() {
        this.models = {
          list: async () => (async function* gen() {
            yield { name: 'models/gemini-3.8-flash-lite-tts' };
          })(),
          generateContent: () => new Promise(() => {}), // never answers
        };
      },
    };
    const tts = createTtsService({ apiKey: 'k', sdk, timeoutMs: 30 });
    await expect(tts.synthesize('Slow.', 'female')).rejects.toMatchObject({ code: 'TTS_TIMEOUT' });
  });

  test('status check reports the model', async () => {
    const tts = createTtsService({ apiKey: 'k', sdk: fakeSdk().sdk });
    await expect(tts.checkStatus()).resolves.toMatchObject({ ok: true, model: 'gemini-2.5-flash-preview-tts' });
  });
});
