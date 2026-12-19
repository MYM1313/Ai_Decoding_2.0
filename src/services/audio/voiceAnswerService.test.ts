import test from 'node:test';
import assert from 'node:assert/strict';
import type { PracticeResultRecord } from '../../types/study';
import {
  createVoiceAnswerController,
  DEFAULT_VOICE_SPEED,
  selectPreferredEnglishVoice,
  shouldAutoSpeakResult,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
} from './voiceAnswerService';
import {
  clearAudioDiagnosticLogs,
  getAudioDiagnosticLogs,
} from './audioDiagnostics';

function makeFakeSynth() {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  let cancelCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;

  const synth: SpeechSynthesisLike = {
    speak(utterance) {
      spoken.push(utterance);
      utterance.onstart?.({});
    },
    cancel() {
      cancelCount += 1;
    },
    pause() {
      pauseCount += 1;
    },
    resume() {
      resumeCount += 1;
    },
    getVoices() {
      return [
        { name: 'Albert', lang: 'en-US', localService: true },
        { name: 'Google US English', lang: 'en-US', default: false },
        { name: 'French Voice', lang: 'fr-FR', default: false },
      ];
    },
  };

  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
    onpause: null,
    onresume: null,
  });

  return {
    synth,
    createUtterance,
    spoken,
    getCounts: () => ({ cancelCount, pauseCount, resumeCount }),
  };
}

function makeSampleResult(overrides: Partial<PracticeResultRecord> = {}): PracticeResultRecord {
  return {
    id: 'r-1',
    fingerprint: 'fp-1',
    question: '5. Which organelle produces ATP in eukaryotic cells?',
    options: ['A. Golgi apparatus', 'B. Mitochondria', 'C. Ribosome', 'D. Lysosome'],
    correctOption: 'B',
    answer: 'Mitochondria',
    explanation: 'Mitochondria generate most of the cell supply of ATP through aerobic respiration.',
    confidence: 0.98,
    processingDurationMs: 110,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

test('selectPreferredEnglishVoice chooses natural neutral English voice and avoids novelty voices', () => {
  const picked = selectPreferredEnglishVoice([
    { name: 'Zarvox', lang: 'en-US', localService: true },
    { name: 'Français', lang: 'fr-FR', default: true },
    { name: 'Google US English', lang: 'en-US', default: false },
    { name: 'Fred', lang: 'en-US', localService: true },
  ]);
  assert.equal(picked?.name, 'Google US English');
});

test('controller defaults to 0.85x speed and speaks segments sequentially without overlap', async () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  assert.equal(ctrl.getState().engine, 'browser');
  assert.equal(ctrl.getState().speed, DEFAULT_VOICE_SPEED);
  assert.equal(ctrl.getState().speed, 0.85);
  assert.equal(ctrl.getState().voiceName, 'Google US English');

  const outcome = ctrl.speakPracticeAnswer(makeSampleResult(), {
    trigger: 'auto',
    submissionKey: 'sub-1',
  });
  assert.equal(outcome.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'Option B.');
  assert.equal(fake.spoken[0].rate, 0.85);

  // Speaks strictly the highlighted option and statement, then completes without extra segments
  fake.spoken[0].onend?.({});
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'Mitochondria.');

  fake.spoken[1].onend?.({});
  assert.equal(ctrl.getState().status, 'completed');
  assert.equal(fake.spoken.length, 2);
});

test('duplicate submissionKey with auto trigger does not re-trigger audio, while manual replay does', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  const sample = makeSampleResult();
  assert.equal(
    ctrl.speakPracticeAnswer(sample, { trigger: 'auto', submissionKey: 'sub-42' }).started,
    true
  );
  assert.equal(
    ctrl.speakPracticeAnswer(sample, { trigger: 'auto', submissionKey: 'sub-42' }).reason,
    'duplicate-submission'
  );
  assert.equal(fake.spoken.length, 1);

  assert.equal(ctrl.replay().started, true);
  assert.equal(fake.spoken.length, 2);
});

