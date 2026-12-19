export type CameraPermissionState = 'granted' | 'denied' | 'prompt' | 'unsupported';

export type CameraInitErrorState =
  | 'permission-denied'
  | 'unavailable'
  | 'in-use'
  | 'unsupported';

export interface CameraErrorResolution {
  state: CameraInitErrorState;
  title: string;
  message: string;
  settingsSteps: string[];
}

export interface PermissionStatusLike {
  state?: string;
  onchange?: ((this: unknown, ev: unknown) => void) | null;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

export interface NavigatorPermissionLike {
  permissions?: {
    query?: (descriptor: { name: PermissionName }) => Promise<PermissionStatusLike>;
  };
  mediaDevices?: {
    getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  };
  userAgent?: string;
}

export function normalizeCameraPermissionState(raw: string | undefined): CameraPermissionState {
  if (raw === 'granted' || raw === 'denied' || raw === 'prompt') {
    return raw;
  }
  return 'unsupported';
}

/**
 * Safely queries browser camera permission status without throwing or blocking getUserMedia.
 */
export async function queryCameraPermissionStatus(
  nav: NavigatorPermissionLike | undefined = typeof navigator !== 'undefined'
    ? (navigator as unknown as NavigatorPermissionLike)
    : undefined
): Promise<{ state: CameraPermissionState; statusObj: PermissionStatusLike | null }> {
  try {
    if (!nav?.permissions || typeof nav.permissions.query !== 'function') {
      return { state: 'unsupported', statusObj: null };
    }
    const statusObj = await nav.permissions.query({ name: 'camera' as PermissionName });
    return {
      state: normalizeCameraPermissionState(statusObj?.state),
      statusObj: statusObj ?? null,
    };
  } catch {
    return { state: 'unsupported', statusObj: null };
  }
}

/**
 * Determines whether a new getUserMedia acquisition is actually needed, avoiding
 * repeated camera permission prompts once permission is already granted and a live matching stream exists.
 */
export function shouldRequestNewCameraStream(params: {
  hasLiveStreamTrack: boolean;
  permissionState: CameraPermissionState;
  permissionGrantedInSession: boolean;
  currentDeviceId: string | null;
  targetDeviceId: string | null;
  currentFacing: 'environment' | 'user';
  targetFacing: 'environment' | 'user';
  forceRestart?: boolean;
}): boolean {
  if (params.forceRestart) {
    return true;
  }
  if (!params.hasLiveStreamTrack) {
    return true;
  }
  const sameDevice =
    params.targetDeviceId === null
      ? params.currentFacing === params.targetFacing
      : params.targetDeviceId === params.currentDeviceId;
  if (
    sameDevice &&
    (params.permissionState === 'granted' || params.permissionGrantedInSession)
  ) {
    return false;
  }
  return !sameDevice;
}

/**
 * Produces accurate starting copy so browsers where camera permission was already granted
 * open directly without displaying prompt-waiting instructions.
 */
export function resolveCameraStartingCopy(
  permissionState: CameraPermissionState,
  permissionGrantedInSession: boolean
): { title: string; subtitle: string; statusDetail: string } {
  if (permissionState === 'granted' || permissionGrantedInSession) {
    return {
      title: 'Opening Camera',
      subtitle: 'Permission already granted — starting live scanner directly.',
      statusDetail: 'Opening live camera directly...',
    };
  }
  return {
    title: 'Requesting Camera Access',
    subtitle: 'Allow camera access in the browser prompt to begin scanning immediately.',
    statusDetail: 'Requesting camera permission...',
  };
}

export function isMobileUserAgent(userAgent?: string): boolean {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

/**
 * Classifies MediaDevices / OS camera errors into clear, actionable guidance.
 */
export function classifyCameraInitializationError(
  err: unknown,
  options?: { isSecureContext?: boolean; userAgent?: string }
): CameraErrorResolution {
  const secure =
    options?.isSecureContext ??
    (typeof window !== 'undefined' ? window.isSecureContext !== false : true);
  const mobile = isMobileUserAgent(options?.userAgent);
  const domErr = err as { name?: string; message?: string } | undefined;
  const errName = domErr?.name ?? '';
  const errMsg = domErr?.message ?? '';

  if (
    errName === 'NotAllowedError' ||
    errName === 'PermissionDeniedError' ||
    errName === 'PermissionDismissedError'
  ) {
    return {
      state: 'permission-denied',
      title: 'Camera Permission Blocked',
      message: mobile
        ? 'Camera access is blocked. Enable Camera permission for this site in your mobile browser and device settings, then tap Retry Camera.'
        : 'Camera access was denied. Enable Camera permission for this site in your browser settings, then tap Retry Camera.',
      settingsSteps: mobile
        ? [
            'Tap the lock or page-settings icon in the address bar and set Camera to Allow.',
            'If still blocked, open device Settings > Apps (or Safari/Chrome) > Camera and allow browser access.',
            'Return here and tap Retry Camera (or scan an image file below).',
          ]
        : [
            'Click the lock or site-controls icon to the left of the address bar.',
            'Find Camera, switch it from Block/Ask to Allow, and reload or tap Retry Camera.',
            'On macOS/Windows, ensure OS Privacy Settings also allow camera access for this browser.',
          ],
    };
  }

  if (errName === 'SecurityError' || !secure) {
    return {
      state: 'unsupported',
      title: 'Secure Connection Required',
      message: !secure
        ? 'Live camera access requires a secure HTTPS connection (or localhost). Open the HTTPS URL or scan an image file below.'
        : 'Browser security policy blocked live camera access in this frame. Open in a top-level HTTPS tab or upload an image file below.',
      settingsSteps: [
        'Open this scanner over HTTPS rather than plain HTTP.',
        'If embedded inside a restricted frame, open the scanner directly in its own browser tab.',
      ],
    };
  }

  if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
    return {
      state: 'unavailable',
      title: 'No Camera Found',
      message:
        'No usable camera was detected on this device or browser profile. Connect/enable a camera or upload a study image below.',
      settingsSteps: [
        'Verify your webcam or rear phone camera is connected and not disabled at the OS level.',
        'Use Scan Image File below if this device does not have an attached camera.',
      ],
    };
  }

  if (errName === 'NotReadableError' || errName === 'TrackStartError' || errName === 'AbortError') {
    return {
      state: 'in-use',
      title: 'Camera Busy or Interrupted',
      message:
        'The camera is currently in use by another app or browser tab, or failed to initialize hardware.',
      settingsSteps: [
        'Close other video calls, camera apps, or browser tabs using the camera.',
        'Tap Retry Camera once the camera is free.',
      ],
    };
  }

  if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
    return {
      state: 'unavailable',
      title: 'Camera Mode Unsupported',
      message:
        'This camera did not accept the requested lens or resolution constraints. Tap Retry Camera or upload an image file below.',
      settingsSteps: [
        'Tap Retry Camera to open using your device’s default camera lens.',
      ],
    };
  }

