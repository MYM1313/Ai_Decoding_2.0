import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCameraInitializationError,
  normalizeCameraPermissionState,
  queryCameraPermissionStatus,
  resolveCameraStartingCopy,
  shouldRequestNewCameraStream,
  type NavigatorPermissionLike,
} from './cameraPermission';

test('normalizeCameraPermissionState maps standard states cleanly', () => {
  assert.equal(normalizeCameraPermissionState('granted'), 'granted');
  assert.equal(normalizeCameraPermissionState('denied'), 'denied');
  assert.equal(normalizeCameraPermissionState('prompt'), 'prompt');
  assert.equal(normalizeCameraPermissionState('unexpected'), 'unsupported');
  assert.equal(normalizeCameraPermissionState(undefined), 'unsupported');
});

test('queryCameraPermissionStatus resolves permission state safely without throwing', async () => {
  const grantedNav: NavigatorPermissionLike = {
    permissions: {
      query: async () => ({ state: 'granted' }),
    },
  };
  const resGranted = await queryCameraPermissionStatus(grantedNav);
  assert.equal(resGranted.state, 'granted');
  assert.ok(resGranted.statusObj);

  const throwingNav: NavigatorPermissionLike = {
    permissions: {
      query: async () => {
        throw new Error('Camera permission descriptor unsupported');
      },
    },
  };
  const resUnsupported = await queryCameraPermissionStatus(throwingNav);
  assert.equal(resUnsupported.state, 'unsupported');
  assert.equal(resUnsupported.statusObj, null);
});

test('shouldRequestNewCameraStream never re-requests permission once granted and matching live track is active', () => {
  assert.equal(
    shouldRequestNewCameraStream({
      hasLiveStreamTrack: true,
      permissionState: 'granted',
      permissionGrantedInSession: true,
      currentDeviceId: 'rear-1',
      targetDeviceId: 'rear-1',
      currentFacing: 'environment',
      targetFacing: 'environment',
    }),
    false
  );

  // Switching device explicitly still requests the chosen lens
  assert.equal(
    shouldRequestNewCameraStream({
      hasLiveStreamTrack: true,
      permissionState: 'granted',
      permissionGrantedInSession: true,
      currentDeviceId: 'rear-1',
      targetDeviceId: 'front-2',
      currentFacing: 'environment',
      targetFacing: 'user',
    }),
    true
  );

  // Inactive / stopped stream must re-acquire
  assert.equal(
    shouldRequestNewCameraStream({
      hasLiveStreamTrack: false,
      permissionState: 'granted',
      permissionGrantedInSession: true,
      currentDeviceId: 'rear-1',
      targetDeviceId: 'rear-1',
      currentFacing: 'environment',
      targetFacing: 'environment',
    }),
    true
  );
});

test('resolveCameraStartingCopy opens directly when already granted and requests immediately when prompt', () => {
  const grantedCopy = resolveCameraStartingCopy('granted', false);
  assert.match(grantedCopy.title, /Opening Camera/i);
  assert.match(grantedCopy.subtitle, /already granted/i);

  const promptCopy = resolveCameraStartingCopy('prompt', false);
  assert.match(promptCopy.title, /Requesting Camera Access/i);
  assert.match(promptCopy.subtitle, /prompt/i);
});

