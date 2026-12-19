import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePracticeQuestion,
  type NvidiaRuntimeConfig,
} from './nvidiaService.ts';

const TEST_CFG: NvidiaRuntimeConfig = {
  apiKey: 'nvapi-test-key',
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  visionModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  timeoutMs: 8000,
};

test('analyzePracticeQuestion fails over image scans directly to Gemini when NVIDIA safety screening returns 503', async () => {
  let nvidiaCalls = 0;
  let geminiCalls = 0;

  const result = await analyzePracticeQuestion(
    {
      imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      mimeType: 'image/png',
    },
    {
      config: TEST_CFG,
      overallBudgetMs: 12000,
      fetchImpl: (async () => {
        nvidiaCalls += 1;
        return new Response(
          JSON.stringify({
            error: { message: 'content safety screening is temporarily unavailable' },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
      geminiFallbackFn: async (payload) => {
        geminiCalls += 1;
        assert.ok(payload.imageBase64, 'should forward image pixels to Gemini fallback');
        return JSON.stringify({
          hasQuestion: true,
          question: '2. Which gas is released during photosynthesis?',
          options: ['A. Carbon dioxide', 'B. Oxygen', 'C. Nitrogen', 'D. Methane'],
          explanation: 'Plants release oxygen as a byproduct of photosynthesis.',
          correctOption: 'B',
          answer: 'Oxygen',
          confidence: 0.96,
          ambiguity: '',
          isIncomplete: false,
        });
      },
    }
  );

  assert.equal(nvidiaCalls, 1);
  assert.equal(geminiCalls, 1);
  assert.equal(result.hasQuestion, true);
  assert.equal(result.correctOption, 'B');
  assert.equal(result.answer, 'Oxygen');
});

test('analyzePracticeQuestion falls back to NVIDIA text-only if Gemini vision fallback fails and OCR text exists', async () => {
  const seenBodies: string[] = [];

  const result = await analyzePracticeQuestion(
    {
      imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      mimeType: 'image/png',
      question: 'Which planet is closest to the Sun?',
      options: ['A. Venus', 'B. Mercury', 'C. Earth', 'D. Mars'],
    },
    {
      config: TEST_CFG,
      overallBudgetMs: 12000,
      fetchImpl: (async (_url, init) => {
        const bodyStr = String(init?.body ?? '');
        seenBodies.push(bodyStr);
        if (seenBodies.length === 1) {
          return new Response(
            JSON.stringify({
              error: { message: 'content safety screening is temporarily unavailable' },
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'Which planet is closest to the Sun?',
                    options: ['A. Venus', 'B. Mercury', 'C. Earth', 'D. Mars'],
                    explanation: 'Mercury is the innermost planet in our solar system.',
                    correctOption: 'B',
                    answer: 'Mercury',
                    confidence: 0.98,
                    ambiguity: '',
                    isIncomplete: false,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
      geminiFallbackFn: async () => {
        throw new Error('Gemini temporarily unavailable');
      },
    }
  );

  assert.equal(seenBodies.length, 2);
  assert.equal(result.correctOption, 'B');
  assert.equal(result.answer, 'Mercury');
});

test('analyzePracticeQuestion never triggers Gemini fallback on CLIENT_CANCELLED', async () => {
  const controller = new AbortController();
  controller.abort();
  let geminiCalls = 0;

  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        {
          imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          mimeType: 'image/png',
        },
        {
          config: TEST_CFG,
          signal: controller.signal,
          geminiFallbackFn: async () => {
            geminiCalls += 1;
            return '{}';
          },
        }
      ),
    (err: { code?: string }) => err.code === 'CLIENT_CANCELLED'
  );
  assert.equal(geminiCalls, 0);
});

test('analyzePracticeQuestion skips NVIDIA and fast-routes to Gemini when circuit breaker is active', async () => {
  const {
    recordSafetyScreeningOutageForTests,
    resetSafetyScreeningCircuitBreakerForTests,
  } = await import('./nvidiaService.ts');

  resetSafetyScreeningCircuitBreakerForTests();
  recordSafetyScreeningOutageForTests(Date.now());

  let nvidiaCalls = 0;
  let geminiCalls = 0;

  const result = await analyzePracticeQuestion(
    {
      imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      mimeType: 'image/png',
    },
    {
      config: TEST_CFG,
      fetchImpl: (async () => {
        nvidiaCalls += 1;
        throw new Error('NVIDIA should not be called when circuit breaker is open');
      }) as typeof fetch,
      geminiFallbackFn: async () => {
        geminiCalls += 1;
        return JSON.stringify({
          hasQuestion: true,
          question: 'What is 2 + 2?',
          options: ['A. 3', 'B. 4', 'C. 5', 'D. 6'],
          explanation: '2 + 2 = 4',
          correctOption: 'B',
          answer: '4',
          confidence: 1.0,
          ambiguity: '',
          isIncomplete: false,
        });
      },
    }
  );

  assert.equal(nvidiaCalls, 0, 'NVIDIA should be bypassed entirely during circuit breaker');
  assert.equal(geminiCalls, 1, 'Gemini fallback should be called directly');
  assert.equal(result.correctOption, 'B');
  assert.equal(result.answer, '4');

  resetSafetyScreeningCircuitBreakerForTests();
});

test('analyzePracticeQuestion propagates Gemini 429 quota exhaustion as QUOTA_EXCEEDED instead of falling back to 503', async () => {
  await assert.rejects(
    () =>
      analyzePracticeQuestion(
        {
          imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          mimeType: 'image/png',
        },
        {
          config: TEST_CFG,
          overallBudgetMs: 12000,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                error: { message: 'content safety screening is temporarily unavailable' },
              }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            )) as typeof fetch,
          geminiFallbackFn: async () => {
            const err = new Error('Rate limit exceeded for model gemini-3.5-flash-lite') as Error & {
              status?: number;
            };
            err.status = 429;
            throw err;
          },
        }
      ),
    (err: { status?: number; code?: string; message?: string }) =>
      err.status === 429 && err.code === 'QUOTA_EXCEEDED' && err.message === 'AI tokens over.'
  );
});

test('executeGeminiPracticeFallback normalizes local timeout into TimeoutError instead of RequestAbortedError', async () => {
  const { executeGeminiPracticeFallback } = await import('./geminiVisionFallback.ts');

  await assert.rejects(
    () =>
      executeGeminiPracticeFallback(
        {
          question: 'What is 3 + 4?',
          options: ['A. 6', 'B. 7', 'C. 8', 'D. 9'],
        },
        {
          systemPrompt: 'Return strict JSON.',
          timeoutMs: 500,
          clientOverride: {
            interactions: {
              create: async (_params: unknown, opts?: { signal?: AbortSignal }) => {
                await new Promise((_resolve, reject) => {
                  opts?.signal?.addEventListener(
                    'abort',
                    () => {
                      const err = new Error(
                        'Request aborted by client: AbortError: This operation was aborted'
                      );
                      err.name = 'RequestAbortedError';
                      reject(err);
                    },
                    { once: true }
                  );
                });
                return { output_text: '{}' };
              },
            },
          } as never,
        }
      ),
    (err: { name?: string; code?: string; status?: number; message?: string }) =>
      err.name === 'TimeoutError' &&
      err.code === 'TIMEOUT' &&
      err.status === 504 &&
      !/request aborted by client/i.test(err.message ?? '')
  );
});

test('executeGeminiPracticeFallback throws AbortError when caller signal cancels the request', async () => {
  const { executeGeminiPracticeFallback } = await import('./geminiVisionFallback.ts');
  const controller = new AbortController();

  const promise = executeGeminiPracticeFallback(
    {
      question: 'What is 5 + 5?',
    },
    {
      systemPrompt: 'Return strict JSON.',
      signal: controller.signal,
      timeoutMs: 5000,
      clientOverride: {
        interactions: {
          create: async (_params: unknown, opts?: { signal?: AbortSignal }) => {
            await new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener(
                'abort',
                () => {
                  const err = new Error(
                    'Request aborted by client: AbortError: This operation was aborted'
                  );
                  err.name = 'RequestAbortedError';
                  reject(err);
                },
                { once: true }
              );
            });
            return { output_text: '{}' };
          },
        },
      } as never,
    }
  );

  setTimeout(() => controller.abort(), 20);

  await assert.rejects(
    () => promise,
    (err: { name?: string }) => err.name === 'AbortError'
  );
});

test('analyzePracticeQuestion classifies SDK RequestAbortedError helpers accurately', async () => {
  const { isGeminiFallbackAbortError, isGeminiFallbackTimeoutError } = await import(
    './geminiVisionFallback.ts'
  );

  const sdkAbortErr = new Error(
    'Request aborted by client: AbortError: This operation was aborted'
  );
  sdkAbortErr.name = 'RequestAbortedError';
  assert.equal(isGeminiFallbackAbortError(sdkAbortErr), true);
  assert.equal(isGeminiFallbackTimeoutError(sdkAbortErr), false);

  const timeoutErr = new Error('Gemini fallback timed out after 500ms.');
  timeoutErr.name = 'TimeoutError';
  assert.equal(isGeminiFallbackTimeoutError(timeoutErr), true);
  assert.equal(isGeminiFallbackAbortError(timeoutErr), false);
});
