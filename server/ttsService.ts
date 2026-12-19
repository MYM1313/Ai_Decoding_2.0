import { GoogleGenAI } from '@google/genai';

export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_TTS_VOICE = 'Kore';
export const MAX_TTS_TEXT_CHARS = 1500;

const ALLOWED_TTS_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);

// Dedicated v1beta client for Gemini TTS (SDK 3.0+ defaults to v1 where TTS models 404).
let audioAi: GoogleGenAI | null = null;
let audioAiKey: string | null = null;

function getAudioGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) return null;
  if (audioAi && audioAiKey === apiKey) {
    return audioAi;
  }
  audioAi = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  audioAiKey = apiKey;
  return audioAi;
}

export interface TtsSynthesizePayload {
  text: string;
  voice?: string;
}

export interface TtsSynthesizeResult {
  audioBase64: string;
  mimeType: string;
  voice: string;
  model: string;
  cached: boolean;
}

export interface TtsHandlerOutcome {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown> | TtsSynthesizeResult;
}

export type TtsSynthesizerFn = (
  text: string,
  voice: string,
  signal?: AbortSignal
) => Promise<{ audioBase64: string; mimeType: string; model: string }>;

const MAX_CACHE_ENTRIES = 64;
const DEFAULT_QUOTA_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;
const ttsCache = new Map<string, { audioBase64: string; mimeType: string; model: string }>();
let quotaBlockedUntilMs = 0;

function getCachedTts(key: string) {
  const hit = ttsCache.get(key);
  if (!hit) return null;
  // Refresh insertion order for LRU eviction
  ttsCache.delete(key);
  ttsCache.set(key, hit);
  return hit;
}

function setCachedTts(
  key: string,
  value: { audioBase64: string; mimeType: string; model: string }
): void {
  if (ttsCache.has(key)) {
    ttsCache.delete(key);
  }
  ttsCache.set(key, value);
  if (ttsCache.size > MAX_CACHE_ENTRIES) {
    const oldest = ttsCache.keys().next().value;
    if (oldest !== undefined) {
      ttsCache.delete(oldest);
    }
  }
}

export function clearTtsCache(): void {
  ttsCache.clear();
  quotaBlockedUntilMs = 0;
}

export function isTtsConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { status?: number; code?: string; name?: string; message?: string };
  if (
    typed.status === 429 ||
    typed.name === 'RateLimitError' ||
    typed.code === 'RESOURCE_EXHAUSTED' ||
    typed.code === 'TTS_QUOTA_EXCEEDED'
  ) {
    return true;
  }
  const msg = typeof typed.message === 'string' ? typed.message : '';
  return /\b429\b|rate\s*limit|resource_exhausted|quota/i.test(msg);
}

function parseQuotaCooldownMs(err: unknown): number {
  const msg =
    err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : '';
  const match = msg.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (match && (match[1] || match[2] || match[3])) {
    const hours = Number(match[1] || 0);
    const mins = Number(match[2] || 0);
    const secs = Number(match[3] || 0);
    const parsedMs = Math.round((hours * 3600 + mins * 60 + secs) * 1000);
    if (parsedMs > 0) {
      return Math.max(60_000, Math.min(MAX_QUOTA_COOLDOWN_MS, parsedMs));
    }
  }
  return DEFAULT_QUOTA_COOLDOWN_MS;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { name?: string; code?: string; message?: string };
  if (typed.name === 'TimeoutError' || typed.code === 'TTS_TIMEOUT' || typed.code === 'TIMEOUT') {
    return true;
  }
  return typeof typed.message === 'string' && /timed?\s*out/i.test(typed.message);
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { name?: string; code?: string; message?: string };
  if (
    typed.name === 'AbortError' ||
    typed.name === 'APIUserAbortError' ||
    typed.name === 'RequestAbortedError' ||
    typed.code === 'CLIENT_CANCELLED'
  ) {
    return true;
  }
  return (
    typeof typed.message === 'string' &&
    /request aborted by client|operation was aborted/i.test(typed.message)
  );
}