test('classifyCameraInitializationError provides actionable browser settings guidance for denied desktop and mobile browsers', () => {
  const desktopDenied = classifyCameraInitializationError(
    { name: 'NotAllowedError', message: 'Permission denied' },
    { isSecureContext: true, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/128.0' }
  );
  assert.equal(desktopDenied.state, 'permission-denied');
  assert.match(desktopDenied.message, /browser settings/i);
  assert.ok(desktopDenied.settingsSteps.some((s) => /address bar/i.test(s)));
  assert.ok(desktopDenied.settingsSteps.some((s) => /Allow/i.test(s)));

  const mobileDenied = classifyCameraInitializationError(
    { name: 'PermissionDeniedError' },
    { isSecureContext: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }
  );
  assert.equal(mobileDenied.state, 'permission-denied');
  assert.ok(mobileDenied.settingsSteps.some((s) => /mobile|Settings/i.test(s)));

  const missingCam = classifyCameraInitializationError({ name: 'NotFoundError' });
  assert.equal(missingCam.state, 'unavailable');
  assert.match(missingCam.title, /No Camera Found/i);

  const busyCam = classifyCameraInitializationError({ name: 'NotReadableError' });
  assert.equal(busyCam.state, 'in-use');
  assert.match(busyCam.title, /Camera Busy/i);

  const insecure = classifyCameraInitializationError(
    { name: 'SecurityError' },
    { isSecureContext: false }
  );
  assert.equal(insecure.state, 'unsupported');
  assert.match(insecure.message, /HTTPS/i);
});

test('shouldAutoOpenScannerOnBoot opens camera immediately on root and scanner while preserving secondary routes', async () => {
  const { shouldAutoOpenScannerOnBoot } = await import('./cameraPermission');
  assert.equal(shouldAutoOpenScannerOnBoot('home'), true);
  assert.equal(shouldAutoOpenScannerOnBoot('scanner'), true);
  assert.equal(shouldAutoOpenScannerOnBoot('companion'), false);
  assert.equal(shouldAutoOpenScannerOnBoot('history'), false);
  assert.equal(shouldAutoOpenScannerOnBoot('settings'), false);
});

test('shouldShowForcePermissionPopup keeps popup open while blocked or ungranted and hides once granted or unavailable', async () => {
  const { shouldShowForcePermissionPopup } = await import('./cameraPermission');

  // Blocked permission stays open persistently
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'permission-denied',
      permissionState: 'denied',
      permissionGrantedInSession: false,
      permissionHint: 'denied',
    }),
    true
  );

  // Starting with ungranted prompt shows popup immediately alongside browser prompt
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'starting',
      permissionState: 'prompt',
      permissionGrantedInSession: false,
      permissionHint: null,
    }),
    true
  );

  // Refresh after prior grant opens camera directly without flashing popup
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'starting',
      permissionState: 'prompt',
      permissionGrantedInSession: false,
      permissionHint: 'granted',
    }),
    false
  );

  // Once active or granted, popup hides immediately
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'active',
      permissionState: 'granted',
      permissionGrantedInSession: true,
      permissionHint: 'granted',
    }),
    false
  );

  // Missing camera hardware / insecure HTTP do not loop permission popup
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'unavailable',
      permissionState: 'prompt',
      permissionGrantedInSession: false,
      permissionHint: null,
    }),
    false
  );
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'unsupported',
      permissionState: 'unsupported',
      permissionGrantedInSession: false,
      permissionHint: null,
    }),
    false
  );
});

test('computeNextPermissionRetryDelayMs scales smoothly and stays bounded', async () => {
  const { computeNextPermissionRetryDelayMs } = await import('./cameraPermission');
  assert.equal(computeNextPermissionRetryDelayMs(0), 1800);
  assert.equal(computeNextPermissionRetryDelayMs(1), 2500);
  assert.equal(computeNextPermissionRetryDelayMs(2), 3500);
  assert.equal(computeNextPermissionRetryDelayMs(10), 5000);
});

test('readCameraPermissionHint and saveCameraPermissionHint persist valid states safely', async () => {
  const {
    CAMERA_PERMISSION_HINT_STORAGE_KEY,
    readCameraPermissionHint,
    saveCameraPermissionHint,
  } = await import('./cameraPermission');
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
  assert.equal(readCameraPermissionHint(mockStorage), null);
  saveCameraPermissionHint('granted', mockStorage);
  assert.equal(map.get(CAMERA_PERMISSION_HINT_STORAGE_KEY), 'granted');
  assert.equal(readCameraPermissionHint(mockStorage), 'granted');

  saveCameraPermissionHint('denied', mockStorage);
  assert.equal(readCameraPermissionHint(mockStorage), 'denied');

  // Unsupported is ignored rather than overwriting valid state
  saveCameraPermissionHint('unsupported', mockStorage);
  assert.equal(readCameraPermissionHint(mockStorage), 'denied');

  // Corrupted storage value returns null safely
  map.set(CAMERA_PERMISSION_HINT_STORAGE_KEY, 'corrupt');
  assert.equal(readCameraPermissionHint(mockStorage), null);
});