  return {
    state: 'unavailable',
    title: 'Camera Unavailable',
    message:
      errMsg ||
      'Unable to initialize live camera access in this browser. You can retry camera initialization or upload a practice image below.',
    settingsSteps: [
      'Check browser site permissions and confirm no other app is locking the camera.',
    ],
  };
}

export const CAMERA_PERMISSION_HINT_STORAGE_KEY = 'study_camera_permission_hint_v1';

/**
 * Persists the last known camera permission state locally so page refreshes
 * know immediately whether to open directly without flashing prompt copy.
 */
export function saveCameraPermissionHint(
  state: CameraPermissionState,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== 'undefined'
          ? localStorage
          : null;
    if (!target) return;
    if (state === 'granted' || state === 'denied' || state === 'prompt') {
      target.setItem(CAMERA_PERMISSION_HINT_STORAGE_KEY, state);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/**
 * Reads the persisted camera permission hint from localStorage safely.
 */
export function readCameraPermissionHint(
  storage?: Pick<Storage, 'getItem'> | null
): CameraPermissionState | null {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== 'undefined'
          ? localStorage
          : null;
    if (!target) return null;
    const raw = target.getItem(CAMERA_PERMISSION_HINT_STORAGE_KEY);
    if (raw === 'granted' || raw === 'denied' || raw === 'prompt') {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

export type BrowserPermissionProfile =
  | 'iframe'
  | 'ios-safari'
  | 'ios-chrome'
  | 'android-chrome'
  | 'desktop-firefox'
  | 'desktop-safari'
  | 'desktop-chrome';

/**
 * Safely checks whether the app is currently rendered inside an embedded iframe.
 * Many browsers block or hide native camera permission prompts inside cross-origin frames.
 */
export function isEmbeddedInIframe(win?: { self?: unknown; top?: unknown } | null): boolean {
  try {
    const target =
      win !== undefined ? win : typeof window !== 'undefined' ? window : null;
    if (!target) return false;
    return target.self !== target.top;
  } catch {
    // Accessing window.top throws SecurityError on cross-origin iframes -> definitely embedded
    return true;
  }
}

/**
 * Classifies the current browser/device context to display exact camera unlock steps.
 */
export function detectBrowserPermissionProfile(options?: {
  userAgent?: string;
  isEmbedded?: boolean;
}): BrowserPermissionProfile {
  if (options?.isEmbedded) {
    return 'iframe';
  }
  const ua =
    options?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  if (isIOS) {
    if (/CriOS/i.test(ua)) return 'ios-chrome';
    return 'ios-safari';
  }
  if (/Android/i.test(ua)) {
    return 'android-chrome';
  }
  if (/Firefox/i.test(ua)) {
    return 'desktop-firefox';
  }
  if (/Safari/i.test(ua) && !/Chrome|Chromium|Edg/i.test(ua)) {
    return 'desktop-safari';
  }
  return 'desktop-chrome';
}

/**
 * Returns clear, exact instructions for re-enabling camera permission after a browser blocks it.
 */
export function getCameraPermissionResetSteps(profile: BrowserPermissionProfile): {
  heading: string;
  steps: string[];
} {
  switch (profile) {
    case 'iframe':
      return {
        heading: 'Embedded Preview May Block Camera Prompts',
        steps: [
          'Tap "Open in Full Tab" below so the scanner opens on its own address bar.',
          'Allow Camera when the browser popup appears in the full tab.',
          'If still blocked there, tap the lock / site-settings icon next to the URL and set Camera to Allow.',
        ],
      };
    case 'ios-safari':
      return {
        heading: 'Enable Camera in iPhone / iPad Safari',
        steps: [
          'Tap the "aA" or Page Settings icon in the Safari address bar.',
          'Tap Website Settings -> Camera -> select Allow.',
          'If still blocked, open iPhone Settings -> Safari -> Camera -> Allow, then return here.',
        ],
      };
    case 'ios-chrome':
      return {
        heading: 'Enable Camera in iPhone Chrome',
        steps: [
          'Open iPhone Settings -> Chrome -> turn ON Camera access.',
          'Return to Chrome and tap the site-settings icon in the address bar if asked.',
          'Tap Retry Camera below — the camera will open immediately.',
        ],
      };
    case 'android-chrome':
      return {
        heading: 'Enable Camera on Android Chrome',
        steps: [
          'Tap the lock or tune icon to the left of the address bar.',
          'Tap Permissions -> Camera -> select Allow (or Reset permission).',
          'If disabled at the phone level, open Settings -> Apps -> Chrome -> Permissions -> Camera -> Allow.',
        ],
      };
    case 'desktop-firefox':
      return {
        heading: 'Enable Camera in Firefox',
        steps: [
          'Click the lock or permissions icon to the left of the address bar.',
          'Find "Use the Camera" and click the X next to Blocked to clear it.',
          'Click Retry Camera below to trigger the browser Allow popup again.',
        ],
      };
    case 'desktop-safari':
      return {
        heading: 'Enable Camera in Safari',
        steps: [
          'In Safari menu bar, open Safari -> Settings for This Website...',
          'Change Camera from Deny to Allow.',
          'Return to this tab — the camera will start automatically.',
        ],
      };
    case 'desktop-chrome':
    default:
      return {
        heading: 'Enable Camera in Browser Settings',
        steps: [
          'Click the lock or site-controls icon to the left of the address bar.',
          'Switch Camera from Block to Allow (or click Reset permission).',
          'On macOS/Windows, ensure System Privacy Settings also allow camera access for this browser.',
        ],
      };
  }
}

/**
 * Returns true when NotAllowedError rejected almost instantaneously after a user tap,
 * which indicates the browser suppressed the native permission prompt automatically.
 */
export function isInstantPermissionSuppression(durationMs: number): boolean {
  return Number.isFinite(durationMs) && durationMs >= 0 && durationMs < 350;
}

/**
 * Site root (`/`) opens directly into the live scanner on startup and refresh
 * so camera permission is requested immediately and active feeds restore automatically.
 * Dedicated secondary routes (`/companion`, `/history`, `/settings`) remain directly accessible.
 */
export function shouldAutoOpenScannerOnBoot(initialView: string): boolean {
  return initialView === 'home' || initialView === 'scanner';
}

/**
 * Determines whether the persistent blocking camera permission popup must remain visible.
 * Stays open while permission is denied/blocked or awaiting user grant, closes automatically
 * once permission is granted (or when no physical camera exists / context is insecure),
 * and yields if the user temporarily chooses to continue without camera / upload an image.
 */
export function shouldShowForcePermissionPopup(params: {
  autoStartCamera: boolean;
  cameraState:
    | 'starting'
    | 'active'
    | 'stopped'
    | 'interrupted'
    | 'permission-denied'
    | 'unavailable'
    | 'in-use'
    | 'unsupported';
  permissionState: CameraPermissionState;
  permissionGrantedInSession: boolean;
  permissionHint?: CameraPermissionState | null;
  dismissedInSession?: boolean;
  isPermissionCheckingInitial?: boolean;
}): boolean {
  if (!params.autoStartCamera || params.dismissedInSession) {
    return false;
  }
  if (
    params.cameraState === 'active' ||
    params.permissionGrantedInSession ||
    params.permissionState === 'granted'
  ) {
    return false;
  }
  if (
    params.cameraState === 'unavailable' ||
    params.cameraState === 'unsupported' ||
    params.cameraState === 'in-use'
  ) {
    return false;
  }
  if (params.cameraState === 'permission-denied' || params.permissionState === 'denied') {
    return true;
  }
  // When returning after permission was previously granted, open directly without flashing a popup.
  if (params.cameraState === 'starting' && params.permissionHint === 'granted') {
    return false;
  }
  // Wait for initial async Permissions API check (~2ms) before deciding to show the startup prompt.
  if (params.cameraState === 'starting' && params.isPermissionCheckingInitial) {
    return false;
  }
  // While waiting on an ungranted prompt on startup, surface the popup immediately alongside the native prompt.
  return params.cameraState === 'starting' && params.permissionState !== 'unsupported';
}

/**
 * Mobile browsers often take 150-500ms after page refresh to release the hardware camera sensor
 * from the previous page. Auto-retry brief NotReadableError/AbortError glitches before failing.
 */
export function shouldRetryTransientCameraError(params: {
  errorState: CameraInitErrorState;
  retryCount: number;
  maxRetries?: number;
  permissionState: CameraPermissionState;
  permissionHint?: CameraPermissionState | null;
}): boolean {
  const maxRetries = params.maxRetries ?? 2;
  if (params.errorState !== 'in-use' || params.retryCount >= maxRetries) {
    return false;
  }
  return (
    params.permissionState === 'granted' ||
    params.permissionHint === 'granted' ||
    params.permissionState === 'prompt'
  );
}

export function computeTransientCameraRetryDelayMs(retryCount: number): number {
  return retryCount <= 0 ? 350 : 700;
}

/**
 * Computes bounded retry delays (in milliseconds) for repeatedly re-checking and
 * re-prompting blocked camera permission without locking up the browser main thread.
 */
export function computeNextPermissionRetryDelayMs(attemptCount: number): number {
  const schedule = [1800, 2500, 3500, 4500, 5000];
  const idx = Math.max(0, Math.min(schedule.length - 1, attemptCount));
  return schedule[idx];
}