export async function synthesizeGeminiSpeech(
  text: string,
  voice: string,
  signal?: AbortSignal
): Promise<{ audioBase64: string; mimeType: string; model: string }> {
  const client = getAudioGeminiClient();
  if (!client) {
    const err = new Error('GEMINI_API_KEY is not configured for voice synthesis.');
    (err as Error & { code?: string; status?: number }).code = 'TTS_NOT_CONFIGURED';
    (err as Error & { code?: string; status?: number }).status = 503;
    throw err;
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const model = process.env.GEMINI_TTS_MODEL?.trim() || DEFAULT_GEMINI_TTS_MODEL;
  const controller = new AbortController();
  const timeoutMs = 9_000;
  let timedOutLocally = false;
  let rejectTimeout: ((reason: Error) => void) | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    timedOutLocally = true;
    const timeoutErr = new Error(`TTS request timed out after ${timeoutMs}ms.`) as Error & {
      code?: string;
      status?: number;
    };
    timeoutErr.name = 'TimeoutError';
    timeoutErr.code = 'TTS_TIMEOUT';
    timeoutErr.status = 504;
    controller.abort(new DOMException(`TTS request timed out after ${timeoutMs}ms.`, 'TimeoutError'));
    rejectTimeout?.(timeoutErr);
  }, timeoutMs);
  const onAbort = () =>
    controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    // maxRetries: 0 prevents @google/genai from sleeping up to 60s on HTTP 429
    // while ignoring AbortSignal.
    const interaction = await Promise.race([
      client.interactions.create(
        {
          model,
          input: [
            {
              type: 'text',
              text,
              annotations: [
                {
                  type: 'speech_metadata',
                  style: 'Clear, natural, calm study tutor speaking an answer aloud',
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language: 'en-US',
                voice,
              },
            ],
          },
          store: false,
        },
        {
          maxRetries: 0,
          timeout: timeoutMs,
          signal: controller.signal,
        }
      ),
      timeoutPromise,
    ]);

    const outputAudio = interaction?.output_audio;
    if (!outputAudio?.data) {
      const err = new Error('TTS model returned empty audio output.');
      (err as Error & { code?: string; status?: number }).code = 'TTS_EMPTY_OUTPUT';
      (err as Error & { code?: string; status?: number }).status = 502;
      throw err;
    }

    return {
      audioBase64: outputAudio.data,
      mimeType: outputAudio.mime_type || 'audio/wav',
      model,
    };
  } catch (err: unknown) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (timedOutLocally || isTimeoutError(err)) {
      const timeoutErr = new Error(`TTS request timed out after ${timeoutMs}ms.`) as Error & {
        code?: string;
        status?: number;
      };
      timeoutErr.name = 'TimeoutError';
      timeoutErr.code = 'TTS_TIMEOUT';
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    if (isQuotaError(err)) {
      const cooldownMs = parseQuotaCooldownMs(err);
      quotaBlockedUntilMs = Math.max(quotaBlockedUntilMs, Date.now() + cooldownMs);
      const quotaErr = new Error('Voice synthesis quota exceeded. Falling back to device voice.') as Error & {
        code?: string;
        status?: number;
        retryAfterSec?: number;
      };
      quotaErr.code = 'TTS_QUOTA_EXCEEDED';
      quotaErr.status = 429;
      quotaErr.retryAfterSec = Math.ceil(cooldownMs / 1000);
      throw quotaErr;
    }
    if (isAbortError(err)) {
      const timeoutErr = new Error('TTS request timed out.') as Error & {
        code?: string;
        status?: number;
      };
      timeoutErr.name = 'TimeoutError';
      timeoutErr.code = 'TTS_TIMEOUT';
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function executeTtsRequest(
  rawBody: unknown,
  signal?: AbortSignal,
  synthesizer: TtsSynthesizerFn = synthesizeGeminiSpeech
): Promise<TtsHandlerOutcome> {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return {
      status: 400,
      body: { error: 'Invalid JSON request body.', code: 'BAD_REQUEST' },
    };
  }

  const body = rawBody as Record<string, unknown>;
  const rawText = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
  if (!rawText) {
    return {
      status: 400,
      body: { error: 'Non-empty text is required for voice synthesis.', code: 'INVALID_TEXT' },
    };
  }

  const text = rawText.slice(0, MAX_TTS_TEXT_CHARS);
  const requestedVoice = typeof body.voice === 'string' ? body.voice.trim() : '';
  const voice = ALLOWED_TTS_VOICES.has(requestedVoice) ? requestedVoice : DEFAULT_TTS_VOICE;
  const cacheKey = `${voice}::${text}`;

  const cached = getCachedTts(cacheKey);
  if (cached) {
    return {
      status: 200,
      headers: { 'X-TTS-Cache': 'HIT' },
      body: {
        audioBase64: cached.audioBase64,
        mimeType: cached.mimeType,
        voice,
        model: cached.model,
        cached: true,
      },
    };
  }

  const nowMs = Date.now();
  if (quotaBlockedUntilMs > nowMs && synthesizer === synthesizeGeminiSpeech) {
    const retryAfterSec = Math.max(1, Math.ceil((quotaBlockedUntilMs - nowMs) / 1000));
    return {
      status: 429,
      headers: { 'Retry-After': String(retryAfterSec) },
      body: {
        error: 'Voice synthesis quota exceeded. Using device voice instead.',
        code: 'TTS_QUOTA_EXCEEDED',
      },
    };
  }

  try {
    const synthesized = await synthesizer(text, voice, signal);
    setCachedTts(cacheKey, synthesized);
    return {
      status: 200,
      headers: { 'X-TTS-Cache': 'MISS' },
      body: {
        audioBase64: synthesized.audioBase64,
        mimeType: synthesized.mimeType,
        voice,
        model: synthesized.model,
        cached: false,
      },
    };
  } catch (err: unknown) {
    if (signal?.aborted) {
      return {
        status: 499,
        body: {
          error: 'Request cancelled by client.',
          code: 'CLIENT_CANCELLED',
        },
      };
    }
    if (isQuotaError(err)) {
      const typed = err as { retryAfterSec?: number };
      const retryAfterSec =
        typeof typed?.retryAfterSec === 'number' && typed.retryAfterSec > 0
          ? typed.retryAfterSec
          : Math.ceil(parseQuotaCooldownMs(err) / 1000);
      if (synthesizer === synthesizeGeminiSpeech) {
        quotaBlockedUntilMs = Math.max(quotaBlockedUntilMs, Date.now() + retryAfterSec * 1000);
      }
      return {
        status: 429,
        headers: { 'Retry-After': String(retryAfterSec) },
        body: {
          error: 'Voice synthesis quota exceeded. Using device voice instead.',
          code: 'TTS_QUOTA_EXCEEDED',
        },
      };
    }
    if (isTimeoutError(err) || isAbortError(err)) {
      return {
        status: 504,
        body: {
          error: 'TTS request timed out.',
          code: 'TTS_TIMEOUT',
        },
      };
    }
    const typed = err as { code?: string; status?: number; message?: string };
    const status = typeof typed?.status === 'number' && typed.status >= 400 ? typed.status : 502;
    const code = typed?.code || 'TTS_FAILED';
    const message =
      err instanceof Error && err.message ? err.message : 'Unable to synthesize speech audio.';
    return {
      status,
      body: {
        error: message,
        code,
      },
    };
  }
}
