import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { InspectPreLaunchUnsubscribeResult } from '../types';
import { AlertCircle, CheckCircle2, MailX, RefreshCw } from 'lucide-react';

export const PreLaunchUnsubscribePage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const token = (searchParams.get('token') || '').trim();

  const [inspection, setInspection] = useState<InspectPreLaunchUnsubscribeResult | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(token));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [completedMessage, setCompletedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    token ? null : 'This unsubscribe link is missing a valid token.'
  );

  useEffect(() => {
    if (!token) {
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setErrorMessage(null);

    api.preLaunchWaitlist
      .inspectUnsubscribe(token)
      .then((res) => {
        if (cancelled) return;
        setInspection(res);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setErrorMessage(
          err?.message || 'This unsubscribe link is invalid or no longer recognized.'
        );
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleConfirm = async () => {
    if (!token || isSubmitting) return;
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await api.preLaunchWaitlist.confirmUnsubscribe(token);
      setCompletedMessage(
        res.message || 'You have been unsubscribed from pre-launch notifications for this event.'
      );
      setInspection((prev) =>
        prev
          ? {
              ...prev,
              status: res.status,
              alreadyUnsubscribed: true,
            }
          : {
              valid: true,
              status: res.status,
              alreadyUnsubscribed: true,
              eventTitle: res.eventTitle,
              eventSlug: res.eventSlug,
            }
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to process your unsubscribe request.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4 py-12 bg-[#FAF8F5]">
      <div className="max-w-md w-full bg-white border border-stone-200 rounded-2xl p-6 sm:p-8 shadow-sm space-y-5 text-center">
        {isLoading ? (
          <div className="py-8 flex flex-col items-center gap-3 text-stone-500">
            <RefreshCw className="w-6 h-6 animate-spin text-stone-700" />
            <span className="text-xs font-mono uppercase tracking-wider">
              Verifying unsubscribe link...
            </span>
          </div>
        ) : completedMessage ? (
          <>
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto text-emerald-700">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display font-bold text-xl text-stone-900">
                Unsubscribed
              </h1>
              <p className="text-xs text-stone-600 leading-relaxed" data-testid="unsubscribe-confirmed-msg">
                {completedMessage}
              </p>
            </div>
            <div className="pt-2 flex items-center justify-center gap-3">
              {inspection?.eventSlug && (
                <Link
                  to={`/events/${inspection.eventSlug}`}
                  className="px-4 py-2 rounded-xl border border-stone-200 text-xs font-mono text-stone-700 hover:bg-stone-50 transition-colors"
                >
                  Back to Event
                </Link>
              )}
              <Link
                to="/events"
                className="px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase font-semibold tracking-wider transition-colors"
              >
                Explore Events
              </Link>
            </div>
          </>
        ) : errorMessage || !inspection?.valid ? (
          <>
            <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center mx-auto text-rose-600">
              <AlertCircle className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display font-bold text-xl text-stone-900">
                Invalid Unsubscribe Link
              </h1>
              <p className="text-xs text-stone-600 leading-relaxed">
                {errorMessage || 'This unsubscribe link is invalid or could not be verified.'}
              </p>
            </div>
            <div className="pt-2">
              <Link
                to="/events"
                className="inline-block px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase font-semibold tracking-wider transition-colors"
              >
                Explore Events
              </Link>
            </div>
          </>
        ) : inspection.alreadyUnsubscribed ? (
          <>
            <div className="w-12 h-12 rounded-2xl bg-stone-100 border border-stone-200 flex items-center justify-center mx-auto text-stone-600">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display font-bold text-xl text-stone-900">
                Already Unsubscribed
              </h1>
              <p className="text-xs text-stone-600 leading-relaxed">
                This registration for <strong className="text-stone-900">{inspection.eventTitle}</strong> is no longer active and will not receive launch notifications.
              </p>
            </div>
            <div className="pt-2 flex items-center justify-center gap-3">
              {inspection.eventSlug && (
                <Link
                  to={`/events/${inspection.eventSlug}`}
                  className="px-4 py-2 rounded-xl border border-stone-200 text-xs font-mono text-stone-700 hover:bg-stone-50 transition-colors"
                >
                  View Event
                </Link>
              )}
              <Link
                to="/events"
                className="px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase font-semibold tracking-wider transition-colors"
              >
                Explore Events
              </Link>
            </div>
          </>
        ) : (
          <>
            <div className="w-12 h-12 rounded-2xl bg-indigo-50 border border-indigo-200 flex items-center justify-center mx-auto text-indigo-700">
              <MailX className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display font-bold text-xl text-stone-900">
                Unsubscribe from Event Notifications?
              </h1>
              <p className="text-xs text-stone-600 leading-relaxed">
                Confirm below to remove this registration from pre-launch ticket launch emails for{' '}
                <strong className="text-stone-900">{inspection.eventTitle}</strong>.
              </p>
            </div>
            <div className="pt-2 flex flex-col sm:flex-row items-center justify-center gap-3">
              {inspection.eventSlug && (
                <Link
                  to={`/events/${inspection.eventSlug}`}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-stone-200 text-xs font-mono text-stone-700 hover:bg-stone-50 transition-colors"
                >
                  Keep Me Subscribed
                </Link>
              )}
              <button
                type="button"
                data-testid="confirm-pre-launch-unsubscribe-btn"
                onClick={handleConfirm}
                disabled={isSubmitting}
                className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase font-semibold tracking-wider transition-colors disabled:opacity-50 cursor-pointer"
              >
                {isSubmitting ? 'Unsubscribing...' : 'Confirm Unsubscribe'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
