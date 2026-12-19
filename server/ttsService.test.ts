import test from 'node:test';
import assert from 'node:assert/strict';
import { clearTtsCache, executeTtsRequest } from './ttsService.ts';

test('executeTtsRequest rejects invalid or empty payloads with 400', async () => {
  clearTtsCache();
  const empty = await executeTtsRequest({ text: '   ' });
  assert.equal(empty.status, 400);
  assert.equal((empty.body as { code: string }).code, 'INVALID_TEXT');

  const badBody = await executeTtsRequest('not-an-object');
  assert.equal(badBody.status, 400);
  assert.equal((badBody.body as { code: string }).code, 'BAD_REQUEST');
});

test('executeTtsRequest synthesizes audio and serves subsequent identical text from cache', async () => {
  clearTtsCache();
  let calls = 0;
  const fakeSynthesizer = async (text: string, voice: string) => {
    calls += 1;
    return {
      audioBase64: Buffer.from(`WAV:${voice}:${text}`).toString('base64'),
      mimeType: 'audio/wav',
      model: 'gemini-3.8-flash-lite-tts',
    };
  };

  const first = await executeTtsRequest(
    { text: '  Option   B.  ', voice: 'InvalidVoice' },
    undefined,
    fakeSynthesizer
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers?.['X-TTS-Cache'], 'MISS');
  assert.equal((first.body as { voice: string }).voice, 'Kore');
  assert.equal((first.body as { mimeType: string }).mimeType, 'audio/wav');
  assert.equal((first.body as { cached: boolean }).cached, false);
  assert.equal(calls, 1);

  const second = await executeTtsRequest(
    { text: 'Option B.', voice: 'Kore' },
    undefined,
    fakeSynthesizer
  );
  assert.equal(second.status, 200);
  assert.equal(second.headers?.['X-TTS-Cache'], 'HIT');
  assert.equal((second.body as { cached: boolean }).cached, true);
  assert.equal(calls, 1);
});

test('executeTtsRequest surfaces clean error responses when synthesizer fails', async () => {
  clearTtsCache();
  const outcome = await executeTtsRequest({ text: 'Mitochondria.' }, undefined, async () => {
    const err = new Error('GEMINI_API_KEY missing') as Error & { code?: string; status?: number };
    err.code = 'TTS_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  });
  assert.equal(outcome.status, 503);
  assert.equal((outcome.body as { code: string }).code, 'TTS_NOT_CONFIGURED');
});

test('executeTtsRequest maps 429 quota exhaustion to TTS_QUOTA_EXCEEDED with Retry-After', async () => {
  clearTtsCache();
  const outcome = await executeTtsRequest({ text: 'Oxygen.' }, undefined, async () => {
    const err = new Error('429 Rate limit exceeded (limit: 10 requests per day). Please retry in 2m30s') as Error & {
      status?: number;
      name: string;
    };
    err.status = 429;
    err.name = 'RateLimitError';
    throw err;
  });
  assert.equal(outcome.status, 429);
  assert.equal((outcome.body as { code: string }).code, 'TTS_QUOTA_EXCEEDED');
  assert.equal(outcome.headers?.['Retry-After'], '150');
});

test('executeTtsRequest maps SDK APIUserAbortError / TimeoutError to 504 TTS_TIMEOUT', async () => {
  clearTtsCache();
  const outcome = await executeTtsRequest({ text: 'Carbon.' }, undefined, async () => {
    const err = new Error('Request aborted by client: AbortError: This operation was aborted');
    err.name = 'APIUserAbortError';
    throw err;
  });
  assert.equal(outcome.status, 504);
  assert.equal((outcome.body as { code: string }).code, 'TTS_TIMEOUT');
});

