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

