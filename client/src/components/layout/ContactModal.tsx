import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Mail, Send, X } from 'lucide-react';
import { api } from '../../lib/api';

interface ContactModalProps {
  onClose: () => void;
}

const CONTACT_LIMITS = {
  NAME_MIN: 2,
  NAME_MAX: 120,
  EMAIL_MAX: 254,
  SUBJECT_MIN: 3,
  SUBJECT_MAX: 150,
  MESSAGE_MIN: 10,
  MESSAGE_MAX: 3000,
} as const;

export const ContactModal: React.FC<ContactModalProps> = ({ onClose }) => {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [website, setWebsite] = useState(''); // Hidden honeypot

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, isSubmitting]);

  const validateClientFields = (): string | null => {
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    const trimmedSubject = subject.trim();
    const trimmedMessage = message.trim();

    if (trimmedName.length < CONTACT_LIMITS.NAME_MIN) {
      return `Please enter your name (at least ${CONTACT_LIMITS.NAME_MIN} characters).`;
    }
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      return 'Please enter a valid email address.';
    }
    if (trimmedSubject.length < CONTACT_LIMITS.SUBJECT_MIN) {
      return `Please enter a subject (at least ${CONTACT_LIMITS.SUBJECT_MIN} characters).`;
    }
    if (trimmedMessage.length < CONTACT_LIMITS.MESSAGE_MIN) {
      return `Please enter a message of at least ${CONTACT_LIMITS.MESSAGE_MIN} characters.`;
    }
    if (trimmedMessage.length > CONTACT_LIMITS.MESSAGE_MAX) {
      return `Message must be ${CONTACT_LIMITS.MESSAGE_MAX} characters or fewer.`;
    }
    return null;
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isSubmitting) return;

    setErrorMessage(null);
    setSuccessMessage(null);

    const validationError = validateClientFields();
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await api.contact.submit({
        name: name.trim(),
        email: email.trim(),
        subject: subject.trim(),
        message: message.trim(),
        ...(website ? { website } : {}),
      });

      setName('');
      setEmail('');
      setSubject('');
      setMessage('');
      setWebsite('');
      setSuccessMessage(
        result.message || 'Your message has been sent. Our team will follow up via email.'
      );
    } catch (err: any) {
      setErrorMessage(
        err?.message || 'Unable to send your message right now. Please try again shortly.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="contact-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) {
          onClose();
        }
      }}
    >
      <div className="bg-white dark:bg-[#14161D] border border-stone-200 dark:border-[#2A2F3D] rounded-2xl shadow-2xl w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden my-auto">
        <div className="bg-white dark:bg-[#14161D] border-b border-stone-200 dark:border-[#2A2F3D] px-5 sm:px-6 py-4 flex items-start justify-between gap-4 shrink-0">
          <div className="space-y-1">
            <h2
              id="contact-modal-title"
              className="font-display text-lg sm:text-xl font-extrabold text-stone-900 dark:text-[#F3F1EC] tracking-tight flex items-center gap-2"
            >
              <Mail className="w-4 h-4 text-stone-500 dark:text-[#958F86]" />
              Contact Outside.vip
            </h2>
            <p className="text-xs text-stone-500 dark:text-[#958F86]">
              Questions about an event, tickets, or hosting? Send us a note and we&apos;ll reply by email.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="p-2 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-100 dark:hover:text-[#F3F1EC] dark:hover:bg-[#1C1F28] transition-colors disabled:opacity-50"
            aria-label="Close contact dialog"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="flex flex-col flex-1 overflow-y-auto">
          <div className="p-5 sm:p-6 space-y-4">
            {successMessage && (
              <div
                role="status"
                className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 text-emerald-800 dark:text-emerald-200 text-xs flex items-start gap-2.5"
              >
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                <span>{successMessage}</span>
              </div>
            )}

            {errorMessage && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/50 text-rose-800 dark:text-rose-200 text-xs flex items-start gap-2.5"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                <span>{errorMessage}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="contact-name"
                className="block text-xs font-semibold text-stone-700 dark:text-[#CBC6BC]"
              >
                Name <span className="text-rose-600">*</span>
              </label>
              <input
                id="contact-name"
                name="name"
                type="text"
                required
                minLength={CONTACT_LIMITS.NAME_MIN}
                maxLength={CONTACT_LIMITS.NAME_MAX}
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={isSubmitting}
                placeholder="Your full name"
                className="w-full px-3.5 py-2.5 rounded-xl border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#1C1F28] text-sm text-stone-900 dark:text-[#F3F1EC] placeholder:text-stone-400 dark:placeholder:text-[#6E6A63] focus:outline-none focus:ring-2 focus:ring-stone-900 dark:focus:ring-[#F3F1EC] disabled:opacity-60"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="contact-email"
                className="block text-xs font-semibold text-stone-700 dark:text-[#CBC6BC]"
              >
                Email address <span className="text-rose-600">*</span>
              </label>
              <input
                id="contact-email"
                name="email"
                type="email"
                required
                maxLength={CONTACT_LIMITS.EMAIL_MAX}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={isSubmitting}
                placeholder="you@example.com"
                className="w-full px-3.5 py-2.5 rounded-xl border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#1C1F28] text-sm text-stone-900 dark:text-[#F3F1EC] placeholder:text-stone-400 dark:placeholder:text-[#6E6A63] focus:outline-none focus:ring-2 focus:ring-stone-900 dark:focus:ring-[#F3F1EC] disabled:opacity-60"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="contact-subject"
                className="block text-xs font-semibold text-stone-700 dark:text-[#CBC6BC]"
              >
                Subject <span className="text-rose-600">*</span>
              </label>
              <input
                id="contact-subject"
                name="subject"
                type="text"
                required
                minLength={CONTACT_LIMITS.SUBJECT_MIN}
                maxLength={CONTACT_LIMITS.SUBJECT_MAX}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                disabled={isSubmitting}
                placeholder="How can we help?"
                className="w-full px-3.5 py-2.5 rounded-xl border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#1C1F28] text-sm text-stone-900 dark:text-[#F3F1EC] placeholder:text-stone-400 dark:placeholder:text-[#6E6A63] focus:outline-none focus:ring-2 focus:ring-stone-900 dark:focus:ring-[#F3F1EC] disabled:opacity-60"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="contact-message"
                  className="block text-xs font-semibold text-stone-700 dark:text-[#CBC6BC]"
                >
                  Message <span className="text-rose-600">*</span>
                </label>
                <span className="text-[11px] font-mono text-stone-400 dark:text-[#6E6A63]">
                  {message.length}/{CONTACT_LIMITS.MESSAGE_MAX}
                </span>
              </div>
              <textarea
                id="contact-message"
                name="message"
                required
                rows={4}
                minLength={CONTACT_LIMITS.MESSAGE_MIN}
                maxLength={CONTACT_LIMITS.MESSAGE_MAX}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                disabled={isSubmitting}
                placeholder="Tell us a bit more..."
                className="w-full px-3.5 py-2.5 rounded-xl border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#1C1F28] text-sm text-stone-900 dark:text-[#F3F1EC] placeholder:text-stone-400 dark:placeholder:text-[#6E6A63] focus:outline-none focus:ring-2 focus:ring-stone-900 dark:focus:ring-[#F3F1EC] disabled:opacity-60 resize-y min-h-[104px]"
              />
            </div>

            {/* Honeypot input hidden from visual and assistive users */}
            <div className="sr-only" aria-hidden="true">
              <label htmlFor="contact-website">Website</label>
              <input
                id="contact-website"
                name="website"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>
          </div>

          <div className="bg-stone-50 dark:bg-[#0D0E12] border-t border-stone-200 dark:border-[#2A2F3D] px-5 sm:px-6 py-3.5 flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2.5 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#14161D] hover:bg-stone-100 dark:hover:bg-[#1C1F28] text-xs font-semibold text-stone-700 dark:text-[#CBC6BC] transition-colors disabled:opacity-50"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-white text-white dark:text-[#14161D] text-xs font-semibold transition-colors disabled:opacity-50 disabled:pointer-events-none"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Sending...</span>
                </>
              ) : (
                <>
                  <Send className="w-3.5 h-3.5" />
                  <span>Send Message</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