test('submitting a new answer cancels previous playback before starting the new session', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'q1', fingerprint: 'fp1' }), {
    trigger: 'auto',
    submissionKey: 'sub-q1',
  });
  const firstUtterance = fake.spoken[0];

  ctrl.speakPracticeAnswer(
    makeSampleResult({
      id: 'q2',
      fingerprint: 'fp2',
      question: '6. What is 2 + 2?',
      options: ['A. 3', 'B. 4', 'C. 5', 'D. 6'],
      correctOption: 'B',
      answer: '4',
    }),
    { trigger: 'auto', submissionKey: 'sub-q2' }
  );

  // Stale handler from old utterance is detached; cancel() called only when replacing active speech
  assert.equal(firstUtterance.onend, null);
  assert.equal(fake.getCounts().cancelCount, 1);
  assert.equal(fake.spoken[1].text, 'Option B.');
});

test('pause, resume, stop, speed, and volume controls update playback state cleanly', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-ctrl' });
  ctrl.pause();
  assert.equal(ctrl.getState().status, 'paused');
  assert.equal(fake.getCounts().pauseCount, 1);

  ctrl.resume();
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.getCounts().resumeCount, 1);

  ctrl.setSpeed(1.25);
  assert.equal(ctrl.getState().speed, 1.25);
  assert.equal(fake.spoken[fake.spoken.length - 1].rate, 1.25);

  ctrl.setVolume(0.5);
  assert.equal(ctrl.getState().volume, 0.5);
  assert.equal(fake.spoken[fake.spoken.length - 1].volume, 0.5);

  ctrl.stop();
  assert.equal(ctrl.getState().status, 'stopped');
});

test('blocked autoplay permission and incomplete answers surface clear statuses without throwing', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-block' });
  fake.spoken[0].onerror?.({ error: 'not-allowed' });
  assert.equal(ctrl.getState().status, 'blocked');
  assert.match(ctrl.getState().errorMessage ?? '', /play audio/i);

  const skipped = ctrl.speakPracticeAnswer(
    makeSampleResult({ id: 'r-inc', fingerprint: 'fp-inc', isIncomplete: true }),
    {
      trigger: 'auto',
      submissionKey: 'sub-inc',
    }
  );
  assert.equal(skipped.started, false);
  assert.equal(skipped.reason, 'ineligible');
  assert.equal(ctrl.getState().status, 'skipped');
});

test('unsupported SpeechSynthesis degrades gracefully to unavailable status', () => {
  const ctrl = createVoiceAnswerController({
    synth: null,
    storage: null,
  });

  assert.equal(ctrl.getState().supported, false);
  assert.equal(ctrl.getState().status, 'unavailable');
  assert.equal(ctrl.getState().unlocked, false);
  const outcome = ctrl.speakPracticeAnswer(makeSampleResult(), {
    trigger: 'auto',
    submissionKey: 'sub-unsup',
  });
  assert.equal(outcome.started, false);
  assert.equal(outcome.reason, 'unsupported');
  assert.equal(ctrl.getState().hasResult, true);
});

test('unlock updates unlocked state immediately for upfront audio permission listeners', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    autoUnlockListeners: false,
  });

  assert.equal(ctrl.getState().unlocked, false);
  ctrl.unlock();
  assert.equal(ctrl.getState().unlocked, true);
});

test('selectPreferredEnglishVoice strongly prefers local on-device voices over remote cloud voices', () => {
  const picked = selectPreferredEnglishVoice([
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Samantha', lang: 'en-US', localService: true },
  ]);
  assert.equal(picked?.name, 'Samantha');
});

test('voice fallback cascade recovers from failing voices to another local voice then system default without showing an error', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const voices = [
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Samantha', lang: 'en-US', localService: true },
    { name: 'Local English', lang: 'en-GB', localService: true },
  ];
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      // Fail the first two voice-pinned utterances; succeed on system default (no voice forced)
      if (u.voice !== null) {
        u.onerror?.({ error: 'synthesis-failed' });
      } else {
        u.onstart?.({});
      }
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => voices,
  };

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-fb' });
  assert.equal(spoken.length, 3);
  assert.equal(spoken[0].voice?.name, 'Samantha');
  assert.equal(spoken[1].voice?.name, 'Local English');
  assert.equal(spoken[2].voice, null);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('same-tick cancel+speak is deferred by cancelSettleMs when replacing active speech', () => {
  const fake = makeFakeSynth();
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    cancelSettleMs: 60,
    setTimeoutFn: ((fn: () => void, ms?: number) => {
      scheduled.push({ fn, ms: ms ?? 0 });
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'a1', fingerprint: 'fp-a1' }), {
    trigger: 'auto',
    submissionKey: 'sub-a1',
  });
  assert.equal(fake.spoken.length, 1);

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'a2', fingerprint: 'fp-a2', question: '9. What is 3+3?' }), {
    trigger: 'auto',
    submissionKey: 'sub-a2',
  });
  // Not called synchronously in the same tick as cancel()
  assert.equal(fake.spoken.length, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 60);

  scheduled[0].fn();
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'Option B.');
});

