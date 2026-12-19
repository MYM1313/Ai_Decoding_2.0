import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_PERMISSION_PREF_STORAGE_KEY,
  readAudioPermissionPref,
  resolveAudioGateMode,
  saveAudioPermissionPref,
} from './audioPermission';

test('readAudioPermissionPref and saveAudioPermissionPref persist safely', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  assert.equal(readAudioPermissionPref(mockStorage), null);
  saveAudioPermissionPref('granted', mockStorage);
  assert.equal(store.get(AUDIO_PERMISSION_PREF_STORAGE_KEY), 'granted');
  assert.equal(readAudioPermissionPref(mockStorage), 'granted');

  saveAudioPermissionPref('dismissed', mockStorage);
  assert.equal(readAudioPermissionPref(mockStorage), 'dismissed');

  store.set(AUDIO_PERMISSION_PREF_STORAGE_KEY, 'corrupt');
  assert.equal(readAudioPermissionPref(mockStorage), null);
});

test('resolveAudioGateMode waits for camera prompt before showing upfront audio modal', () => {
  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: false,
      cameraGateOpen: true,
      audioUnlockedInSession: false,
      hasUserActivation: false,
      audioContextState: 'suspended',
      autoplayPolicy: 'disallowed',
      persistedPref: null,
      dismissedInSession: false,
    }),
    'none'
  );

  // Even if camera resolved, never overlap an open camera gate
  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: true,
      cameraGateOpen: true,
      audioUnlockedInSession: false,
      hasUserActivation: false,
      audioContextState: 'suspended',
      autoplayPolicy: 'unknown',
      persistedPref: null,
      dismissedInSession: false,
    }),
    'none'
  );
});

test('resolveAudioGateMode shows modal on first visit when browser blocks unclicked audio', () => {
  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: true,
      cameraGateOpen: false,
      audioUnlockedInSession: false,
      hasUserActivation: false,
      audioContextState: 'suspended',
      autoplayPolicy: 'disallowed',
      persistedPref: null,
      dismissedInSession: false,
    }),
    'modal'
  );
});

test('resolveAudioGateMode skips popup completely when browser permits unclicked audio (MEI / desktop / refresh)', () => {
  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: true,
      cameraGateOpen: false,
      audioUnlockedInSession: false,
      hasUserActivation: false,
      audioContextState: 'running',
      autoplayPolicy: 'unknown',
      persistedPref: 'granted',
      dismissedInSession: false,
    }),
    'none'
  );

  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: true,
      cameraGateOpen: false,
      audioUnlockedInSession: false,
      hasUserActivation: false,
      audioContextState: 'unknown',
      autoplayPolicy: 'allowed',
      persistedPref: null,
      dismissedInSession: false,
    }),
    'none'
  );
});

test('resolveAudioGateMode uses non-blocking refresh banner when strict mobile browser resets AudioContext after reload', () => {
  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: true,
      cameraGateOpen: false,
      audioUnlockedInSession: false,
      hasUserActivation: false,
      audioContextState: 'suspended',
      autoplayPolicy: 'disallowed',
      persistedPref: 'granted',
      dismissedInSession: false,
    }),
    'refresh-banner'
  );

  // Disappears immediately once any interaction unlocks audio in session
  assert.equal(
    resolveAudioGateMode({
      supported: true,
      cameraResolved: true,
      cameraGateOpen: false,
      audioUnlockedInSession: true,
      hasUserActivation: true,
      audioContextState: 'running',
      autoplayPolicy: 'disallowed',
      persistedPref: 'granted',
      dismissedInSession: false,
    }),
    'none'
  );
});
