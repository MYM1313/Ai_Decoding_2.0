import { GoogleGenAI } from '@google/genai';
import type { AnalyzeRequestPayload } from './nvidiaService.ts';

export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

let sharedAi: GoogleGenAI | null = null;
let sharedAiKey: string | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) return null;
  if (sharedAi && sharedAiKey === apiKey) {
    return sharedAi;
  }
  sharedAi = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  sharedAiKey = apiKey;
  return sharedAi;
}

export function isGeminiFallbackConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

export interface GeminiFallbackOptions {
  systemPrompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  clientOverride?: Pick<GoogleGenAI, 'interactions'>;
}

function createFallbackTimeoutError(timeoutMs: number): Error & { code: string; status: number } {
  const err = new Error(`Gemini fallback timed out after ${timeoutMs}ms.`) as Error & {
    code: string;
    status: number;
  };
  err.name = 'TimeoutError';
  err.code = 'TIMEOUT';
  err.status = 504;
  return err;
}

export function isGeminiFallbackTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { name?: string; code?: string; message?: string };
  if (typed.name === 'TimeoutError' || typed.code === 'TIMEOUT') return true;
  if (typeof typed.message === 'string' && /timed?\s*out/i.test(typed.message)) return true;
  return false;
}

export function isGeminiFallbackAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { name?: string; code?: string; message?: string; cause?: unknown };
  if (
    typed.name === 'AbortError' ||
    typed.name === 'RequestAbortedError' ||
    typed.code === 'ABORTED' ||
    typed.code === 'CLIENT_CANCELLED'
  ) {
    return true;
  }
  if (
    typeof typed.message === 'string' &&
    /request aborted by client|operation was aborted/i.test(typed.message)
  ) {
    return true;
  }
  return false;
}

function buildUserPrompt(payload: AnalyzeRequestPayload, hasImage: boolean): string {
  const cleanQuestion = (payload.question?.trim() || payload.recognizedText?.trim() || '');
  const options = payload.options ?? [];

  if (hasImage) {
    const hintText = cleanQuestion
      ? `\nReference text hint (verify every word, sign, symbol, equation, and line break directly from the image pixels without guessing): ${cleanQuestion.slice(0, 900)}`
      : '';
    const optsHint =
      options.length > 0
        ? `\nDetected option order hint (keep exact original label-to-text mapping and visual sequence):\n${options.slice(0, 8).join('\n')}`
        : '';
    return (
      'Read the practice question(s) in this image directly from the pixels verbatim, whether the image is portrait, landscape/horizontal, tilted, zoomed out, slightly blurry, or rotated (90°/180°/270°). Discard test headers, section titles (e.g. SECTION A), marking scheme rules (+4, -1), question IDs, browser chrome, and phone/desktop clutter. Reproduce every word, negative sign, operator (+, -, ×, ÷, =, ≠, <, >, ≤, ≥), fraction, superscript, subscript, bracket, root, equation, punctuation mark, and original line break (\\n) accurately without rewriting or substituting guessed words/symbols. Keep "options" in STRICT ORIGINAL VISUAL ORDER (matching the exact label-to-text association in the question; NEVER shuffle, NEVER reassign an option text to another label, and NEVER shift C into B). Solve and double-check in "explanation" BEFORE setting "correctOption" and "answer". Even if slightly blurry or partially cut at the edge, still solve the readable question accurately and note any uncertainty in "ambiguity". If 1 full and 1 half-cut question appear, solve ONLY the full question. If 2 complete questions appear, solve BOTH in "items". Only set hasQuestion=false if the frame is genuinely blank, pitch black, or contains zero question text.' +
      hintText +
      optsHint
    );
  }

  const optionsBlock =
    options.length > 0
      ? `\nOptions (keep exact order, labels, text, and line breaks verbatim):\n${options.join('\n')}`
      : '';
  const rawBlock =
    payload.recognizedText &&
    payload.recognizedText.trim() !== cleanQuestion &&
    options.length === 0
      ? `\nContext:\n${payload.recognizedText.trim().slice(0, 1200)}`
      : '';
  return `Question (do not rewrite words, signs, symbols, equations, or line breaks; compute and double-check in "explanation" concisely first, then commit to exact matching label in "correctOption" and "answer" and return strict JSON):\n${cleanQuestion}${optionsBlock}${rawBlock}`;
}

/**
 * Automatic server-side failover when NVIDIA's vision/content-safety endpoint is unavailable.
 * Returns the raw JSON text from Gemini so callers can reuse the exact same parser/verifier pipeline.
 */
export async function executeGeminiPracticeFallback(
  payload: AnalyzeRequestPayload,
  options: GeminiFallbackOptions
): Promise<string> {
  const ai = options.clientOverride ?? getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured for fallback analysis.');
  }
  if (options.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const model = process.env.GEMINI_FALLBACK_MODEL?.trim() || DEFAULT_GEMINI_FALLBACK_MODEL;
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);
  const promptText = buildUserPrompt(payload, hasImage);

  const input =
    hasImage && payload.imageBase64 && payload.mimeType
      ? [
          {
            type: 'image' as const,
            mime_type: payload.mimeType,
            data: payload.imageBase64,
          },
          {
            type: 'text' as const,
            text: promptText,
          },
        ]
      : promptText;

  const controller = new AbortController();
  const timeoutMs = Math.max(500, Math.min(25000, Math.floor(options.timeoutMs ?? 15000)));
  let timedOutLocally = false;
  const timer = setTimeout(() => {
    timedOutLocally = true;
    controller.abort(new DOMException(`Gemini fallback timed out after ${timeoutMs}ms.`, 'TimeoutError'));
  }, timeoutMs);
  const onAbort = () => controller.abort(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const interaction = await ai.interactions.create(
      {
        model,
        input,
        system_instruction: options.systemPrompt,
        response_format: { type: 'text', mime_type: 'application/json' },
        store: false,
      },
      {
        maxRetries: 0,
        timeout: timeoutMs,
        signal: controller.signal,
      }
    );
    const text = interaction?.output_text?.trim() ?? '';
    if (!text) {
      throw new Error('Gemini fallback returned empty output.');
    }
    return text;
  } catch (err: unknown) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (timedOutLocally || isGeminiFallbackTimeoutError(err)) {
      throw createFallbackTimeoutError(timeoutMs);
    }
    if (isGeminiFallbackAbortError(err)) {
      // Upstream fetch/SDK aborted without caller cancellation; treat as a recoverable timeout.
      throw createFallbackTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
  }
}