test('unlock() automatically plays a blocked answer on next user gesture', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-unlock' });
  fake.spoken[0].onerror?.({ error: 'not-allowed' });
  assert.equal(ctrl.getState().status, 'blocked');

  ctrl.unlock();
  assert.equal(fake.spoken.length, 2);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('zero-voice synthesis-failed degrades to unavailable and auto-retries when voiceschanged delivers voices', () => {
  let voices: Array<{ name: string; lang: string; localService: boolean }> = [];
  const listeners = new Map<string, () => void>();
  const spoken: SpeechSynthesisUtteranceLike[] = [];

  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      if (voices.length === 0) {
        u.onerror?.({ error: 'synthesis-failed' });
      } else {
        u.onstart?.({});
      }
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => voices,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-late' });
  assert.equal(ctrl.getState().status, 'unavailable');

  // Voices finish loading asynchronously
  voices = [{ name: 'Samantha', lang: 'en-US', localService: true }];
  listeners.get('voiceschanged')?.();

  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().voiceName, 'Samantha');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('manual replay works on incomplete results and with explicit fallbackResult when activeResult is null', () => {
  clearAudioDiagnosticLogs();
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  // Calling replay with no active or fallback result reports a visible error instead of silent no-op
  const emptyOutcome = ctrl.replay();
  assert.equal(emptyOutcome.started, false);
  assert.equal(emptyOutcome.reason, 'empty');
  assert.equal(ctrl.getState().status, 'error');

  // Auto-audio skips incomplete results, but manual replay still speaks valid answer text
  const incompleteResult = makeSampleResult({ isIncomplete: true });
  const autoOutcome = ctrl.speakPracticeAnswer(incompleteResult, {
    trigger: 'auto',
    submissionKey: 'inc-auto',
  });
  assert.equal(autoOutcome.started, false);
  assert.equal(ctrl.getState().status, 'skipped');

  const manualOutcome = ctrl.replay(incompleteResult);
  assert.equal(manualOutcome.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.ok(fake.spoken.length >= 1);

  const events = new Set(getAudioDiagnosticLogs().map((e) => e.event));
  assert.ok(events.has('audio-replay-clicked'));
  assert.ok(events.has('audio-request-created'));
  assert.ok(events.has('audio-text-received'));
  assert.ok(events.has('audio-voice-ready'));
  assert.ok(events.has('audio-playback-error'));
});

test('synth preserves fallback stage across subsequent segments after preferred voice fails', () => {
  const voices: SpeechSynthesisVoiceLike[] = [
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Samantha', lang: 'en-US', localService: true },
  ];
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => voices,
  };
  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  });
  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance,
    storage: null,
    cancelSettleMs: 0,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'stage-keep' });
  const firstAttempt = spoken[0];
  assert.equal(firstAttempt.voice?.name, 'Samantha'); // preferred local first

  // Simulate preferred voice failing -> falls back to default stage
  firstAttempt.onerror?.({ error: 'synthesis-failed' });
  const secondAttempt = spoken[1];
  assert.equal(secondAttempt.voice, null); // default stage

  // Finishing segment 0 should keep default stage (not bounce back to preferred)
  secondAttempt.onend?.({});
  assert.equal(ctrl.getState().errorMessage, null);
});

