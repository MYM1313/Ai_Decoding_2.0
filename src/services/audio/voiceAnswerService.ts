import type { PracticeResultRecord } from '../../types/study';
import {
  buildSpokenAnswerPlan,
  type SpokenAnswerPlan,
  type SpokenSegment,
} from '../../utils/speechTextFormatter';
import { recordAudioDiagnostic, type AudioErrorDetails } from './audioDiagnostics';

export const DEFAULT_VOICE_SPEED = 0.85;
export const DEFAULT_VOICE_VOLUME = 1.0;

export const VOICE_SPEED_PRESETS = [
  { id: 'slow', label: 'Slow', rate: 0.75 },
  { id: 'normal', label: 'Normal', rate: 1.0 },
  { id: 'fast', label: 'Fast', rate: 1.25 },
  { id: 'faster', label: 'Faster', rate: 1.5 },
] as const;

export type VoicePlaybackStatus =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'completed'
  | 'blocked'
  | 'unavailable'
  | 'error'
  | 'skipped';

export interface VoicePlaybackState {
  status: VoicePlaybackStatus;
  supported: boolean;
  engine: 'browser' | 'gemini-tts';
  voiceAvailable: boolean;
  voiceName: string | null;
  speed: number;
  volume: number;
  muted: boolean;
  currentSegmentIndex: number;
  totalSegments: number;
  currentPart: SpokenSegment['part'] | null;
  questionNumber: string | null;
  optionLabel: string | null;
  answerStatement: string;
  submissionKey: string | null;
  errorMessage: string | null;
  hasResult: boolean;
  unlocked: boolean;
}

export interface SpeakPracticeOptions {
  trigger?: 'auto' | 'manual';
  submissionKey?: string;
}

export interface SpeakPracticeResultOutcome {
  started: boolean;
  reason?: 'duplicate-submission' | 'ineligible' | 'unsupported' | 'empty';
}

export interface SpeechSynthesisVoiceLike {
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
}

export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: SpeechSynthesisVoiceLike | null;
  onstart: ((ev: unknown) => void) | null;
  onend: ((ev: unknown) => void) | null;
  onerror: ((ev: { error?: string } | unknown) => void) | null;
  onpause?: ((ev: unknown) => void) | null;
  onresume?: ((ev: unknown) => void) | null;
}

