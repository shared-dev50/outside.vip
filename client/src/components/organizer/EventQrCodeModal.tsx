import React, { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  QrCode,
  Share2,
  X,
} from 'lucide-react';
import { OrganizerEventItem } from '../../types';
import { buildPublicEventUrl, copyTextToClipboard } from '../../lib/socialSharing';

export interface EventQrCodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  event: Pick<OrganizerEventItem, 'id' | 'title' | 'slug' | 'status'> | null;
}

const QR_PNG_WIDTH = 1024;

function buildQrDownloadFilename(slug: string): string {
  const safeSlug = slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${safeSlug || 'event'}-qr.png`;
}

export const EventQrCodeModal: React.FC<EventQrCodeModalProps> = ({
  isOpen,
  onClose,
  event,
}) => {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [copiedRecently, setCopiedRecently] = useState(false);
  const [isSharing, setIsSharing] = useState(false);

  const trimmedSlug = event?.slug?.trim() || '';
  const isEligible = Boolean(
    isOpen && event && event.status === 'PUBLISHED' && trimmedSlug.length > 0
  );
  const publicEventUrl = isEligible ? buildPublicEventUrl(trimmedSlug) : '';

  const generateQrCode = useCallback(async (url: string) => {
    setIsGenerating(true);
    setGenerationError(null);
    setQrDataUrl(null);
    try {
      const dataUrl = await QRCode.toDataURL(url, {
        type: 'image/png',
        width: QR_PNG_WIDTH,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#111111',
          light: '#FFFFFF',
        },
      });
      return dataUrl;
    } catch {
      throw new Error('Could not generate the event QR code. Please try again.');
    }
  }, []);

  useEffect(() => {
    if (!isEligible || !publicEventUrl) {
      setQrDataUrl(null);
      setIsGenerating(false);
      setGenerationError(null);
      setFeedback(null);
      setCopiedRecently(false);
      return;
    }

    let cancelled = false;
    setFeedback(null);
    setCopiedRecently(false);

    generateQrCode(publicEventUrl)
      .then((dataUrl) => {
        if (!cancelled) {
          setQrDataUrl(dataUrl);
          setIsGenerating(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setGenerationError(
            err instanceof Error
              ? err.message
              : 'Could not generate the event QR code. Please try again.'
          );
          setIsGenerating(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isEligible, publicEventUrl, generateQrCode]);

  useEffect(() => {
    if (!isEligible) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener?.('keydown', handleKeyDown);
    return () => {
      window.removeEventListener?.('keydown', handleKeyDown);
    };
  }, [isEligible, onClose]);

  if (!isEligible || !event) return null;

  const handleRetryGeneration = async () => {
    if (!publicEventUrl) return;
    setFeedback(null);
    try {
      const dataUrl = await generateQrCode(publicEventUrl);
      setQrDataUrl(dataUrl);
    } catch (err: unknown) {
      setGenerationError(
        err instanceof Error
          ? err.message
          : 'Could not generate the event QR code. Please try again.'
      );
    } finally {
      setIsGenerating(false);
    }
  };

  const handleDownloadPng = () => {
    if (!qrDataUrl) {
      setFeedback({
        type: 'error',
        message: 'QR code is not ready to download yet.',
      });
      return;
    }

    try {
      const link = document.createElement('a');
      link.href = qrDataUrl;
      link.download = buildQrDownloadFilename(trimmedSlug);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setFeedback({
        type: 'success',
        message: 'QR code PNG downloaded.',
      });
    } catch {
      setFeedback({
        type: 'error',
        message: 'Unable to download the QR code PNG. Please try again.',
      });
    }
  };

  const handleCopyLink = async () => {
    const copied = await copyTextToClipboard(publicEventUrl);
    if (copied) {
      setCopiedRecently(true);
      setFeedback({
        type: 'success',
        message: 'Event link copied to clipboard.',
      });
      setTimeout(() => setCopiedRecently(false), 2500);
    } else {
      setFeedback({
        type: 'error',
        message: 'Unable to copy link. Please copy the URL manually.',
      });
    }
  };

  const handleShare = async () => {
    setIsSharing(true);
    try {
      const canNativeShare =
        typeof navigator !== 'undefined' && typeof navigator.share === 'function';

      if (canNativeShare) {
        try {
          await navigator.share({
            title: event.title,
            text: `Check out ${event.title}`,
            url: publicEventUrl,
          });
          setFeedback({
            type: 'success',
            message: 'Event link shared.',
          });
          return;
        } catch (err: any) {
          if (err?.name === 'AbortError') {
            return;
          }
          // Fall back to copying the link when native sharing fails
        }
      }

      const copied = await copyTextToClipboard(publicEventUrl);
      if (copied) {
        setCopiedRecently(true);
        setFeedback({
          type: 'success',
          message: canNativeShare
            ? 'Could not open share sheet. Event link copied to clipboard.'
            : 'Native sharing is unavailable here. Event link copied to clipboard.',
        });
        setTimeout(() => setCopiedRecently(false), 2500);
      } else {
        setFeedback({
          type: 'error',
          message: 'Unable to share or copy the event link. Please copy the URL manually.',
        });
      }
    } finally {
      setIsSharing(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="event-qr-modal-title"
      data-testid="event-qr-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-950/45 backdrop-blur-sm animate-in fade-in"
    >
      <div className="max-w-md w-full bg-white dark:bg-[#15171E] border border-stone-200/90 dark:border-[#2A2F3D] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-6 py-4 border-b border-stone-200/80 dark:border-[#2A2F3D] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-stone-100 dark:bg-[#1F232D] border border-stone-200 dark:border-[#2E3446] flex items-center justify-center shrink-0 text-stone-700 dark:text-[#F3F1EC]">
              <QrCode className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3
                id="event-qr-modal-title"
                className="font-display font-bold text-base text-stone-900 dark:text-[#F3F1EC] truncate"
              >
                Event QR Code
              </h3>
              <p
                data-testid="event-qr-title"
                className="text-xs text-stone-500 dark:text-[#9B958C] truncate"
              >
                {event.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Event QR Code modal"
            className="p-1.5 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-100 dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="p-4 rounded-2xl bg-white border border-stone-200/90 shadow-xs flex items-center justify-center w-60 h-60">
              {isGenerating ? (
                <div
                  data-testid="event-qr-loading"
                  className="flex flex-col items-center gap-2 text-stone-500"
                >
                  <div className="w-7 h-7 rounded-full border-2 border-stone-300 border-t-stone-800 animate-spin" />
                  <span className="text-[11px] font-mono">Generating QR code...</span>
                </div>
              ) : generationError ? (
                <div
                  data-testid="event-qr-error"
                  className="flex flex-col items-center gap-2.5 px-3 text-center"
                >
                  <AlertCircle className="w-6 h-6 text-rose-600" />
                  <p className="text-xs text-rose-700 leading-snug">{generationError}</p>
                  <button
                    type="button"
                    onClick={handleRetryGeneration}
                    className="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-black text-white text-[11px] font-mono uppercase tracking-wider font-semibold cursor-pointer"
                  >
                    Try Again
                  </button>
                </div>
              ) : qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={`QR code for ${event.title}`}
                  data-testid="event-qr-image"
                  className="w-52 h-52 object-contain"
                />
              ) : null}
            </div>

            <div className="space-y-1 max-w-full">
              <p className="text-sm font-medium text-stone-900 dark:text-[#F3F1EC]">
                Scan to view event
              </p>
              <p
                data-testid="event-qr-url"
                className="text-[11px] font-mono text-stone-500 dark:text-[#9B958C] break-all px-2"
              >
                {publicEventUrl}
              </p>
            </div>
          </div>

          {feedback && (
            <div
              role={feedback.type === 'error' ? 'alert' : 'status'}
              data-testid="event-qr-feedback"
              className={`p-3 rounded-xl border text-xs flex items-start gap-2 ${
                feedback.type === 'error'
                  ? 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300'
                  : 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
              }`}
            >
              {feedback.type === 'error' ? (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span>{feedback.message}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <button
              type="button"
              data-testid="event-qr-download"
              onClick={handleDownloadPng}
              disabled={!qrDataUrl || isGenerating}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-mono font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download PNG</span>
            </button>

            <button
              type="button"
              data-testid="event-qr-copy"
              onClick={handleCopyLink}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-800 dark:text-[#F3F1EC] border border-stone-300 dark:border-[#3A4154] text-xs font-mono font-semibold uppercase tracking-wider transition-colors shadow-2xs cursor-pointer"
            >
              {copiedRecently ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy link</span>
                </>
              )}
            </button>

            <button
              type="button"
              data-testid="event-qr-share"
              onClick={handleShare}
              disabled={isSharing}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-800 dark:text-[#F3F1EC] border border-stone-300 dark:border-[#3A4154] text-xs font-mono font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>Share</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