test('auto trigger speaks strictly once per question fingerprint, then speaks automatically for new questions', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  const q1First = makeSampleResult({ id: 'scan-1', fingerprint: 'fp-same' });
  const q1Rescan = makeSampleResult({ id: 'scan-2', fingerprint: 'fp-same' });
  const q2New = makeSampleResult({
    id: 'scan-3',
    fingerprint: 'fp-new',
    question: '6. Which planet is known as the Red Planet?',
    options: ['A. Venus', 'B. Jupiter', 'C. Mars', 'D. Saturn'],
    correctOption: 'C',
    answer: 'Mars',
  });

  assert.equal(
    ctrl.speakPracticeAnswer(q1First, { trigger: 'auto', submissionKey: 'scan-1::fp-same' }).started,
    true
  );
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'Option B.');
  fake.spoken[0].onend?.({});
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'Mitochondria.');
  fake.spoken[1].onend?.({});
  assert.equal(ctrl.getState().status, 'completed');

  // Same question arriving later with a different id / submissionKey must not auto-speak again
  const duplicate = ctrl.speakPracticeAnswer(q1Rescan, {
    trigger: 'auto',
    submissionKey: 'scan-2::fp-same',
  });
  assert.equal(duplicate.started, false);
  assert.equal(duplicate.reason, 'duplicate-submission');
  assert.equal(fake.spoken.length, 2);

  // Manual Replay must still speak cleanly when requested by the user
  assert.equal(ctrl.replay(q1Rescan).started, true);
  assert.equal(fake.spoken.length, 3);
  assert.equal(fake.spoken[2].text, 'Option B.');

  // New question automatically speaks its highlighted option once
  assert.equal(
    ctrl.speakPracticeAnswer(q2New, { trigger: 'auto', submissionKey: 'scan-3::fp-new' }).started,
    true
  );
  assert.equal(fake.spoken.length, 4);
  assert.equal(fake.spoken[3].text, 'Option C.');
});

test('skipped auto-trigger does not lock out future complete auto-playback for same submissionKey', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  const incomplete = makeSampleResult({ id: 'q-retry', fingerprint: 'fp-retry', isIncomplete: true });
  const first = ctrl.speakPracticeAnswer(incomplete, { trigger: 'auto', submissionKey: 'sub-retry-1' });
  assert.equal(first.started, false);
  assert.equal(first.reason, 'ineligible');

  const complete = makeSampleResult({ id: 'q-retry', fingerprint: 'fp-retry', isIncomplete: false });
  const second = ctrl.speakPracticeAnswer(complete, { trigger: 'auto', submissionKey: 'sub-retry-1' });
  assert.equal(second.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.ok(fake.spoken.length >= 1);
});

test('announceTokensOver speaks "AI tokens over." once cleanly via local synth without blocking replay', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.announceTokensOver();
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'AI tokens over.');
  assert.equal(ctrl.getState().status, 'playing');
  fake.spoken[0].onend?.({});
  assert.equal(ctrl.getState().status, 'stopped');

  // Repeating announceTokensOver does not spam speech
  ctrl.announceTokensOver();
  assert.equal(fake.spoken.length, 1);

  // Local speech for solved answers continues working cleanly
  const nextOutcome = ctrl.speakPracticeAnswer(makeSampleResult({ id: 'q-ok', fingerprint: 'fp-ok' }), {
    trigger: 'auto',
    submissionKey: 'sub-ok',
  });
  assert.equal(nextOutcome.started, true);
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'Option B.');
});

test('records structured local audio diagnostic events across playback lifecycle and replay', () => {
  clearAudioDiagnosticLogs();
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'diag-1' });
  fake.spoken[0].onend?.({});
  fake.spoken[1].onend?.({});
  ctrl.replay();

  const events = getAudioDiagnosticLogs().map((e) => e.event);
  assert.ok(events.includes('audio-request-created'));
  assert.ok(events.includes('audio-text-received'));
  assert.ok(events.includes('audio-voice-ready'));
  assert.ok(events.includes('audio-playback-start'));
  assert.ok(events.includes('audio-playback-progress'));
  assert.ok(events.includes('audio-playback-end'));
  assert.ok(events.includes('audio-replay-clicked'));
});

test('shouldAutoSpeakResult triggers for new questions and switched questions, skips identical active question', () => {
  assert.equal(
    shouldAutoSpeakResult({
      isNewQuestion: true,
      incomingFingerprint: 'fp-1',
      previousActiveFingerprint: 'fp-1',
    }),
    true
  );
  assert.equal(
    shouldAutoSpeakResult({
      isNewQuestion: false,
      incomingFingerprint: 'fp-2',
      previousActiveFingerprint: 'fp-1',
    }),
    true
  );
  assert.equal(
    shouldAutoSpeakResult({
      isNewQuestion: false,
      incomingFingerprint: 'fp-1',
      previousActiveFingerprint: '',
    }),
    true
  );
  assert.equal(
    shouldAutoSpeakResult({
      isNewQuestion: false,
      incomingFingerprint: 'fp-1',
      previousActiveFingerprint: 'fp-1',
    }),
    false
  );
});