export interface SpeechSynthesisLike {
  speaking?: boolean;
  paused?: boolean;
  pending?: boolean;
  speak: (utterance: SpeechSynthesisUtteranceLike) => void;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  getVoices: () => SpeechSynthesisVoiceLike[];
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface TtsAudioAsset {
  audioBase64: string;
  mimeType: string;
  voice?: string;
}

export interface TtsPlaybackHandle {
  finished: Promise<'completed' | 'blocked' | 'cancelled'>;
  pause: () => void;
  resume: () => void;
  stop: () => void;
  setSpeed: (rate: number) => void;
  setVolume: (volume: number, muted: boolean) => void;
}

export interface TtsPlayParams {
  audioBase64: string;
  mimeType: string;
  speed: number;
  volume: number;
  muted: boolean;
  onStart?: () => void;
}

interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface VoiceServiceDeps {
  synth?: SpeechSynthesisLike | null;
  createUtterance?: (text: string) => SpeechSynthesisUtteranceLike;
  fetchTtsAudio?: ((text: string, signal?: AbortSignal) => Promise<TtsAudioAsset | null>) | null;
  createTtsPlayer?: ((params: TtsPlayParams) => TtsPlaybackHandle) | null;
  storage?: StorageLike | null;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  cancelSettleMs?: number;
  startWatchdogMs?: number;
  autoUnlockListeners?: boolean;
}

export function shouldAutoSpeakResult(params: {
  isNewQuestion: boolean;
  incomingFingerprint: string;
  previousActiveFingerprint: string;
}): boolean {
  if (params.isNewQuestion) return true;
  const nextFp = params.incomingFingerprint.trim();
  const prevFp = params.previousActiveFingerprint.trim();
  return Boolean(nextFp && nextFp !== prevFp);
}

const VOICE_PREFS_STORAGE_KEY = 'study_voice_answer_prefs_v1';

const NOVELTY_VOICE_RE =
  /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|junior|kathy|organ|superstar|trinoids|whisper|zarvox|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i;

const PREFERRED_VOICE_PATTERNS: Array<{ re: RegExp; bonus: number }> = [
  { re: /natural/i, bonus: 42 },
  { re: /neural/i, bonus: 36 },
  { re: /\b(samantha|daniel|karen|serena|alex|allison|ava|tom|rishi|veena|moira|tessa)\b/i, bonus: 32 },
  { re: /microsoft\s+(aria|jenny|guy|libby|sonia|ryan|zira|david|mark|heera|ravi)/i, bonus: 30 },
  { re: /google\s+us\s+english/i, bonus: 28 },
  { re: /google\s+uk\s+english/i, bonus: 26 },
  { re: /google\s+english/i, bonus: 24 },
];

export function selectPreferredEnglishVoice<T extends SpeechSynthesisVoiceLike>(
  voices: ReadonlyArray<T>,
  excludedNames?: ReadonlySet<string>
): T | null {
  if (!voices || voices.length === 0) return null;

  const filtered =
    excludedNames && excludedNames.size > 0
      ? voices.filter((v) => !excludedNames.has((v.name ?? '').trim()))
      : voices;
  if (filtered.length === 0) return null;

  const englishVoices = filtered.filter((v) => /^en(?:[-_]|$)/i.test((v.lang ?? '').trim()));
  const pool = englishVoices.length > 0 ? englishVoices : filtered;

  let best: T | null = null;
  let bestScore = -Infinity;

  for (const voice of pool) {
    const name = (voice.name ?? '').trim();
    const lang = (voice.lang ?? '').trim().toLowerCase();
    let score = 0;

    if (lang === 'en-us' || lang === 'en_us') score += 30;
    else if (lang === 'en-gb' || lang === 'en_gb') score += 28;
    else if (lang === 'en-in' || lang === 'en_in') score += 26;
    else if (lang === 'en-ca' || lang === 'en-au' || lang === 'en') score += 24;
    else if (lang.startsWith('en')) score += 18;

    // Strongly prefer local on-device voices for reliable offline/iframe playback.
    if (voice.localService) score += 35;
    if (voice.default) score += 10;
    if (NOVELTY_VOICE_RE.test(name)) score -= 80;

    for (const pat of PREFERRED_VOICE_PATTERNS) {
      if (pat.re.test(name)) {
        score += pat.bonus;
        break;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = voice;
    }
  }

  return best;
}

function pickLocalFallbackVoice<T extends SpeechSynthesisVoiceLike>(
  voices: ReadonlyArray<T>,
  excludedNames: ReadonlySet<string>
): T | null {
  const localPool = voices.filter(
    (v) => v.localService && !excludedNames.has((v.name ?? '').trim())
  );
  return selectPreferredEnglishVoice(localPool);
}

function clampSpeed(rate: number): number {
  if (!Number.isFinite(rate)) return DEFAULT_VOICE_SPEED;
  return Number(Math.max(0.5, Math.min(2.0, rate)).toFixed(2));
}

function clampVolume(vol: number): number {
  if (!Number.isFinite(vol)) return DEFAULT_VOICE_VOLUME;
  return Number(Math.max(0, Math.min(1, vol)).toFixed(2));
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // Storage unavailable
  }
  return null;
}

function loadPrefs(storage: StorageLike | null): {
  speed: number;
  volume: number;
  muted: boolean;
} {
  if (!storage) {
    return {
      speed: DEFAULT_VOICE_SPEED,
      volume: DEFAULT_VOICE_VOLUME,
      muted: false,
    };
  }
  try {
    const raw = storage.getItem(VOICE_PREFS_STORAGE_KEY);
    if (!raw) {
      return {
        speed: DEFAULT_VOICE_SPEED,
        volume: DEFAULT_VOICE_VOLUME,
        muted: false,
      };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      speed:
        typeof parsed.speed === 'number' ? clampSpeed(parsed.speed) : DEFAULT_VOICE_SPEED,
      volume:
        typeof parsed.volume === 'number' ? clampVolume(parsed.volume) : DEFAULT_VOICE_VOLUME,
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : false,
    };
  } catch {
    return {
      speed: DEFAULT_VOICE_SPEED,
      volume: DEFAULT_VOICE_VOLUME,
      muted: false,
    };
  }
}

function savePrefs(
  storage: StorageLike | null,
  prefs: { speed: number; volume: number; muted: boolean }
): void {
  if (!storage) return;
  try {
    storage.setItem(VOICE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function getAudioContextConstructor(): (typeof AudioContext) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function hasBrowserTtsPlaybackCapability(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(getAudioContextConstructor() || typeof window.Audio === 'function');
}

class TtsFetchError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(message: string, meta?: { status?: number; code?: string; retryAfterMs?: number }) {
    super(message);
    this.name = 'TtsFetchError';
    this.status = meta?.status;
    this.code = meta?.code;
    this.retryAfterMs = meta?.retryAfterMs;
  }
}

function parseRetryAfterHeaderMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(60 * 60 * 1000, Math.round(sec * 1000));
  }
  return undefined;
}

const CLIENT_TTS_TIMEOUT_MS = 9500;

async function fetchServerTtsAudio(
  text: string,
  signal?: AbortSignal
): Promise<TtsAudioAsset | null> {
  const cleanText = text.trim();
  if (!cleanText || typeof fetch !== 'function') return null;

  const controller = new AbortController();
  let timedOutLocally = false;
  const timer = setTimeout(() => {
    timedOutLocally = true;
    controller.abort();
  }, CLIENT_TTS_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const response = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: cleanText, voice: 'Kore' }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let errCode: string | undefined;
      let errMsg = `TTS endpoint failed with HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as { code?: unknown; error?: unknown };
        if (typeof errBody?.code === 'string') errCode = errBody.code;
        if (typeof errBody?.error === 'string' && errBody.error.trim()) errMsg = errBody.error.trim();
      } catch {
        // Keep generic HTTP error message
      }
      throw new TtsFetchError(errMsg, {
        status: response.status,
        code: errCode,
        retryAfterMs: parseRetryAfterHeaderMs(response.headers?.get?.('Retry-After') ?? null),
      });
    }
    const data = (await response.json()) as Partial<TtsAudioAsset>;
    if (!data?.audioBase64 || typeof data.audioBase64 !== 'string') {
      throw new TtsFetchError('TTS endpoint returned invalid audio payload', {
        status: response.status,
        code: 'TTS_INVALID_PAYLOAD',
      });
    }
    return {
      audioBase64: data.audioBase64,
      mimeType: typeof data.mimeType === 'string' && data.mimeType ? data.mimeType : 'audio/wav',
      voice: typeof data.voice === 'string' ? data.voice : 'Kore',
    };
  } catch (err: unknown) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (timedOutLocally) {
      throw new TtsFetchError('TTS request timed out.', {
        status: 504,
        code: 'TTS_TIMEOUT',
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
}

function createWebAudioOrElementPlayer(
  getOrCreateContext: () => AudioContext | null,
  params: TtsPlayParams
): TtsPlaybackHandle {
  let currentSpeed = params.speed;
  let currentVolume = params.volume;
  let currentMuted = params.muted;
  let settled = false;
  let paused = false;
  let cancelled = false;

  let activeSource: AudioBufferSourceNode | null = null;
  let activeGain: GainNode | null = null;
  let decodedBuffer: AudioBuffer | null = null;
  let playbackStartedAt = 0;
  let pausedOffsetSec = 0;
  let htmlAudio: HTMLAudioElement | null = null;

  let resolveFinished!: (result: 'completed' | 'blocked' | 'cancelled') => void;
  const finished = new Promise<'completed' | 'blocked' | 'cancelled'>((resolve) => {
    resolveFinished = resolve;
  });

  const settle = (result: 'completed' | 'blocked' | 'cancelled') => {
    if (settled) return;
    settled = true;
    resolveFinished(result);
  };

  const cleanupNodes = () => {
    if (activeSource) {
      activeSource.onended = null;
      try {
        activeSource.stop();
      } catch {
        // Ignore stop errors on already-stopped nodes
      }
      try {
        activeSource.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      activeSource = null;
    }
    if (activeGain) {
      try {
        activeGain.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      activeGain = null;
    }
    if (htmlAudio) {
      htmlAudio.onended = null;
      htmlAudio.onerror = null;
      try {
        htmlAudio.pause();
        htmlAudio.src = '';
      } catch {
        // Ignore element teardown errors
      }
      htmlAudio = null;
    }
  };

  const startWebAudioFromOffset = (ctx: AudioContext, buffer: AudioBuffer, offsetSec: number) => {
    if (cancelled || settled || paused) return;
    cleanupNodes();
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    source.buffer = buffer;
    source.playbackRate.value = currentSpeed;
    gain.gain.value = currentMuted ? 0 : currentVolume;
    source.connect(gain);
    gain.connect(ctx.destination);

    playbackStartedAt = ctx.currentTime;
    pausedOffsetSec = Math.max(0, Math.min(offsetSec, Math.max(0, buffer.duration - 0.01)));
    activeSource = source;
    activeGain = gain;

    source.onended = () => {
      if (activeSource !== source || paused || cancelled || settled) return;
      cleanupNodes();
      settle('completed');
    };

    params.onStart?.();
    source.start(0, pausedOffsetSec);
  };

  const tryPlayViaHtmlAudio = async (): Promise<'completed' | 'blocked' | 'cancelled'> => {
    if (cancelled || typeof window === 'undefined' || typeof window.Audio !== 'function') {
      return cancelled ? 'cancelled' : 'blocked';
    }
    const audio = new window.Audio(`data:${params.mimeType};base64,${params.audioBase64}`);
    audio.playbackRate = currentSpeed;
    audio.volume = currentMuted ? 0 : currentVolume;
    htmlAudio = audio;

    audio.onended = () => {
      if (htmlAudio !== audio || cancelled || settled) return;
      cleanupNodes();
      settle('completed');
    };
    audio.onerror = () => {
      if (htmlAudio !== audio || cancelled || settled) return;
      cleanupNodes();
      settle('blocked');
    };

    try {
      await audio.play();
      if (cancelled) {
        cleanupNodes();
        return 'cancelled';
      }
      params.onStart?.();
      return await finished;
    } catch {
      cleanupNodes();
      return cancelled ? 'cancelled' : 'blocked';
    }
  };

  void (async () => {
    const ctx = getOrCreateContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          // Will inspect ctx.state below
        }
      }
      if (cancelled) {
        settle('cancelled');
        return;
      }
      if (ctx.state === 'running') {
        try {
          const rawBuffer = decodeBase64ToArrayBuffer(params.audioBase64);
          decodedBuffer = await ctx.decodeAudioData(rawBuffer.slice(0));
          if (cancelled) {
            settle('cancelled');
            return;
          }
          if (!paused) {
            startWebAudioFromOffset(ctx, decodedBuffer, 0);
          }
          return;
        } catch {
          // Fall through to HTMLAudioElement if decode fails
        }
      }
    }

    const fallbackOutcome = await tryPlayViaHtmlAudio();
    settle(fallbackOutcome);
  })();

  return {
    finished,
    pause() {
      if (paused || cancelled || settled) return;
      paused = true;
      const ctx = getOrCreateContext();
      if (activeSource && ctx && decodedBuffer) {
        const elapsedSec = Math.max(0, ctx.currentTime - playbackStartedAt) * currentSpeed;
        pausedOffsetSec = Math.min(decodedBuffer.duration, pausedOffsetSec + elapsedSec);
        cleanupNodes();
      } else if (htmlAudio) {
        try {
          htmlAudio.pause();
        } catch {
          // Ignore pause errors
        }
      }
    },
    resume() {
      if (!paused || cancelled || settled) return;
      paused = false;
      const ctx = getOrCreateContext();
      if (ctx && decodedBuffer) {
        if (ctx.state === 'suspended') {
          void ctx.resume().then(() => {
            if (!paused && !cancelled && !settled && decodedBuffer) {
              startWebAudioFromOffset(ctx, decodedBuffer, pausedOffsetSec);
            }
          });
        } else {
          startWebAudioFromOffset(ctx, decodedBuffer, pausedOffsetSec);
        }
      } else if (htmlAudio) {
        void htmlAudio.play().catch(() => {
          settle('blocked');
        });
      }
    },
    stop() {
      if (cancelled || settled) return;
      cancelled = true;
      paused = false;
      cleanupNodes();
      settle('cancelled');
    },
    setSpeed(rate: number) {
      currentSpeed = clampSpeed(rate);
      const ctx = getOrCreateContext();
      if (activeSource && ctx && decodedBuffer && !paused) {
        const elapsedSec = Math.max(0, ctx.currentTime - playbackStartedAt) * activeSource.playbackRate.value;
        pausedOffsetSec = Math.min(decodedBuffer.duration, pausedOffsetSec + elapsedSec);
        playbackStartedAt = ctx.currentTime;
        activeSource.playbackRate.value = currentSpeed;
      }
      if (htmlAudio) {
        htmlAudio.playbackRate = currentSpeed;
      }
    },
    setVolume(vol: number, muted: boolean) {
      currentVolume = clampVolume(vol);
      currentMuted = muted;
      if (activeGain) {
        activeGain.gain.value = currentMuted ? 0 : currentVolume;
      }
      if (htmlAudio) {
        htmlAudio.volume = currentMuted ? 0 : currentVolume;
      }
    },
  };
}

type VoiceFallbackStage = 'preferred' | 'local' | 'default';

export function createVoiceAnswerController(deps: VoiceServiceDeps = {}) {
  const synth: SpeechSynthesisLike | null =
    deps.synth !== undefined
      ? deps.synth
      : typeof window !== 'undefined' && 'speechSynthesis' in window
        ? (window.speechSynthesis as unknown as SpeechSynthesisLike)
        : null;

  const createUtterance: ((text: string) => SpeechSynthesisUtteranceLike) | null =
    deps.createUtterance ??
    (typeof window !== 'undefined' && typeof window.SpeechSynthesisUtterance === 'function'
      ? (text: string) =>
          new window.SpeechSynthesisUtterance(text) as unknown as SpeechSynthesisUtteranceLike
      : null);

  const storage = deps.storage !== undefined ? deps.storage : getDefaultStorage();
  const initialPrefs = loadPrefs(storage);

  const setTimer = deps.setTimeoutFn ?? setTimeout;
  const clearTimer = deps.clearTimeoutFn ?? clearTimeout;
  const cancelSettleMs = deps.cancelSettleMs ?? (deps.synth !== undefined ? 0 : 60);
  const startWatchdogMs = deps.startWatchdogMs ?? (deps.synth !== undefined ? 0 : 950);

  const fetchTtsAudio: ((text: string, signal?: AbortSignal) => Promise<TtsAudioAsset | null>) | null =
    deps.fetchTtsAudio !== undefined
      ? deps.fetchTtsAudio
      : deps.synth === undefined && typeof fetch === 'function'
        ? fetchServerTtsAudio
        : null;

  let sharedAudioContext: AudioContext | null = null;
  let webAudioSilentPrimed = false;

  const getOrCreateSharedAudioContext = (): AudioContext | null => {
    if (sharedAudioContext) return sharedAudioContext;
    const Ctor = getAudioContextConstructor();
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      ctx.addEventListener?.('statechange', () => {
        if (ctx.state === 'running') {
          audioUnlocked = true;
          if (!state.unlocked) {
            emit({ unlocked: true });
          }
        }
      });
      sharedAudioContext = ctx;
      return sharedAudioContext;
    } catch {
      return null;
    }
  };

  const tryUnlockWebAudio = (): 'running' | 'suspended' | 'interrupted' | 'closed' | 'unknown' => {
    const ctx = getOrCreateSharedAudioContext();
    if (!ctx) return 'unknown';
    const primeSilentBuffer = () => {
      if (webAudioSilentPrimed) return;
      webAudioSilentPrimed = true;
      try {
        const silentBuffer = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silentBuffer;
        src.connect(ctx.destination);
        src.start(0);
      } catch {
        webAudioSilentPrimed = false;
      }
    };
    if (ctx.state === 'suspended') {
      // iOS WebKit and strict mobile Chromium require starting a silent buffer
      // synchronously within the gesture call stack before resume() resolves.
      primeSilentBuffer();
      void ctx.resume().then(() => {
        if (ctx.state === 'running') {
          audioUnlocked = true;
          if (!state.unlocked) {
            emit({ unlocked: true });
          }
          primeSilentBuffer();
        }
      }).catch(() => undefined);
    }
    if (ctx.state === 'running') {
      audioUnlocked = true;
      primeSilentBuffer();
    }
    return ctx.state as 'running' | 'suspended' | 'interrupted' | 'closed';
  };

  const probeAudioContextState = async (): Promise<
    'running' | 'suspended' | 'interrupted' | 'closed' | 'unknown'
  > => {
    const ctx = getOrCreateSharedAudioContext();
    if (!ctx) return 'unknown';
    if (ctx.state === 'running') {
      audioUnlocked = true;
      if (!state.unlocked) {
        emit({ unlocked: true });
      }
      return 'running';
    }
    if (ctx.state === 'suspended') {
      try {
        void ctx.resume().catch(() => undefined);
      } catch {
        // Ignore resume errors in strict autoplay browsers
      }
    }
    // Chromium starts AudioContext briefly in 'suspended' for ~5-20ms while the audio
    // thread spins up even when autoplay IS allowed. Wait briefly for statechange.
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        ctx.removeEventListener?.('statechange', onState);
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        resolve();
      };
      const onState = () => {
        if (ctx.state === 'running') {
          finish();
        }
      };
      timer = setTimer(finish, 75);
      ctx.addEventListener?.('statechange', onState);
      if (ctx.state === 'running') {
        finish();
      }
    });
    const settledState = ctx.state as
      | 'running'
      | 'suspended'
      | 'interrupted'
      | 'closed';
    if (settledState === 'running') {
      audioUnlocked = true;
      if (!state.unlocked) {
        emit({ unlocked: true });
      }
    }
    return settledState;
  };

  const createTtsPlayer: ((params: TtsPlayParams) => TtsPlaybackHandle) | null =
    deps.createTtsPlayer !== undefined
      ? deps.createTtsPlayer
      : deps.synth === undefined && hasBrowserTtsPlaybackCapability()
        ? (params) => createWebAudioOrElementPlayer(getOrCreateSharedAudioContext, params)
        : null;

  const ttsFallbackEnabled = Boolean(fetchTtsAudio && createTtsPlayer);

  const failedVoiceNames = new Set<string>();
  const clientTtsAssetCache = new Map<string, TtsAudioAsset>();
  let currentVoice: SpeechSynthesisVoiceLike | null = null;

  const safeGetVoices = (): SpeechSynthesisVoiceLike[] => {
    if (!synth) return [];
    try {
      const list = synth.getVoices();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };

  const refreshVoiceList = (): SpeechSynthesisVoiceLike | null => {
    if (!synth) return null;
    const voices = safeGetVoices();
    currentVoice = selectPreferredEnglishVoice(voices, failedVoiceNames);
    return currentVoice;
  };

  const initialVoice = refreshVoiceList();
  const attachUnlock =
    deps.autoUnlockListeners ?? (deps.synth === undefined && typeof window !== 'undefined');

  const synthSupported = Boolean(synth && createUtterance);
  const supported = synthSupported || ttsFallbackEnabled;

  let activePlan: SpokenAnswerPlan | null = null;
  let activeResult: PracticeResultRecord | null = null;
  let sessionToken = 0;
  let pauseTimerId: ReturnType<typeof setTimeout> | null = null;
  let startWatchdogTimerId: ReturnType<typeof setTimeout> | null = null;
  let activeUtterance: SpeechSynthesisUtteranceLike | null = null;
  let activeTtsHandle: TtsPlaybackHandle | null = null;
  let activeTtsAbort: AbortController | null = null;
  let activeTtsSegmentAssets: TtsAudioAsset[] | null = null;
  let pausedBetweenSegments = false;
  let lastAutoSpokenKey: string | null = null;
  let lastAutoSpokenFingerprint: string | null = null;
  let tokensOverAnnounced = false;
  let audioUnlocked = false;
  let synthPrimedInGesture = false;
  let synthPrimerActive = false;
  let synthPrimerCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  let synthBlockedInSession = false;
  let ttsCooldownUntilMs = 0;

  const clearSynthPrimerTimer = () => {
    if (synthPrimerCleanupTimer !== null) {
      clearTimer(synthPrimerCleanupTimer);
      synthPrimerCleanupTimer = null;
    }
  };

  const isTtsFallbackAvailable = (): boolean =>
    ttsFallbackEnabled && Date.now() >= ttsCooldownUntilMs;

  const recordTtsFailureCooldown = (err: unknown) => {
    const typed = err as { status?: number; code?: string; retryAfterMs?: number; message?: string };
    const msg = typeof typed?.message === 'string' ? typed.message : '';
    const isQuota =
      typed?.status === 429 ||
      typed?.code === 'TTS_QUOTA_EXCEEDED' ||
      /\b429\b|quota|rate\s*limit/i.test(msg);
    if (isQuota) {
      const waitMs =
        typeof typed?.retryAfterMs === 'number' && typed.retryAfterMs > 0
          ? typed.retryAfterMs
          : 10 * 60 * 1000;
      ttsCooldownUntilMs = Math.max(ttsCooldownUntilMs, Date.now() + waitMs);
      return;
    }
    if (typed?.status === 503 || typed?.code === 'TTS_NOT_CONFIGURED') {
      ttsCooldownUntilMs = Math.max(ttsCooldownUntilMs, Date.now() + 5 * 60 * 1000);
      return;
    }
    ttsCooldownUntilMs = Math.max(ttsCooldownUntilMs, Date.now() + 60 * 1000);
  };
  let pendingBlockedPlayback: {
    plan: SpokenAnswerPlan;
    submissionKey: string | null;
    preferTts?: boolean;
  } | null = null;
  let pendingVoicesRetry: {
    plan: SpokenAnswerPlan;
    submissionKey: string | null;
  } | null = null;

  let state: VoicePlaybackState = {
    status: supported ? 'idle' : 'unavailable',
    supported,
    engine: synthSupported ? 'browser' : 'gemini-tts',
    voiceAvailable: Boolean(initialVoice) || ttsFallbackEnabled,
    voiceName: initialVoice?.name ?? (ttsFallbackEnabled && !synthSupported ? 'Kore (AI Voice)' : null),
    speed: initialPrefs.speed,
    volume: initialPrefs.volume,
    muted: initialPrefs.muted,
    currentSegmentIndex: 0,
    totalSegments: 0,
    currentPart: null,
    questionNumber: null,
    optionLabel: null,
    answerStatement: '',
    submissionKey: null,
    errorMessage: supported
      ? null
      : 'Speech playback is unavailable in this browser. Written answers remain visible below.',
    hasResult: false,
    unlocked: false,
  };

  const listeners = new Set<(next: VoicePlaybackState) => void>();

  const logAudioError = (
    errorName: string,
    errorMessage: string,
    extra: {
      isTextEmpty?: boolean;
      voiceAvailable?: boolean;
      playbackState?: string;
      stage?: string;
    } = {}
  ) => {
    const payload: AudioErrorDetails & Record<string, unknown> = {
      errorName,
      errorMessage,
      playbackState: extra.playbackState ?? state.status,
      voiceAvailable: extra.voiceAvailable ?? state.voiceAvailable,
      isTextEmpty: extra.isTextEmpty ?? !activePlan?.segments.length,
      browserSupported: supported,
      ...(extra.stage ? { stage: extra.stage } : {}),
    };
    recordAudioDiagnostic('audio-playback-error', payload, 'voice-service');
  };

  const emit = (patch: Partial<VoicePlaybackState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) {
      listener(state);
    }
  };

  const clearScheduledPause = () => {
    if (pauseTimerId !== null) {
      clearTimer(pauseTimerId);
      pauseTimerId = null;
    }
  };

  const clearStartWatchdog = () => {
    if (startWatchdogTimerId !== null) {
      clearTimer(startWatchdogTimerId);
      startWatchdogTimerId = null;
    }
  };

  const detachActiveUtterance = () => {
    clearStartWatchdog();
    if (activeUtterance) {
      activeUtterance.onstart = null;
      activeUtterance.onend = null;
      activeUtterance.onerror = null;
      activeUtterance.onpause = null;
      activeUtterance.onresume = null;
      activeUtterance = null;
    }
  };

  const cancelActiveTts = () => {
    if (activeTtsAbort) {
      activeTtsAbort.abort();
      activeTtsAbort = null;
    }
    if (activeTtsHandle) {
      activeTtsHandle.stop();
      activeTtsHandle = null;
    }
    activeTtsSegmentAssets = null;
  };

  const cancelHardwareSpeech = (reason = 'reset'): boolean => {
    sessionToken += 1;
    clearScheduledPause();
    pausedBetweenSegments = false;
    const hadActiveUtterance = activeUtterance !== null;
    const hadActiveTts = activeTtsHandle !== null || activeTtsAbort !== null;
    detachActiveUtterance();
    cancelActiveTts();
    if (!synth) return hadActiveTts;
    const needsCancel =
      hadActiveUtterance ||
      hadActiveTts ||
      Boolean(synth.speaking) ||
      Boolean(synth.pending) ||
      Boolean(synth.paused);
    if (!needsCancel) {
      return false;
    }
    recordAudioDiagnostic(
      'audio-playback-cancelled',
      {
        reason,
        mode: hadActiveTts ? 'gemini-tts' : 'synth',
        hadActiveUtterance,
        speaking: Boolean(synth.speaking),
        pending: Boolean(synth.pending),
        paused: Boolean(synth.paused),
      },
      'voice-service'
    );
    if (hadActiveUtterance || synth.speaking || synth.pending || synth.paused) {
      try {
        synth.cancel();
      } catch {
        // Ignore cancel errors
      }
    }
    return true;
  };

  const ensureSynthResumed = () => {
    if (!synth || !synth.paused) return;
    try {
      synth.resume();
    } catch {
      // Ignore resume quirk
    }
  };

  const getCachedOrFetchTtsSegment = async (
    text: string,
    signal: AbortSignal
  ): Promise<TtsAudioAsset | null> => {
    if (!fetchTtsAudio) return null;
    const clean = text.trim();
    const cached = clientTtsAssetCache.get(clean);
    if (cached) return cached;
    const fetched = await fetchTtsAudio(clean, signal);
    if (fetched) {
      if (clientTtsAssetCache.size >= 40) {
        const oldestKey = clientTtsAssetCache.keys().next().value;
        if (oldestKey !== undefined) {
          clientTtsAssetCache.delete(oldestKey);
        }
      }
      clientTtsAssetCache.set(clean, fetched);
    }
    return fetched;
  };

  const playTtsSegmentAt = async (
    index: number,
    token: number,
    assets: TtsAudioAsset[]
  ): Promise<void> => {
    if (token !== sessionToken || !activePlan || !createTtsPlayer) return;
    const segments = activePlan.segments;
    if (index >= segments.length || index >= assets.length) {
      activeTtsHandle = null;
      activeTtsSegmentAssets = null;
      recordAudioDiagnostic(
        'audio-playback-end',
        { mode: 'gemini-tts', totalSegments: segments.length },
        'voice-service'
      );
      emit({
        status: 'completed',
        currentSegmentIndex: segments.length,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }

    const segment = segments[index];
    const asset = assets[index];
    const voiceLabel = asset.voice ? `${asset.voice} (AI Voice)` : 'Kore (AI Voice)';

    emit({
      status: 'playing',
      engine: 'gemini-tts',
      voiceAvailable: true,
      voiceName: voiceLabel,
      currentSegmentIndex: index,
      totalSegments: segments.length,
      currentPart: segment.part,
      errorMessage: null,
    });

    let handleStoppedOrReplaced = false;
    let handleRef: TtsPlaybackHandle | null = null;
    const handle = createTtsPlayer({
      audioBase64: asset.audioBase64,
      mimeType: asset.mimeType,
      speed: state.speed,
      volume: state.volume,
      muted: state.muted,
      onStart: () => {
        if (
          token !== sessionToken ||
          handleStoppedOrReplaced ||
          (handleRef !== null && activeTtsHandle !== handleRef)
        ) {
          return;
        }
        audioUnlocked = true;
        if (!state.unlocked) {
          emit({ unlocked: true });
        }
        pendingBlockedPlayback = null;
        pendingVoicesRetry = null;
        recordAudioDiagnostic(
          index === 0 ? 'audio-playback-start' : 'audio-playback-progress',
          {
            mode: 'gemini-tts',
            segmentIndex: index,
            totalSegments: segments.length,
            part: segment.part,
            voiceName: voiceLabel,
            rate: state.speed,
          },
          'voice-service'
        );
      },
    });
    handleRef = handle;
    activeTtsHandle = handle;

    const outcome = await handle.finished;
    handleStoppedOrReplaced = true;
    if (token !== sessionToken) return;
    if (activeTtsHandle === handle) {
      activeTtsHandle = null;
    }

    if (outcome === 'cancelled') {
      return;
    }

    if (outcome === 'blocked') {
      if (activePlan) {
        pendingBlockedPlayback = {
          plan: activePlan,
          submissionKey: state.submissionKey,
          preferTts: true,
        };
      }
      emit({
        status: 'blocked',
        engine: 'gemini-tts',
        errorMessage: 'Tap anywhere on the page or press Play Audio to enable voice answers.',
      });
      return;
    }

    const nextIndex = index + 1;
    if (nextIndex >= segments.length || nextIndex >= assets.length) {
      activeTtsSegmentAssets = null;
      recordAudioDiagnostic(
        'audio-playback-end',
        { mode: 'gemini-tts', totalSegments: segments.length },
        'voice-service'
      );
      emit({
        status: 'completed',
        currentSegmentIndex: segments.length,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }

    if (segment.pauseAfterMs > 0) {
      const scaledPause = Math.max(
        80,
        Math.round(segment.pauseAfterMs / Math.max(0.75, state.speed))
      );
      emit({
        currentSegmentIndex: nextIndex,
        currentPart: segments[nextIndex].part,
      });
      pauseTimerId = setTimer(() => {
        pauseTimerId = null;
        if (token !== sessionToken) return;
        if (state.status === 'paused') {
          pausedBetweenSegments = true;
          return;
        }
        void playTtsSegmentAt(nextIndex, token, assets);
      }, scaledPause);
    } else {
      void playTtsSegmentAt(nextIndex, token, assets);
    }
  };

  const startTtsFallbackPlayback = async (
    startIndex: number,
    token: number,
    reason: string
  ): Promise<boolean> => {
    if (!isTtsFallbackAvailable() || !fetchTtsAudio || !createTtsPlayer || !activePlan) {
      return false;
    }
    if (token !== sessionToken) return false;

    detachActiveUtterance();
    clearScheduledPause();
    cancelActiveTts();
    tryUnlockWebAudio();

    const segments = activePlan.segments;
    if (startIndex >= segments.length) return false;

    recordAudioDiagnostic(
      'audio-playback-progress',
      {
        mode: 'gemini-tts',
        recovery: reason,
        segmentIndex: startIndex,
        totalSegments: segments.length,
      },
      'voice-service'
    );

    const abortCtrl = new AbortController();
    activeTtsAbort = abortCtrl;

    emit({
      status: 'loading',
      engine: 'gemini-tts',
      voiceAvailable: true,
      voiceName: 'Kore (AI Voice)',
      currentSegmentIndex: startIndex,
      totalSegments: segments.length,
      currentPart: segments[startIndex]?.part ?? null,
      questionNumber: activePlan.questionNumber,
      optionLabel: activePlan.optionLabel,
      answerStatement: activePlan.answerStatement,
      errorMessage: null,
      hasResult: true,
    });

    try {
      const firstAsset = await getCachedOrFetchTtsSegment(
        segments[startIndex].text,
        abortCtrl.signal
      );
      if (token !== sessionToken || abortCtrl.signal.aborted) {
        return false;
      }
      if (!firstAsset) {
        throw new Error('Missing audio output for first answer segment');
      }
      const tailAssets =
        startIndex + 1 < segments.length
          ? await Promise.all(
              segments
                .slice(startIndex + 1)
                .map((seg) => getCachedOrFetchTtsSegment(seg.text, abortCtrl.signal))
            )
          : [];
      if (token !== sessionToken || abortCtrl.signal.aborted) {
        return false;
      }
      activeTtsAbort = null;
      const validTail = tailAssets.filter((a): a is TtsAudioAsset => Boolean(a));
      if (validTail.length !== tailAssets.length) {
        throw new Error('Missing audio output for one or more answer segments');
      }
      const allAssets = new Array<TtsAudioAsset>(startIndex);
      allAssets[startIndex] = firstAsset;
      for (let i = 0; i < validTail.length; i += 1) {
        allAssets[startIndex + 1 + i] = validTail[i];
      }
      activeTtsSegmentAssets = allAssets;
      void playTtsSegmentAt(startIndex, token, allAssets);
      return true;
    } catch (err: unknown) {
      if (token !== sessionToken || abortCtrl.signal.aborted) {
        return false;
      }
      activeTtsAbort = null;
      recordTtsFailureCooldown(err);
      logAudioError(
        'GeminiTtsError',
        err instanceof Error ? err.message : 'TTS audio fetch failed',
        { stage: 'gemini-tts' }
      );
      if (synthSupported && safeGetVoices().length > 0 && !synthBlockedInSession && reason !== 'synth-not-allowed') {
        emit({
          status: 'playing',
          engine: 'browser',
          voiceName: currentVoice?.name ?? null,
          errorMessage: null,
        });
        speakSegmentAt(startIndex, token, 'default');
        return true;
      }
      if (synthSupported && synthBlockedInSession && activePlan) {
        pendingBlockedPlayback = { plan: activePlan, submissionKey: state.submissionKey };
        emit({
          status: 'blocked',
          engine: 'browser',
          errorMessage: 'Tap Play Audio to hear the answer with your device voice.',
        });
        return false;
      }
      emit({
        status: 'error',
        engine: 'gemini-tts',
        errorMessage: 'Voice audio could not load right now. Tap Replay to listen.',
      });
      return false;
    }
  };

  const scheduleNextSpeak = (
    index: number,
    token: number,
    delayMs: number,
    stage: VoiceFallbackStage
  ) => {
    if (delayMs <= 0) {
      speakSegmentAt(index, token, stage);
      return;
    }
    pauseTimerId = setTimer(() => {
      pauseTimerId = null;
      if (token !== sessionToken) return;
      if (state.status === 'paused') {
        pausedBetweenSegments = true;
        return;
      }
      speakSegmentAt(index, token, stage);
    }, delayMs);
  };

  const resolveVoiceForStage = (
    stage: VoiceFallbackStage
  ): { voice: SpeechSynthesisVoiceLike | null; lang: string | null } => {
    if (stage === 'default') {
      return { voice: null, lang: null };
    }
    const voices = safeGetVoices();
    if (stage === 'local') {
      const local = pickLocalFallbackVoice(voices, failedVoiceNames);
      if (local) {
        return { voice: local, lang: local.lang || 'en-US' };
      }
      return { voice: null, lang: null };
    }
    const preferred =
      (currentVoice && !failedVoiceNames.has((currentVoice.name ?? '').trim())
        ? currentVoice
        : null) ?? refreshVoiceList();
    if (preferred) {
      return { voice: preferred, lang: preferred.lang || 'en-US' };
    }
    return { voice: null, lang: 'en-US' };
  };

  const speakSegmentAt = (
    index: number,
    token: number,
    stage: VoiceFallbackStage = 'preferred'
  ) => {
    if (token !== sessionToken || !activePlan) return;

    if (!synth || !createUtterance) {
      void startTtsFallbackPlayback(index, token, 'no-browser-synth');
      return;
    }

    const segments = activePlan.segments;
    if (index >= segments.length) {
      detachActiveUtterance();
      emit({
        status: 'completed',
        currentSegmentIndex: segments.length,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }

    // If browser reports zero SpeechSynthesis voices and remote Gemini TTS is available,
    // use Gemini TTS immediately instead of waiting on a broken local speech daemon.
    if (isTtsFallbackAvailable() && safeGetVoices().length === 0) {
      void startTtsFallbackPlayback(index, token, 'zero-browser-voices');
      return;
    }

    const segment = segments[index];
    const utterance = createUtterance(segment.text);
    const { voice: chosenVoice, lang: chosenLang } = resolveVoiceForStage(stage);
    if (chosenVoice) {
      utterance.voice = chosenVoice;
    }
    if (chosenLang) {
      utterance.lang = chosenLang;
    }

    utterance.rate = state.speed;
    utterance.pitch = 1.0;
    utterance.volume = state.muted ? 0 : state.volume;

    let handledTerminalEvent = false;
    let didReceiveStartEvent = false;
    let pendingWatchdogChecks = 0;

    utterance.onstart = () => {
      if (token !== sessionToken || activeUtterance !== utterance) return;
      didReceiveStartEvent = true;
      clearStartWatchdog();
      audioUnlocked = true;
      if (!state.unlocked) {
        emit({ unlocked: true });
      }
      pendingBlockedPlayback = null;
      pendingVoicesRetry = null;
      recordAudioDiagnostic(
        index === 0 ? 'audio-playback-start' : 'audio-playback-progress',
        {
          mode: 'synth',
          segmentIndex: index,
          totalSegments: segments.length,
          part: segment.part,
          voiceName: chosenVoice?.name ?? state.voiceName,
          stage,
          rate: utterance.rate,
        },
        'voice-service'
      );
      emit({
        status: 'playing',
        engine: 'browser',
        currentSegmentIndex: index,
        totalSegments: segments.length,
        currentPart: segment.part,
        voiceAvailable: Boolean(chosenVoice ?? state.voiceAvailable),
        voiceName: chosenVoice?.name ?? state.voiceName,
        errorMessage: null,
      });
    };

    utterance.onend = () => {
      if (handledTerminalEvent || token !== sessionToken) return;
      handledTerminalEvent = true;
      audioUnlocked = true;
      pendingBlockedPlayback = null;
      pendingVoicesRetry = null;
      detachActiveUtterance();

      const nextIndex = index + 1;
      if (nextIndex >= segments.length) {
        recordAudioDiagnostic(
          'audio-playback-end',
          { mode: 'synth', totalSegments: segments.length },
          'voice-service'
        );
        emit({
          status: 'completed',
          currentSegmentIndex: segments.length,
          currentPart: null,
          errorMessage: null,
        });
        return;
      }

      recordAudioDiagnostic(
        'audio-playback-progress',
        {
          mode: 'synth',
          completedSegment: index,
          nextSegment: nextIndex,
          totalSegments: segments.length,
          stage,
        },
        'voice-service'
      );

      if (segment.pauseAfterMs > 0) {
        const scaledPause = Math.max(
          80,
          Math.round(segment.pauseAfterMs / Math.max(0.75, state.speed))
        );
        emit({
          currentSegmentIndex: nextIndex,
          currentPart: segments[nextIndex].part,
        });
        scheduleNextSpeak(nextIndex, token, scaledPause, stage);
      } else {
        speakSegmentAt(nextIndex, token, stage);
      }
    };

    utterance.onerror = (ev: unknown) => {
      if (handledTerminalEvent || token !== sessionToken) return;
      handledTerminalEvent = true;
      detachActiveUtterance();
      clearScheduledPause();

      const errCode =
        ev && typeof ev === 'object' && 'error' in ev && typeof (ev as { error?: unknown }).error === 'string'
          ? (ev as { error: string }).error
          : 'unknown';

      if (errCode === 'canceled' || errCode === 'interrupted') {
        recordAudioDiagnostic(
          'audio-playback-cancelled',
          { mode: 'synth', reason: errCode, segmentIndex: index },
          'voice-service'
        );
        return;
      }

      logAudioError('SpeechSynthesisError', `SpeechSynthesis failed with error: ${errCode}`, {
        voiceAvailable: Boolean(chosenVoice ?? state.voiceAvailable),
        isTextEmpty: !segment.text.trim(),
        stage,
      });

      if (errCode === 'not-allowed') {
        synthBlockedInSession = true;
        if (isTtsFallbackAvailable()) {
          void startTtsFallbackPlayback(index, token, 'synth-not-allowed');
          return;
        }
        if (activePlan) {
          pendingBlockedPlayback = { plan: activePlan, submissionKey: state.submissionKey };
        }
        emit({
          status: 'blocked',
          errorMessage:
            'Tap anywhere on the page or press Play Audio to enable voice answers.',
        });
        return;
      }

      const isRecoverableVoiceError =
        errCode === 'synthesis-failed' ||
        errCode === 'voice-unavailable' ||
        errCode === 'language-unavailable' ||
        errCode === 'network' ||
        errCode === 'unknown';

      if (isRecoverableVoiceError) {
        if (chosenVoice?.name) {
          failedVoiceNames.add(chosenVoice.name.trim());
          currentVoice = null;
        }
        const voicesNow = safeGetVoices();
        if (stage === 'preferred') {
          const hasLocalAlt = Boolean(pickLocalFallbackVoice(voicesNow, failedVoiceNames));
          const nextStage: VoiceFallbackStage = hasLocalAlt ? 'local' : 'default';
          if (chosenVoice || hasLocalAlt || chosenLang) {
            scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, nextStage);
            return;
          }
        } else if (stage === 'local') {
          scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, 'default');
          return;
        }
      }

      if (isTtsFallbackAvailable()) {
        void startTtsFallbackPlayback(index, token, `synth-${errCode}`);
        return;
      }

      const remainingVoices = safeGetVoices();
      if (
        remainingVoices.length === 0 ||
        errCode === 'synthesis-unavailable' ||
        errCode === 'voice-unavailable' ||
        errCode === 'language-unavailable'
      ) {
        if (remainingVoices.length === 0 && activePlan) {
          pendingVoicesRetry = { plan: activePlan, submissionKey: state.submissionKey };
        }
        emit({
          status: 'unavailable',
          voiceAvailable: false,
          voiceName: null,
          errorMessage:
            remainingVoices.length === 0
              ? 'No speech synthesis voice is available in this browser or device. The written answer remains visible above.'
              : 'No compatible speech synthesis voice is available on this device. The written answer remains visible above.',
        });
        return;
      }

      emit({
        status: 'error',
        errorMessage:
          errCode === 'audio-busy'
            ? 'Audio output device is currently busy. Tap Replay to listen.'
            : 'Audio playback could not start. Check device volume or tap Replay.',
      });
    };

    activeUtterance = utterance;
    emit({
      status: 'playing',
      engine: 'browser',
      currentSegmentIndex: index,
      totalSegments: segments.length,
      currentPart: segment.part,
      errorMessage: null,
    });

    const armStartWatchdog = () => {
      if (startWatchdogMs <= 0) return;
      clearStartWatchdog();
      startWatchdogTimerId = setTimer(() => {
        startWatchdogTimerId = null;
        if (
          handledTerminalEvent ||
          didReceiveStartEvent ||
          token !== sessionToken ||
          activeUtterance !== utterance
        ) {
          return;
        }
        // Give cold-start/resuming/speaking OS engines up to 2 grace checks before flushing.
        // Without re-arming, a wedged primer or silent speaking=true state leaves the UI
        // stuck on "Speaking answer" forever until the user clicks Stop + Replay.
        if (synth.paused) {
          ensureSynthResumed();
          if (pendingWatchdogChecks < 2) {
            pendingWatchdogChecks += 1;
            armStartWatchdog();
            return;
          }
        } else if ((synth.speaking || synth.pending) && pendingWatchdogChecks < 2) {
          pendingWatchdogChecks += 1;
          armStartWatchdog();
          return;
        }
        handledTerminalEvent = true;
        detachActiveUtterance();
        try {
          synth.cancel();
        } catch {
          // Ignore cancel error during stall recovery
        }
        if (isTtsFallbackAvailable()) {
          void startTtsFallbackPlayback(index, token, 'synth-watchdog-stall');
          return;
        }
        if (stage !== 'default') {
          recordAudioDiagnostic(
            'audio-playback-progress',
            { mode: 'synth', recovery: 'start-watchdog-fallback', fromStage: stage, segmentIndex: index },
            'voice-service'
          );
          scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, 'default');
          return;
        }
        if (activePlan) {
          pendingBlockedPlayback = { plan: activePlan, submissionKey: state.submissionKey };
        }
        emit({
          status: 'blocked',
          errorMessage:
            'Tap Play Audio to hear this answer. Next answers will play automatically.',
        });
      }, startWatchdogMs);
    };

    try {
      ensureSynthResumed();
      synth.speak(utterance);
      armStartWatchdog();
    } catch {
      detachActiveUtterance();
      if (isTtsFallbackAvailable()) {
        void startTtsFallbackPlayback(index, token, 'synth-speak-threw');
        return;
      }
      if (stage !== 'default') {
        scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, 'default');
        return;
      }
      emit({
        status: 'error',
        errorMessage: 'Unable to start speech playback. Tap Replay to try again.',
      });
    }
  };

  const startPlanPlayback = (
    plan: SpokenAnswerPlan,
    submissionKey: string | null,
    options?: { skipSettleDelay?: boolean; preferTts?: boolean }
  ): SpeakPracticeResultOutcome => {
    const didCancel = cancelHardwareSpeech('new-playback');
    clearSynthPrimerTimer();
    if (synthPrimerActive) {
      synthPrimerActive = false;
      try {
        synth?.cancel();
      } catch {
        // Ignore primer cancel error
      }
    }
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    activePlan = plan;

    if (!plan.eligible || plan.segments.length === 0) {
      emit({
        status: 'skipped',
        currentSegmentIndex: 0,
        totalSegments: 0,
        currentPart: null,
        questionNumber: plan.questionNumber,
        optionLabel: plan.optionLabel,
        answerStatement: plan.answerStatement,
        submissionKey,
        errorMessage: plan.skipReason ?? 'Answer is incomplete and was not spoken.',
        hasResult: Boolean(activeResult),
      });
      return { started: false, reason: 'ineligible' };
    }

    if (!supported) {
      emit({
        status: 'unavailable',
        currentSegmentIndex: 0,
        totalSegments: plan.segments.length,
        currentPart: null,
        questionNumber: plan.questionNumber,
        optionLabel: plan.optionLabel,
        answerStatement: plan.answerStatement,
        submissionKey,
        errorMessage:
          'Speech playback is not supported in this browser. The answer text remains visible.',
        hasResult: true,
      });
      return { started: false, reason: 'unsupported' };
    }

    tokensOverAnnounced = false;
    const token = sessionToken;

    const webAudioContextRunning = getOrCreateSharedAudioContext()?.state === 'running';
    const webAudioReadyWithoutGesture =
      !audioUnlocked &&
      typeof navigator !== 'undefined' &&
      Boolean(navigator.userActivation && !navigator.userActivation.hasBeenActive) &&
      webAudioContextRunning;
    const shouldUseTtsDirectly =
      isTtsFallbackAvailable() &&
      (options?.preferTts ||
        !synthSupported ||
        safeGetVoices().length === 0 ||
        webAudioReadyWithoutGesture ||
        synthBlockedInSession);

    if (shouldUseTtsDirectly) {
      const reason = options?.preferTts
        ? 'prefer-tts'
        : !synthSupported
          ? 'no-browser-synth'
          : safeGetVoices().length === 0
            ? 'zero-browser-voices'
            : webAudioReadyWithoutGesture
              ? 'pre-gesture-web-audio'
              : 'synth-blocked-session';
      emit({ submissionKey });
      void startTtsFallbackPlayback(0, token, reason);
      return { started: true };
    }

    emit({
      status: 'playing',
      engine: synthSupported ? 'browser' : 'gemini-tts',
      currentSegmentIndex: 0,
      totalSegments: plan.segments.length,
      currentPart: plan.segments[0]?.part ?? null,
      questionNumber: plan.questionNumber,
      optionLabel: plan.optionLabel,
      answerStatement: plan.answerStatement,
      submissionKey,
      errorMessage: null,
      hasResult: true,
    });
    const delayMs = didCancel && !options?.skipSettleDelay ? cancelSettleMs : 0;
    scheduleNextSpeak(0, token, delayMs, 'preferred');
    return { started: true };
  };

  const handleVoicesChanged = () => {
    const picked = refreshVoiceList();
    emit({
      voiceAvailable: Boolean(picked) || ttsFallbackEnabled,
      voiceName: picked?.name ?? (state.engine === 'gemini-tts' ? state.voiceName : null),
    });
    if (
      picked &&
      pendingVoicesRetry &&
      state.status === 'unavailable' &&
      pendingVoicesRetry.plan === activePlan
    ) {
      const retry = pendingVoicesRetry;
      pendingVoicesRetry = null;
      startPlanPlayback(retry.plan, retry.submissionKey);
    }
  };

  if (synth && typeof synth.addEventListener === 'function') {
    try {
      synth.addEventListener('voiceschanged', handleVoicesChanged);
    } catch {
      // Ignore listener registration errors in restricted environments
    }
  }

  const isInteractiveAudioControlEvent = (ev?: Event): boolean => {
    const target = ev?.target;
    if (!target || typeof (target as Element).closest !== 'function') return false;
    return Boolean(
      (target as Element).closest(
        '[data-audio-control="true"], [data-audio-permission-control="true"], [data-testid^="voice-"]'
      )
    );
  };

  const tryPrimeSpeechSynthesis = () => {
    if (
      synthPrimedInGesture ||
      !synthSupported ||
      !synth ||
      !createUtterance ||
      !attachUnlock ||
      activeUtterance ||
      activeTtsHandle ||
      state.status === 'playing'
    ) {
      return;
    }
    try {
      clearSynthPrimerTimer();
      const primer = createUtterance(' ');
      primer.volume = 0;
      primer.rate = 1;
      primer.lang = 'en-US';
      primer.onend = () => {
        synthPrimerActive = false;
        clearSynthPrimerTimer();
      };
      primer.onerror = () => {
        synthPrimerActive = false;
        clearSynthPrimerTimer();
      };
      synthPrimerActive = true;
      synth.speak(primer);
      synthPrimedInGesture = true;
      // Ensure a silent primer can never stay wedged in mobile Chrome/Safari's speech queue
      // and block the very first scanned answer.
      synthPrimerCleanupTimer = setTimer(() => {
        synthPrimerCleanupTimer = null;
        if (synthPrimerActive && !activeUtterance && (synth.speaking || synth.pending)) {
          synthPrimerActive = false;
          try {
            synth.cancel();
          } catch {
            // Ignore primer cleanup error
          }
        }
      }, 250);
    } catch {
      synthPrimerActive = false;
    }
  };

  const handleUserGestureUnlock = (ev?: Event) => {
    if (!supported) return;

    // Ignore passive capture events on audio control / permission buttons so React
    // onClick handlers run before any state emission unmounts or alters the button.
    if (ev && isInteractiveAudioControlEvent(ev)) {
      return;
    }

    const ctxState = tryUnlockWebAudio();
    if (synthBlockedInSession) {
      synthBlockedInSession = false;
      synthPrimedInGesture = false;
    }
    tryPrimeSpeechSynthesis();

    refreshVoiceList();
    ensureSynthResumed();

    if (pendingBlockedPlayback && state.status === 'blocked') {
      const blocked = pendingBlockedPlayback;
      pendingBlockedPlayback = null;
      audioUnlocked = true;
      if (!state.unlocked) {
        emit({ unlocked: true });
      }
      startPlanPlayback(blocked.plan, blocked.submissionKey, {
        skipSettleDelay: true,
        preferTts: Boolean(blocked.preferTts && isTtsFallbackAvailable()),
      });
      return;
    }

    audioUnlocked = true;
    if (!state.unlocked && (!ev || ctxState === 'running' || ctxState === 'unknown')) {
      emit({ unlocked: true });
    }
  };

  if (attachUnlock && typeof window !== 'undefined') {
    try {
      window.addEventListener('pointerdown', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('pointerup', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('mousedown', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('click', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('touchstart', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('touchend', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('keydown', handleUserGestureUnlock, { passive: true, capture: true });
    } catch {
      // Ignore listener registration errors
    }
  }

  const syncPreviewOnly = (result: PracticeResultRecord | null, submissionKey?: string) => {
    cancelHardwareSpeech('sync-preview');
    activeResult = result;
    const plan = buildSpokenAnswerPlan(result);
    activePlan = plan;
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    const key = submissionKey ?? (result ? `${result.id}::${result.fingerprint}` : null);
    emit({
      status: !supported
        ? 'unavailable'
        : !plan.eligible && result
          ? 'skipped'
          : 'idle',
      currentSegmentIndex: 0,
      totalSegments: plan.segments.length,
      currentPart: null,
      questionNumber: plan.questionNumber,
      optionLabel: plan.optionLabel,
      answerStatement: plan.answerStatement,
      submissionKey: key,
      errorMessage: !supported
        ? 'Speech playback is not supported in this browser. The answer text remains visible.'
        : !plan.eligible && result
          ? plan.skipReason ?? null
          : null,
      hasResult: Boolean(result),
    });
  };

  const speakPracticeAnswer = (
    result: PracticeResultRecord | null,
    options: SpeakPracticeOptions = {}
  ): SpeakPracticeResultOutcome => {
    const trigger = options.trigger ?? 'auto';
    const submissionKey =
      options.submissionKey ??
      (result ? `${result.id}::${result.fingerprint}` : '');
    const fingerprint = result?.fingerprint?.trim() || null;

    recordAudioDiagnostic(
      'audio-request-created',
      {
        trigger,
        submissionKey: submissionKey || null,
        fingerprint,
        hasResult: Boolean(result),
        mode: synthSupported ? 'local-synth' : 'gemini-tts',
        synthSupported: supported,
      },
      'voice-service'
    );

    if (
      trigger === 'auto' &&
      ((submissionKey && lastAutoSpokenKey === submissionKey && activeResult?.fingerprint === result?.fingerprint) ||
        (fingerprint && lastAutoSpokenFingerprint === fingerprint))
    ) {
      recordAudioDiagnostic(
        'audio-playback-cancelled',
        { reason: 'duplicate-submission', submissionKey, fingerprint },
        'voice-service'
      );
      return { started: false, reason: 'duplicate-submission' };
    }

    if (trigger === 'manual') {
      failedVoiceNames.clear();
      synthBlockedInSession = false;
      refreshVoiceList();
      tryUnlockWebAudio();
    }

    activeResult = result;
    const plan = buildSpokenAnswerPlan(result, {
      allowIncomplete: trigger === 'manual',
    });

    recordAudioDiagnostic(
      'audio-text-received',
      {
        trigger,
        eligible: plan.eligible,
        skipReason: plan.skipReason ?? null,
        segmentCount: plan.segments.length,
        charCount: plan.fullPreviewText.length,
        questionNumber: plan.questionNumber,
        optionLabel: plan.optionLabel,
      },
      'voice-service'
    );

    const voices = safeGetVoices();
    if (voices.length === 0) {
      recordAudioDiagnostic(
        'audio-voice-loading',
        { mode: ttsFallbackEnabled ? 'gemini-tts' : 'synth', voiceCount: 0 },
        'voice-service'
      );
    } else {
      recordAudioDiagnostic(
        'audio-voice-ready',
        {
          mode: 'synth',
          voiceCount: voices.length,
          selectedVoice: currentVoice?.name ?? null,
        },
        'voice-service'
      );
    }

    const outcome = startPlanPlayback(plan, submissionKey || null);
    if (trigger === 'auto' && outcome.started) {
      if (submissionKey) {
        lastAutoSpokenKey = submissionKey;
      }
      if (fingerprint) {
        lastAutoSpokenFingerprint = fingerprint;
      }
    }
    return outcome;
  };

  const pause = () => {
    if (!supported || state.status !== 'playing') return;
    if (pauseTimerId !== null) {
      clearScheduledPause();
      pausedBetweenSegments = true;
      emit({ status: 'paused' });
      return;
    }
    if (state.engine === 'gemini-tts' && activeTtsHandle) {
      activeTtsHandle.pause();
      emit({ status: 'paused' });
      return;
    }
    try {
      synth?.pause();
    } catch {
      // Ignore browser pause quirk
    }
    emit({ status: 'paused' });
  };

  const resume = () => {
    if (!supported || state.status !== 'paused') return;
    if (pausedBetweenSegments) {
      pausedBetweenSegments = false;
      const nextIdx = Math.min(state.currentSegmentIndex, (activePlan?.segments.length ?? 1) - 1);
      emit({ status: 'playing', errorMessage: null });
      if (state.engine === 'gemini-tts' && activeTtsSegmentAssets) {
        void playTtsSegmentAt(nextIdx, sessionToken, activeTtsSegmentAssets);
      } else {
        speakSegmentAt(nextIdx, sessionToken, 'preferred');
      }
      return;
    }
    if (state.engine === 'gemini-tts' && activeTtsHandle) {
      activeTtsHandle.resume();
      emit({ status: 'playing', errorMessage: null });
      return;
    }
    try {
      synth?.resume();
    } catch {
      const idx = Math.max(0, state.currentSegmentIndex);
      speakSegmentAt(idx, sessionToken, 'preferred');
      return;
    }
    emit({ status: 'playing', errorMessage: null });
  };

  const stop = () => {
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    cancelHardwareSpeech('user-stop');
    if (state.hasResult) {
      emit({
        status: supported ? 'stopped' : 'unavailable',
        currentSegmentIndex: 0,
        currentPart: null,
      });
    } else {
      emit({
        status: supported ? 'idle' : 'unavailable',
        currentSegmentIndex: 0,
        currentPart: null,
      });
    }
  };

  const announceTokensOver = () => {
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    cancelHardwareSpeech('tokens-over');

    if (tokensOverAnnounced) {
      emit({
        status: 'stopped',
        currentSegmentIndex: 0,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }

    tokensOverAnnounced = true;
    recordAudioDiagnostic(
      'audio-playback-start',
      { mode: 'notice', message: 'AI tokens over.' },
      'voice-service'
    );

    if (synthSupported && synth && createUtterance) {
      const token = sessionToken;
      try {
        const notice = createUtterance('AI tokens over.');
        notice.lang = 'en-US';
        notice.rate = state.speed;
        notice.pitch = 1.0;
        notice.volume = state.muted ? 0 : state.volume;
        const picked = refreshVoiceList();
        if (picked) {
          notice.voice = picked;
        }
        notice.onstart = () => {
          if (token !== sessionToken) return;
          emit({
            status: 'playing',
            currentPart: null,
            errorMessage: null,
          });
        };
        notice.onend = () => {
          if (token !== sessionToken) return;
          detachActiveUtterance();
          recordAudioDiagnostic('audio-playback-end', { mode: 'notice' }, 'voice-service');
          emit({
            status: 'stopped',
            currentSegmentIndex: 0,
            currentPart: null,
            errorMessage: null,
          });
        };
        notice.onerror = () => {
          if (token !== sessionToken) return;
          detachActiveUtterance();
          emit({
            status: 'stopped',
            currentSegmentIndex: 0,
            currentPart: null,
            errorMessage: null,
          });
        };
        activeUtterance = notice;
        ensureSynthResumed();
        synth.speak(notice);
        emit({
          status: 'playing',
          currentPart: null,
          errorMessage: null,
        });
        return;
      } catch {
        detachActiveUtterance();
      }
    }

    emit({
      status: 'stopped',
      currentSegmentIndex: 0,
      currentPart: null,
      errorMessage: null,
    });
  };

  const replay = (fallbackResult?: PracticeResultRecord | null): SpeakPracticeResultOutcome => {
    tokensOverAnnounced = false;
    const target = fallbackResult ?? activeResult;
    recordAudioDiagnostic(
      'audio-replay-clicked',
      {
        hasActiveResult: Boolean(activeResult),
        hasFallbackResult: Boolean(fallbackResult),
        previousStatus: state.status,
        submissionKey: target ? `${target.id}::${target.fingerprint}` : null,
      },
      'voice-service'
    );
    if (!target) {
      const msg = 'No answer text is available to replay.';
      logAudioError('EmptyReplayTarget', msg, { isTextEmpty: true });
      emit({
        status: 'error',
        errorMessage: msg,
      });
      return { started: false, reason: 'empty' };
    }
    return speakPracticeAnswer(target, {
      trigger: 'manual',
      submissionKey: `${target.id}::${target.fingerprint}`,
    });
  };

  const restartCurrentSegment = () => {
    if (!activePlan || !supported) return;
    const currentIdx = state.currentSegmentIndex;
    const didCancel = cancelHardwareSpeech();
    const restartIdx = Math.min(currentIdx, Math.max(0, activePlan.segments.length - 1));
    scheduleNextSpeak(restartIdx, sessionToken, didCancel ? cancelSettleMs : 0, 'preferred');
  };

  const setSpeed = (rate: number) => {
    const nextSpeed = clampSpeed(rate);
    savePrefs(storage, {
      speed: nextSpeed,
      volume: state.volume,
      muted: state.muted,
    });
    const wasPlaying = state.status === 'playing';
    emit({ speed: nextSpeed });
    if (wasPlaying) {
      if (state.engine === 'gemini-tts' && activeTtsHandle) {
        activeTtsHandle.setSpeed(nextSpeed);
      } else {
        restartCurrentSegment();
      }
    }
  };

  const setVolume = (vol: number) => {
    const nextVol = clampVolume(vol);
    const nextMuted = nextVol === 0 ? true : false;
    savePrefs(storage, {
      speed: state.speed,
      volume: nextVol,
      muted: nextMuted,
    });
    const wasPlaying = state.status === 'playing';
    emit({ volume: nextVol, muted: nextMuted });
    if (wasPlaying) {
      if (state.engine === 'gemini-tts' && activeTtsHandle) {
        activeTtsHandle.setVolume(nextVol, nextMuted);
      } else {
        restartCurrentSegment();
      }
    }
  };

  const toggleMute = () => {
    const nextMuted = !state.muted;
    const nextVolume = !nextMuted && state.volume === 0 ? 0.8 : state.volume;
    savePrefs(storage, {
      speed: state.speed,
      volume: nextVolume,
      muted: nextMuted,
    });
    const wasPlaying = state.status === 'playing';
    emit({ muted: nextMuted, volume: nextVolume });
    if (wasPlaying) {
      if (state.engine === 'gemini-tts' && activeTtsHandle) {
        activeTtsHandle.setVolume(nextVolume, nextMuted);
      } else {
        restartCurrentSegment();
      }
    }
  };

  const dispose = () => {
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    cancelHardwareSpeech('dispose');
    if (synth && typeof synth.removeEventListener === 'function') {
      try {
        synth.removeEventListener('voiceschanged', handleVoicesChanged);
      } catch {
        // Ignore
      }
    }
    if (attachUnlock && typeof window !== 'undefined') {
      try {
        window.removeEventListener('pointerdown', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('pointerup', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('mousedown', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('click', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('touchstart', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('touchend', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('keydown', handleUserGestureUnlock, { capture: true });
      } catch {
        // Ignore
      }
    }
    listeners.clear();
  };

  return {
    getState: (): VoicePlaybackState => state,
    subscribe: (listener: (next: VoicePlaybackState) => void) => {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    syncPreviewOnly,
    speakPracticeAnswer,
    unlock: handleUserGestureUnlock,
    probeAudioContextState,
    pause,
    resume,
    stop,
    replay,
    announceTokensOver,
    setSpeed,
    setVolume,
    toggleMute,
    dispose,
  };
}

export const voiceAnswerService = createVoiceAnswerController();

export function speakPracticeAnswer(
  result: PracticeResultRecord | null,
  options?: SpeakPracticeOptions
): SpeakPracticeResultOutcome {
  return voiceAnswerService.speakPracticeAnswer(result, options);
}
