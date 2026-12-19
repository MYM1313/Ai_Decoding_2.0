export type AudioPermissionPref = 'granted' | 'dismissed';

export type AudioContextStateLike =
  | 'running'
  | 'suspended'
  | 'interrupted'
  | 'closed'
  | 'unknown';

export type AutoplayPolicyLike =
  | 'allowed'
  | 'allowed-muted'
  | 'disallowed'
  | 'unknown';

export type AudioGateMode = 'none' | 'modal' | 'refresh-banner';

export const AUDIO_PERMISSION_PREF_STORAGE_KEY = 'study_audio_permission_pref_v1';

export function readAudioPermissionPref(
  storage?: Pick<Storage, 'getItem'> | null
): AudioPermissionPref | null {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== 'undefined'
          ? localStorage
          : null;
    if (!target) return null;
    const raw = target.getItem(AUDIO_PERMISSION_PREF_STORAGE_KEY);
    if (raw === 'granted' || raw === 'dismissed') {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveAudioPermissionPref(
  pref: AudioPermissionPref,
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
    target.setItem(AUDIO_PERMISSION_PREF_STORAGE_KEY, pref);
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export interface ResolveAudioGateParams {
  supported: boolean;
  cameraResolved: boolean;
  cameraGateOpen: boolean;
  audioUnlockedInSession: boolean;
  hasUserActivation: boolean;
  audioContextState: AudioContextStateLike;
  autoplayPolicy?: AutoplayPolicyLike;
  persistedPref: AudioPermissionPref | null;
  dismissedInSession: boolean;
}

/**
 * Decides whether the scanner needs an upfront audio interaction modal,
 * a lightweight post-refresh resume strip, or nothing at all (already permitted).
 */
export function resolveAudioGateMode(params: ResolveAudioGateParams): AudioGateMode {
  if (!params.supported) {
    return 'none';
  }
  if (!params.cameraResolved || params.cameraGateOpen) {
    return 'none';
  }
  if (params.dismissedInSession || params.audioUnlockedInSession) {
    return 'none';
  }
  if (params.audioContextState === 'running' || params.autoplayPolicy === 'allowed') {
    return 'none';
  }
  if (params.hasUserActivation && params.audioContextState !== 'suspended') {
    return 'none';
  }

  // Browser currently suspends or disallows unclicked audio until a page interaction.
  if (params.persistedPref === 'granted') {
    return 'refresh-banner';
  }
  return 'modal';
}

export function readBrowserAutoplayPolicy(
  nav: { getAutoplayPolicy?: (type: string) => string } | undefined = typeof navigator !==
  'undefined'
    ? (navigator as unknown as { getAutoplayPolicy?: (type: string) => string })
    : undefined
): AutoplayPolicyLike {
  try {
    if (nav && typeof nav.getAutoplayPolicy === 'function') {
      const policy = nav.getAutoplayPolicy('audiocontext');
      if (policy === 'allowed' || policy === 'allowed-muted' || policy === 'disallowed') {
        return policy;
      }
    }
  } catch {
    // API unsupported
  }
  return 'unknown';
}

export function readUserHasBeenActive(
  nav: { userActivation?: { hasBeenActive?: boolean } } | undefined = typeof navigator !==
  'undefined'
    ? (navigator as unknown as { userActivation?: { hasBeenActive?: boolean } })
    : undefined
): boolean {
  try {
    return Boolean(nav?.userActivation?.hasBeenActive);
  } catch {
    return false;
  }
}