test('new question answer plays automatically even when previous answer was paused, stopped, or blocked', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  const q1 = makeSampleResult({ id: 'q1', fingerprint: 'fp-q1' });
  const q2 = makeSampleResult({
    id: 'q2',
    fingerprint: 'fp-q2',
    question: '2. What is 5 + 5?',
    options: ['A. 8', 'B. 10', 'C. 12', 'D. 15'],
    correctOption: 'B',
    answer: '10',
  });
  const q3 = makeSampleResult({
    id: 'q3',
    fingerprint: 'fp-q3',
    question: '3. What is 6 + 6?',
    options: ['A. 10', 'B. 11', 'C. 12', 'D. 14'],
    correctOption: 'C',
    answer: '12',
  });

  // Start Q1 then pause it
  ctrl.speakPracticeAnswer(q1, { trigger: 'auto', submissionKey: 'q1::fp-q1' });
  ctrl.pause();
  assert.equal(ctrl.getState().status, 'paused');

  // Q2 arrives while Q1 is paused -> automatically cancels Q1 and speaks Q2
  const o2 = ctrl.speakPracticeAnswer(q2, { trigger: 'auto', submissionKey: 'q2::fp-q2' });
  assert.equal(o2.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.spoken[fake.spoken.length - 1].text, 'Option B.');

  // Simulate Q2 blocked by autoplay policy, then Q3 arrives and succeeds automatically
  fake.spoken[fake.spoken.length - 1].onerror?.({ error: 'not-allowed' });
  assert.equal(ctrl.getState().status, 'blocked');
  const o3 = ctrl.speakPracticeAnswer(q3, { trigger: 'auto', submissionKey: 'q3::fp-q3' });
  assert.equal(o3.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.spoken[fake.spoken.length - 1].text, 'Option C.');
});

test('startWatchdogMs retries on default voice when speechSynthesis hangs silently, then queues blocked playback for next gesture', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const timers: Array<{ id: number; fn: () => void }> = [];
  let nextTimerId = 1;
  let cancelCount = 0;

  const hangingSynth: SpeechSynthesisLike = {
    speaking: false,
    paused: false,
    pending: false,
    speak(utterance) {
      spoken.push(utterance);
      // Intentionally do NOT invoke onstart, onend, or onerror
    },
    cancel() {
      cancelCount += 1;
    },
    pause() {},
    resume() {},
    getVoices() {
      return [
        { name: 'Samantha', lang: 'en-US', default: true, localService: true },
      ];
    },
  };

  const ctrl = createVoiceAnswerController({
    synth: hangingSynth,
    createUtterance: (text) => ({
      text,
      lang: '',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
    cancelSettleMs: 0,
    startWatchdogMs: 1200,
    setTimeoutFn: ((fn: () => void) => {
      const id = nextTimerId++;
      timers.push({ id, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
      const idx = timers.findIndex((t) => t.id === (id as unknown as number));
      if (idx >= 0) timers.splice(idx, 1);
    }) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'wd-1' });
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].voice?.name, 'Samantha');

  // First watchdog fires -> retries on default voice (voice: null)
  const firstTimer = timers.shift();
  assert.ok(firstTimer);
  firstTimer.fn();
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].voice, null);
  assert.ok(cancelCount >= 1);

  // Second watchdog fires while still silent -> degrades to blocked so next gesture plays it
  const secondTimer = timers.shift();
  assert.ok(secondTimer);
  secondTimer.fn();
  assert.equal(ctrl.getState().status, 'blocked');

  // User taps anywhere -> replays automatically without clicking Play button
  ctrl.unlock();
  assert.equal(spoken.length, 3);
  assert.equal(spoken[2].text, 'Option B.');
});

