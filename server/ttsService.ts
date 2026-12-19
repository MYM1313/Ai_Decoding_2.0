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
const ttsCache = new Map<string, { audioBase64: string; mimeType: string; model: string }>();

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
}

export function isTtsConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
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
  const timeoutMs = 10_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const interaction = await client.interactions.create(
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
        maxRetries: 1,
        timeout: timeoutMs,
        signal: controller.signal,
      }
    );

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
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        status: signal?.aborted ? 499 : 504,
        body: {
          error: signal?.aborted ? 'Request cancelled by client.' : 'TTS request timed out.',
          code: signal?.aborted ? 'CLIENT_CANCELLED' : 'TTS_TIMEOUT',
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
