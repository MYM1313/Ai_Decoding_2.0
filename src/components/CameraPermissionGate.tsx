import {
  AlertCircle,
  Camera,
  ExternalLink,
  Lock,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Upload,
} from 'lucide-react';
import {
  detectBrowserPermissionProfile,
  getCameraPermissionResetSteps,
} from '../services/vision/cameraPermission';

interface CameraPermissionGateProps {
  open: boolean;
  isDenied: boolean;
  isRequesting: boolean;
  attemptCount: number;
  pulseKey: number;
  popupSuppressed?: boolean;
  isEmbeddedIframe?: boolean;
  lastCheckText?: string | null;
  errorMessage?: string;
  onAllowCamera: () => void;
  onUploadImage?: () => void;
  onDismissForNow?: () => void;
}

/**
 * Camera permission popup shown immediately on startup and while camera permission is blocked.
 * Never traps the user: if the browser permanently suppresses the native prompt or runs inside
 * a restricted iframe, it explains why, provides exact device-specific unlock steps, links out
 * to a full browser tab, and offers image upload recovery.
 */
export function CameraPermissionGate({
  open,
  isDenied,
  isRequesting,
  attemptCount,
  pulseKey,
  popupSuppressed = false,
  isEmbeddedIframe = false,
  lastCheckText = null,
  errorMessage,
  onAllowCamera,
  onUploadImage,
  onDismissForNow,
}: CameraPermissionGateProps) {
  if (!open) {
    return null;
  }

  const profile = detectBrowserPermissionProfile({ isEmbedded: isEmbeddedIframe });
  const guide = getCameraPermissionResetSteps(profile);
  const isMobileGuide =
    profile === 'ios-safari' || profile === 'ios-chrome' || profile === 'android-chrome';
  const currentUrl =
    typeof window !== 'undefined' ? window.location.href : '/';

  const title = isDenied
    ? 'Camera Permission Blocked'
    : 'Allow Camera to Start';

  const subtitle = isDenied
    ? popupSuppressed
      ? 'Your browser blocked the camera popup, so Retry Camera cannot reopen it automatically. Enable Camera below, then tap Retry Camera.'
      : errorMessage ||
        'Camera access is blocked right now. Enable Camera for this site in your browser settings, then tap Retry Camera.'
    : 'Tap Allow in your browser prompt so the live camera opens right away and stays ready whenever you refresh.';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="camera-permission-gate-title"
      aria-describedby="camera-permission-gate-desc"
      data-testid="camera-permission-gate"
      data-permission-blocked={isDenied ? 'true' : 'false'}
      data-popup-suppressed={popupSuppressed ? 'true' : 'false'}
      data-embedded-iframe={isEmbeddedIframe ? 'true' : 'false'}
      data-attempt-count={attemptCount}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 overflow-y-auto"
    >
      <div
        key={pulseKey}
        className={`w-full max-w-md rounded-2xl border bg-white p-5 sm:p-6 shadow-2xl space-y-4 text-center my-auto transition-all ${
          isDenied
            ? 'border-rose-300 ring-2 ring-rose-500/20'
            : 'border-[#6D5DFB]/30 ring-2 ring-[#6D5DFB]/15'
        }`}
      >
        <div
          className={`mx-auto w-14 h-14 rounded-2xl flex items-center justify-center ${
            isDenied
              ? 'bg-rose-50 border border-rose-200 text-rose-600'
              : 'bg-[#6D5DFB]/10 border border-[#6D5DFB]/25 text-[#6D5DFB]'
          }`}
        >
          {isDenied ? (
            <ShieldAlert className="w-7 h-7" aria-hidden="true" />
          ) : isRequesting ? (
            <RefreshCw className="w-7 h-7 animate-spin" aria-hidden="true" />
          ) : (
            <Camera className="w-7 h-7" aria-hidden="true" />
          )}
        </div>

        <div className="space-y-1.5">
          <h2
            id="camera-permission-gate-title"
            className="text-lg font-semibold tracking-tight text-[#171717]"
          >
            {title}
          </h2>
          <p
            id="camera-permission-gate-desc"
            className="text-sm text-[#52525B] leading-relaxed"
          >
            {subtitle}
          </p>
        </div>

        {isDenied && popupSuppressed && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 flex items-start gap-2 text-left leading-snug"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" aria-hidden="true" />
            <span>
              <strong>Why no popup appeared:</strong> browsers stop showing the Allow popup after a site is blocked. Change Camera to <strong>Allow</strong> in settings first, and the camera will open automatically.
            </span>
          </div>
        )}

        {isDenied && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-left space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-900">
              {isMobileGuide ? (
                <Smartphone className="w-4 h-4 shrink-0 text-amber-700" aria-hidden="true" />
              ) : (
                <Lock className="w-4 h-4 shrink-0 text-amber-700" aria-hidden="true" />
              )}
              <span>{guide.heading}</span>
            </div>
            <ol className="text-xs text-amber-950/90 space-y-1.5 list-decimal list-inside leading-snug">
              {guide.steps.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ol>
          </div>
        )}

        <div className="space-y-2.5">
          {isDenied && isEmbeddedIframe && (
            <a
              href={currentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-sm font-semibold transition-colors shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB] focus-visible:ring-offset-2"
            >
              <ExternalLink className="w-4 h-4" aria-hidden="true" />
              <span>Open Scanner in Full Tab</span>
            </a>
          )}

          <button
            type="button"
            onClick={onAllowCamera}
            disabled={isRequesting && !isDenied}
            className={`w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl text-sm font-semibold transition-colors shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:opacity-70 ${
              isDenied
                ? isEmbeddedIframe
                  ? 'border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-700 focus-visible:ring-rose-500'
                  : 'bg-rose-600 hover:bg-rose-700 text-white focus-visible:ring-rose-500'
                : 'bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white focus-visible:ring-[#6D5DFB]'
            }`}
          >
            {isRequesting ? (
              <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : (
              <Camera className="w-4 h-4" aria-hidden="true" />
            )}
            <span>
              {isRequesting && isDenied
                ? 'Checking Camera...'
                : isDenied
                  ? 'Retry Camera'
                  : 'Allow Camera Access'}
            </span>
          </button>

          {isDenied && (onUploadImage || onDismissForNow) && (
            <div className="flex flex-col sm:flex-row gap-2 pt-0.5">
              {onUploadImage && (
                <button
                  type="button"
                  onClick={onUploadImage}
                  className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors"
                >
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Scan Image File</span>
                </button>
              )}
              {onDismissForNow && (
                <button
                  type="button"
                  onClick={onDismissForNow}
                  className="flex-1 min-h-[44px] inline-flex items-center justify-center px-3 py-2 rounded-xl border border-transparent hover:bg-[#F7F8FA] text-[#52525B] text-xs font-medium transition-colors"
                >
                  Continue without camera
                </button>
              )}
            </div>
          )}
        </div>

        <p aria-live="polite" className="text-xs text-[#737373] font-medium">
          {isDenied
            ? lastCheckText ||
              'Waiting for permission — once you switch Camera to Allow, it opens automatically.'
            : 'Waiting for camera permission prompt...'}
        </p>
      </div>
    </div>
  );
}