test('startWatchdogMs gives grace checks while synth.pending is true instead of falsely marking blocked', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const timers: Array<{ id: number; fn: () => void }> = [];
  let nextTimerId = 1;
  let cancelCount = 0;

  const coldStartSynth: SpeechSynthesisLike = {
    speaking: false,
    paused: false,
    pending: false,
    speak(utterance) {
      coldStartSynth.pending = true;
      spoken.push(utterance);
    },
    cancel() {
      cancelCount += 1;
    },
    pause() {},
    resume() {},
    getVoices() {
      return [{ name: 'Samantha', lang: 'en-US', default: true, localService: true }];
    },
  };

  const ctrl = createVoiceAnswerController({
    synth: coldStartSynth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
    cancelSettleMs: 0,
    startWatchdogMs: 950,
    setTimeoutFn: ((fn: () => void) => {
      const id = nextTimerId++;
      timers.push({ id, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
      const idx = timers.findIndex((t) => t.id === (id as unknown as number));
      if (idx >= 0) timers.splice(idx, 1);
    }) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'cold-1' });
  assert.equal(spoken.length, 1);

  // First watchdog poll while synth.pending is true must NOT cancel or mark blocked
  const firstTimer = timers.shift();
  assert.ok(firstTimer);
  firstTimer.fn();
  assert.equal(cancelCount, 0);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(timers.length, 1);

  // OS finishes cold start and speaks normally
  spoken[0].onstart?.({});
  spoken[0].onend?.({});
  const pauseTimer = timers.shift();
  assert.ok(pauseTimer);
  pauseTimer.fn();
  assert.equal(spoken.length, 2);
  spoken[1].onstart?.({});
  spoken[1].onend?.({});
  assert.equal(ctrl.getState().status, 'completed');
});

test('first-question auto-audio automatically falls back to Gemini TTS on not-allowed or zero voices without prompting manual Play', async () => {
  const fetchedTexts: string[] = [];
  const playedHandles: Array<{
    resolveFinish: (v: 'completed' | 'blocked' | 'cancelled') => void;
    paused: boolean;
    stopped: boolean;
    speed: number;
    volume: number;
    muted: boolean;
  }> = [];

  const blockedSynth: SpeechSynthesisLike = {
    speaking: false,
    paused: false,
    pending: false,
    speak(u) {
      u.onerror?.({ error: 'not-allowed' });
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices() {
      return [{ name: 'Google US English', lang: 'en-US', default: true }];
    },
  };

  const ctrl = createVoiceAnswerController({
    synth: blockedSynth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    fetchTtsAudio: async (text) => {
      fetchedTexts.push(text);
      return {
        audioBase64: 'UklGRg==',
        mimeType: 'audio/wav',
        voice: 'Kore',
      };
    },
    createTtsPlayer: (params) => {
      let resolveFinish!: (v: 'completed' | 'blocked' | 'cancelled') => void;
      const finished = new Promise<'completed' | 'blocked' | 'cancelled'>((res) => {
        resolveFinish = res;
      });
      const rec = {
        resolveFinish,
        paused: false,
        stopped: false,
        speed: params.speed,
        volume: params.volume,
        muted: params.muted,
      };
      playedHandles.push(rec);
      params.onStart?.();
      return {
        finished,
        pause: () => {
          rec.paused = true;
        },
        resume: () => {
          rec.paused = false;
        },
        stop: () => {
          rec.stopped = true;
          resolveFinish('cancelled');
        },
        setSpeed: (rate) => {
          rec.speed = rate;
        },
        setVolume: (vol, muted) => {
          rec.volume = vol;
          rec.muted = muted;
        },
      };
    },
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  const outcome = ctrl.speakPracticeAnswer(makeSampleResult(), {
    trigger: 'auto',
    submissionKey: 'tts-first-q1',
  });
  assert.equal(outcome.started, true);

  // Allow async TTS fetch promise chain to resolve and begin playing segment 0
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(fetchedTexts, ['Option B.', 'Mitochondria.']);
  assert.equal(ctrl.getState().engine, 'gemini-tts');
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().errorMessage, null);
  assert.equal(playedHandles.length, 1);

  // Live speed / volume updates during Gemini TTS playback
  ctrl.setSpeed(1.25);
  ctrl.setVolume(0.6);
  assert.equal(playedHandles[0].speed, 1.25);
  assert.equal(playedHandles[0].volume, 0.6);

  // Complete segment 0 -> automatically advances to segment 1
  playedHandles[0].resolveFinish('completed');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(playedHandles.length, 2);

  // Complete segment 1 -> finishes cleanly without ever showing a Play Audio prompt
  playedHandles[1].resolveFinish('completed');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getState().status, 'completed');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('explicit unlock() without event flushes blocked Q1 playback and sets unlocked=true immediately', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const blockedFirstSynth: SpeechSynthesisLike = {
    speaking: false,
    paused: false,
    pending: false,
    speak(u) {
      spoken.push(u);
      if (spoken.length === 1) {
        u.onerror?.({ error: 'not-allowed' });
      } else {
        u.onstart?.({});
      }
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices() {
      return [{ name: 'Samantha', lang: 'en-US', default: true, localService: true }];
    },
  };

  const ctrl = createVoiceAnswerController({
    synth: blockedFirstSynth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
    cancelSettleMs: 0,
    startWatchdogMs: 0,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'q1-blocked' });
  assert.equal(ctrl.getState().status, 'blocked');
  assert.equal(ctrl.getState().unlocked, false);

  // Clicking "Allow Audio" / "Resume Audio" calls unlock() with no event argument
  ctrl.unlock();
  assert.equal(ctrl.getState().unlocked, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(spoken.length, 2);
});

test('TTS 429 quota failure triggers cooldown so subsequent questions avoid repeated hanging TTS requests', async () => {
  let ttsCalls = 0;
  const ctrl = createVoiceAnswerController({
    synth: {
      speaking: false,
      paused: false,
      pending: false,
      speak(u) {
        u.onerror?.({ error: 'not-allowed' });
      },
      cancel() {},
      pause() {},
      resume() {},
      getVoices() {
        return [{ name: 'Samantha', lang: 'en-US', default: true, localService: true }];
      },
    },
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    fetchTtsAudio: async () => {
      ttsCalls += 1;
      const err = new Error('429 Voice synthesis quota exceeded') as Error & { status?: number };
      err.status = 429;
      throw err;
    },
    createTtsPlayer: () => {
      throw new Error('Should not create player when TTS fetch fails');
    },
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), {
    trigger: 'auto',
    submissionKey: 'quota-q1',
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ttsCalls, 1);
  assert.equal(ctrl.getState().status, 'blocked');

  const q2 = makeSampleResult({
    id: 'q2-quota',
    fingerprint: 'fp-q2-quota',
    question: '2. Which planet is known as the Red Planet?',
    correctOption: 'D',
    answer: 'Mars',
  });
  ctrl.speakPracticeAnswer(q2, {
    trigger: 'auto',
    submissionKey: 'quota-q2',
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ttsCalls, 1);
  assert.equal(ctrl.getState().status, 'blocked');
});

test('watchdog recovers wedged synth.speaking=true without onstart when cloud TTS is on cooldown', async () => {
  let cancelCalls = 0;
  let speakCalls = 0;
  const timers: Array<() => void> = [];

  const ctrl = createVoiceAnswerController({
    synth: {
      speaking: true,
      paused: false,
      pending: false,
      speak(u) {
        speakCalls += 1;
        // Simulate wedged mobile TTS: never calls u.onstart or u.onend
        void u;
      },
      cancel() {
        cancelCalls += 1;
      },
      pause() {},
      resume() {},
      getVoices() {
        return [{ name: 'Samantha', lang: 'en-US', default: true, localService: true }];
      },
    },
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    fetchTtsAudio: async () => {
      const err = new Error('429 Voice synthesis quota exceeded') as Error & { status?: number };
      err.status = 429;
      throw err;
    },
    createTtsPlayer: () => {
      throw new Error('Should not play when TTS is 429');
    },
    storage: null,
    startWatchdogMs: 50,
    cancelSettleMs: 0,
    setTimeoutFn: ((fn: () => void) => {
      timers.push(fn);
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'q-wedge', fingerprint: 'fp-wedge' }), {
    trigger: 'auto',
    submissionKey: 'wedge-q1',
  });

  // Drain initial + grace watchdog timers
  for (let i = 0; i < 12 && timers.length > 0; i += 1) {
    const next = timers.shift();
    next?.();
    await new Promise((r) => setTimeout(r, 5));
  }

  assert.ok(cancelCalls >= 1, 'should flush wedged speech queue via synth.cancel()');
  assert.ok(speakCalls >= 1);
  assert.notEqual(
    ctrl.getState().status,
    'playing',
    'must not remain falsely stuck on playing when onstart never fired'
  );
  assert.equal(ctrl.getState().status, 'blocked');
});