test('isEmbeddedInIframe and detectBrowserPermissionProfile classify browser environments accurately', async () => {
  const {
    detectBrowserPermissionProfile,
    getCameraPermissionResetSteps,
    isEmbeddedInIframe,
    isInstantPermissionSuppression,
  } = await import('./cameraPermission');

  const topObj = {};
  assert.equal(isEmbeddedInIframe({ self: topObj, top: topObj }), false);
  assert.equal(isEmbeddedInIframe({ self: {}, top: {} }), true);

  assert.equal(
    detectBrowserPermissionProfile({ isEmbedded: true, userAgent: 'Mozilla/5.0 Chrome/128' }),
    'iframe'
  );
  assert.equal(
    detectBrowserPermissionProfile({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1' }),
    'ios-safari'
  );
  assert.equal(
    detectBrowserPermissionProfile({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) CriOS/128' }),
    'ios-chrome'
  );
  assert.equal(
    detectBrowserPermissionProfile({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/128.0' }),
    'android-chrome'
  );
  assert.equal(
    detectBrowserPermissionProfile({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/130.0' }),
    'desktop-firefox'
  );
  assert.equal(
    detectBrowserPermissionProfile({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1' }),
    'desktop-safari'
  );
  assert.equal(
    detectBrowserPermissionProfile({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/128.0' }),
    'desktop-chrome'
  );

  const iframeGuide = getCameraPermissionResetSteps('iframe');
  assert.match(iframeGuide.heading, /Embedded Preview/i);
  assert.ok(iframeGuide.steps.some((s) => /Full Tab/i.test(s)));

  const androidGuide = getCameraPermissionResetSteps('android-chrome');
  assert.match(androidGuide.heading, /Android Chrome/i);
  assert.ok(androidGuide.steps.some((s) => /Allow/i.test(s)));

  assert.equal(isInstantPermissionSuppression(12), true);
  assert.equal(isInstantPermissionSuppression(299), true);
  assert.equal(isInstantPermissionSuppression(350), false);
  assert.equal(isInstantPermissionSuppression(1200), false);
});

test('shouldShowForcePermissionPopup respects dismissedInSession and suppresses flash during initial Permissions API check', async () => {
  const {
    computeTransientCameraRetryDelayMs,
    shouldRetryTransientCameraError,
    shouldShowForcePermissionPopup,
  } = await import('./cameraPermission');
  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'permission-denied',
      permissionState: 'denied',
      permissionGrantedInSession: false,
      dismissedInSession: true,
    }),
    false
  );

  assert.equal(
    shouldShowForcePermissionPopup({
      autoStartCamera: true,
      cameraState: 'starting',
      permissionState: 'prompt',
      permissionGrantedInSession: false,
      isPermissionCheckingInitial: true,
    }),
    false
  );

  assert.equal(
    shouldRetryTransientCameraError({
      errorState: 'in-use',
      retryCount: 0,
      permissionState: 'granted',
    }),
    true
  );
  assert.equal(
    shouldRetryTransientCameraError({
      errorState: 'in-use',
      retryCount: 2,
      permissionState: 'granted',
    }),
    false
  );
  assert.equal(
    shouldRetryTransientCameraError({
      errorState: 'permission-denied',
      retryCount: 0,
      permissionState: 'denied',
    }),
    false
  );
  assert.equal(computeTransientCameraRetryDelayMs(0), 350);
  assert.equal(computeTransientCameraRetryDelayMs(1), 700);
});


