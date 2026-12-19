import { Volume2, X } from 'lucide-react';
import type { AudioGateMode } from '../services/audio/audioPermission';

interface AudioPermissionGateProps {
  mode: AudioGateMode;
  onAllowAudio: () => void;
  onDismiss: () => void;
}

/**
 * Upfront voice-playback interaction prompt shown immediately after camera permission
 * resolves on browsers that block audio before a page tap. Never shown on browsers
 * that already permit automatic audio playback (e.g. desktop / post-MEI / Sound=Allow).
 */
export function AudioPermissionGate({
  mode,
  onAllowAudio,
  onDismiss,
}: AudioPermissionGateProps) {
  if (mode === 'none') {
    return null;
  }

  if (mode === 'refresh-banner') {
    return (
      <div
        role="region"
        aria-label="Resume automatic voice answers"
        data-testid="audio-refresh-banner"
        data-audio-permission-control="true"
        className="sticky top-0 z-40 w-full bg-[#F3F1FE]/95 backdrop-blur-md border-b border-[#6D5DFB]/25 px-3 sm:px-5 py-2.5 shadow-sm"
      >
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 text-xs text-[#171717] min-w-0">
            <span className="w-7 h-7 rounded-lg bg-[#6D5DFB] text-white flex items-center justify-center shrink-0">
              <Volume2 className="w-4 h-4" aria-hidden="true" />
            </span>
            <p className="leading-snug font-medium">
              Browser paused auto-voice on reload — tap anywhere or press Resume Audio so answers speak automatically.
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="audio-refresh-resume-btn"
              onClick={onAllowAudio}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-xs font-semibold transition-colors whitespace-nowrap"
            >
              <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Resume Audio</span>
            </button>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss audio prompt"
              className="min-w-[38px] min-h-[38px] inline-flex items-center justify-center rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#52525B] transition-colors"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="audio-permission-gate-title"
      aria-describedby="audio-permission-gate-desc"
      data-testid="audio-permission-gate"
      data-audio-permission-control="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 overflow-y-auto"
    >
      <div className="w-full max-w-md rounded-2xl border border-[#6D5DFB]/30 ring-2 ring-[#6D5DFB]/15 bg-white p-5 sm:p-6 shadow-2xl space-y-4 text-center my-auto">
        <div className="mx-auto w-14 h-14 rounded-2xl bg-[#6D5DFB]/10 border border-[#6D5DFB]/25 text-[#6D5DFB] flex items-center justify-center">
          <Volume2 className="w-7 h-7" aria-hidden="true" />
        </div>

        <div className="space-y-1.5">
          <h2
            id="audio-permission-gate-title"
            className="text-lg font-semibold tracking-tight text-[#171717]"
          >
            Allow Automatic Voice Answers
          </h2>
          <p
            id="audio-permission-gate-desc"
            className="text-sm text-[#52525B] leading-relaxed"
          >
            Tap Allow Audio once so answers read aloud automatically starting from the very first question without asking you to press Play.
          </p>
        </div>

        <div className="space-y-2 pt-1">
          <button
            type="button"
            data-testid="allow-audio-btn"
            onClick={onAllowAudio}
            className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-sm font-semibold transition-colors shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB] focus-visible:ring-offset-2"
          >
            <Volume2 className="w-4 h-4" aria-hidden="true" />
            <span>Allow Audio</span>
          </button>

          <button
            type="button"
            data-testid="skip-audio-btn"
            onClick={onDismiss}
            className="w-full min-h-[44px] inline-flex items-center justify-center px-4 py-2 rounded-xl border border-transparent hover:bg-[#F7F8FA] text-[#52525B] text-xs font-medium transition-colors"
          >
            Continue muted for now
          </button>
        </div>
      </div>
    </div>
  );
}
