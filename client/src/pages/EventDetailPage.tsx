import React, { useState, useEffect, useRef } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { TicketTier, CheckoutSessionResult, WaitlistOfferInfo } from '../types';
import { CheckoutDialog } from '../components/events/CheckoutDialog';
import { JoinWaitlistDialog } from '../components/events/JoinWaitlistDialog';
import { PasswordInput } from '../components/common/PasswordInput';
import { EventCoverImage } from '../components/events/EventCoverImage';
import { calculateCheckoutFeeBreakdown, calculateDisplayPriceFromGross, formatPrice as formatSafePrice } from '../lib/fees';
import { getYouTubeEmbedUrl } from '../lib/youtube';
import { validateAndNormalizePhone } from '../lib/phone';
import { copyPublicEventUrl } from '../lib/socialSharing';
import {
  DEFAULT_DOCUMENT_TITLE,
  DocumentMetaTagEntry,
  applyDocumentTitleAndMeta,
} from '../lib/documentTitle';
import { sanitizeExternalHttpUrl } from '../lib/utils';
import { 
  Calendar, 
  MapPin, 
  Minus, 
  Plus, 
  ArrowLeft,
  ExternalLink,
  Share2,
  Check,
  AlertCircle,
  Lock,
  Users,
  Sparkles,
  Image as ImageIcon,
  Clock,
  X
} from 'lucide-react';

export const EventDetailPage: React.FC = () => {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const [eventAccessToken, setEventAccessToken] = useState<string | null>(() => {
    if (typeof window !== 'undefined' && slug) {
      return sessionStorage.getItem(`outside_event_token_${slug}`);
    }
    return null;
  });
  const [passwordInput, setPasswordInput] = useState('');
  const [isVerifyingPassword, setIsVerifyingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [activeGalleryModalImage, setActiveGalleryModalImage] = useState<string | null>(null);

  const [selectedQuantities, setSelectedQuantities] = useState<Record<string, number>>({});
  const [attendeeName, setAttendeeName] = useState('');
  const [attendeeEmail, setAttendeeEmail] = useState('');
  const queryClient = useQueryClient();
  const [attendeePhone, setAttendeePhone] = useState('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [marketingConsent, setMarketingConsent] = useState(false);
  const [isReserving, setIsReserving] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [shareFallbackUrl, setShareFallbackUrl] = useState<string | null>(null);
  const [ticketsError, setTicketsError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false);
  const [paymentSession, setPaymentSession] = useState<CheckoutSessionResult | null>(null);
  const [sessionSnapshotKey, setSessionSnapshotKey] = useState<string | null>(null);
  const submitInFlightRef = useRef(false);
  const pendingIdempotencyRef = useRef<{ snapshotKey: string; key: string } | null>(null);

  const [waitlistModalTier, setWaitlistModalTier] = useState<TicketTier | null>(null);
  const [preLaunchName, setPreLaunchName] = useState('');
  const [preLaunchEmail, setPreLaunchEmail] = useState('');
  const [preLaunchSubmitting, setPreLaunchSubmitting] = useState(false);
  const [preLaunchError, setPreLaunchError] = useState<string | null>(null);
  const [preLaunchSuccess, setPreLaunchSuccess] = useState<{
    alreadyRegistered: boolean;
    message: string;
  } | null>(null);

  const [offerTokenParam] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      return sp.get('offerToken') || sp.get('waitlistToken') || sp.get('declineOffer');
    }
    return null;
  });
  const [showDeclineConfirmation, setShowDeclineConfirmation] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      return Boolean(sp.get('declineOffer') || sp.get('action') === 'decline');
    }
    return false;
  });
  const [offerInfo, setOfferInfo] = useState<WaitlistOfferInfo | null>(null);
  const [offerError, setOfferError] = useState<string | null>(null);
  const [offerSecondsRemaining, setOfferSecondsRemaining] = useState<number | null>(null);
  const [isDecliningOffer, setIsDecliningOffer] = useState(false);
  const [offerDeclinedMessage, setOfferDeclinedMessage] = useState<string | null>(null);
  const hasActiveWaitlistOffer = Boolean(offerInfo && (offerSecondsRemaining ?? 0) > 0);

  // Fetch event details by slug (passing eventAccessToken header if authenticated)
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['event', slug, eventAccessToken],
    queryFn: () => api.events.bySlug(slug!, eventAccessToken || undefined),
    enabled: Boolean(slug),
  });

  const event = data?.event;
  const isPreLaunch = event?.status === 'PRE_LAUNCH' || Boolean(event?.isPreLaunch);

  const handleJoinPreLaunchWaitlist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!event || !slug || preLaunchSubmitting) return;

    const cleanName = preLaunchName.trim();
    const cleanEmail = preLaunchEmail.trim();
    if (cleanName.length < 2) {
      setPreLaunchError('Please enter your full name (at least 2 characters).');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setPreLaunchError('Please enter a valid email address.');
      return;
    }

    setPreLaunchSubmitting(true);
    setPreLaunchError(null);
    try {
      const res = await api.preLaunchWaitlist.join(
        slug,
        { fullName: cleanName, email: cleanEmail },
        eventAccessToken || undefined
      );
      setPreLaunchSuccess({
        alreadyRegistered: Boolean(res.alreadyRegistered),
        message:
          res.message ||
          (res.alreadyRegistered
            ? 'You are already registered to be notified when tickets go on sale.'
            : 'You are on the pre-launch notification list! Check your email for confirmation.'),
      });
    } catch (err: any) {
      setPreLaunchError(
        err?.message || 'Could not complete pre-launch registration. Please try again.'
      );
    } finally {
      setPreLaunchSubmitting(false);
    }
  };

  // Clear stale token if event is password protected and access is denied
  useEffect(() => {
    if (event?.isPasswordProtected && !event?.hasAccess && eventAccessToken) {
      if (typeof window !== 'undefined' && slug) {
        sessionStorage.removeItem(`outside_event_token_${slug}`);
      }
      setEventAccessToken(null);
    }
  }, [event?.isPasswordProtected, event?.hasAccess, eventAccessToken, slug]);

  // Synchronize document title and Open Graph / Twitter meta tags, and restore defaults on exit
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!event) {
      document.title = DEFAULT_DOCUMENT_TITLE;
      return;
    }

    const title = `${event.title} | Outside.vip`;
    const cleanDescription = (event.tagline || event.description || '')
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const effectiveDescription =
      cleanDescription || `Get tickets for ${event.title} on Outside.vip`;

    const metaTags: DocumentMetaTagEntry[] = [
      { attr: 'property', key: 'og:title', content: title },
      { attr: 'property', key: 'og:description', content: effectiveDescription },
      {
        attr: 'property',
        key: 'og:url',
        content: typeof window !== 'undefined' ? window.location.href : '',
      },
      { attr: 'property', key: 'og:type', content: 'website' },
      ...(event.coverImageUrl
        ? [
            { attr: 'property' as const, key: 'og:image', content: event.coverImageUrl },
            { attr: 'name' as const, key: 'twitter:image', content: event.coverImageUrl },
          ]
        : []),
      { attr: 'name', key: 'twitter:card', content: 'summary_large_image' },
      { attr: 'name', key: 'twitter:title', content: title },
      { attr: 'name', key: 'twitter:description', content: effectiveDescription },
    ];

    return applyDocumentTitleAndMeta(title, metaTags, DEFAULT_DOCUMENT_TITLE);
  }, [event, slug]);

  useEffect(() => {
    if (!offerTokenParam) return;
    let isMounted = true;
    api.waitlist
      .lookupOffer(offerTokenParam)
      .then((res) => {
        if (!isMounted) return;
        if (res?.valid === false || !res?.offer) {
          setOfferInfo(null);
          setOfferSecondsRemaining(null);
          setOfferError(res?.message || 'Waitlist offer is invalid or has expired.');
          return;
        }
        setOfferError(null);
        setOfferInfo(res.offer);
        if (res.offer.customerName) setAttendeeName(res.offer.customerName);
        if (res.offer.customerEmail) setAttendeeEmail(res.offer.customerEmail);
        setSelectedQuantities({ [res.offer.ticketTierId]: res.offer.quantity });
        const remaining = Math.max(0, Math.floor((new Date(res.offer.expiresAt).getTime() - Date.now()) / 1000));
        setOfferSecondsRemaining(remaining);
      })
      .catch((err) => {
        if (!isMounted) return;
        setOfferError(err.message || 'Waitlist offer is invalid or has expired.');
      });
    return () => {
      isMounted = false;
    };
  }, [offerTokenParam]);

  useEffect(() => {
    if (offerSecondsRemaining === null || offerSecondsRemaining <= 0) return;
    const timer = setInterval(() => {
      setOfferSecondsRemaining((prev) => {
        if (prev === null || prev <= 1) {
          clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [offerSecondsRemaining]);

  const handleDeclineOffer = async () => {
    if (!offerTokenParam || isDecliningOffer) return;
    setIsDecliningOffer(true);
    try {
      const res = await api.waitlist.declineOffer(offerTokenParam);
      setOfferDeclinedMessage(res.message || 'You have declined this waitlist offer. The tickets have been released to the next person.');
      setShowDeclineConfirmation(false);
      setOfferInfo(null);
      setSelectedQuantities({});
      refetch();
    } catch (err: any) {
      setOfferError(err.message || 'Failed to decline offer.');
    } finally {
      setIsDecliningOffer(false);
    }
  };

  const formatCountdown = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const updateQuantity = (tierId: string, delta: number, max: number) => {
    if (isReserving) return;
    setSelectedQuantities((prev) => {
      const current = prev[tierId] || 0;
      const next = Math.max(0, Math.min(max, current + delta));
      return { ...prev, [tierId]: next };
    });
    if (ticketsError) setTicketsError(null);
    if (checkoutError) setCheckoutError(null);
  };

  const visibleTicketTiers = (event?.ticketTiers || []).filter(
    (tier) => !tier.isHidden && tier.status !== 'HIDDEN'
  );

  const totalTickets = Object.values(selectedQuantities).reduce((a, b) => a + b, 0);

  const ticketSubtotalInCents = visibleTicketTiers.reduce((acc, tier) => {
    const qty = selectedQuantities[tier.id] || 0;
    return acc + qty * tier.priceInCents;
  }, 0);

  const checkoutFees = calculateCheckoutFeeBreakdown(ticketSubtotalInCents, totalTickets);
  const totalInCents = checkoutFees.buyerTotalInCents;

  const selectedItems = visibleTicketTiers
    .filter((tier) => (selectedQuantities[tier.id] || 0) > 0)
    .map((tier) => ({
      tier,
      quantity: selectedQuantities[tier.id],
    }));

  const isFreeCheckout =
    totalTickets > 0 &&
    totalInCents === 0 &&
    selectedItems.every(({ tier }) => tier.priceInCents === 0);

  const formatPrice = (cents?: number | null, currency?: string | null) =>
    formatSafePrice(cents, currency, {
      minimumFractionDigits: typeof cents === 'number' && cents % 100 !== 0 ? 2 : 0,
      maximumFractionDigits: 2,
    });

  const formatPriceWithCents = (cents?: number | null, currency?: string | null) =>
    formatSafePrice(cents, currency, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  const handleShare = async () => {
    const targetSlug = event?.slug || slug || '';
    const { url, copied } = await copyPublicEventUrl(targetSlug);
    if (copied) {
      setShareFallbackUrl(null);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
      return;
    }

    setCopiedLink(false);
    setShareFallbackUrl(url);
  };

  const handleVerifyPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput.trim()) {
      setPasswordError('Please enter the event password.');
      return;
    }
    setIsVerifyingPassword(true);
    setPasswordError(null);
    try {
      const res = await api.events.verifyPassword(slug!, passwordInput.trim());
      if (res.eventAccessToken) {
        if (typeof window !== 'undefined' && slug) {
          sessionStorage.setItem(`outside_event_token_${slug}`, res.eventAccessToken);
        }
        setEventAccessToken(res.eventAccessToken);
        const unlocked = await api.events.bySlug(slug!, res.eventAccessToken);
        queryClient.setQueryData(['event', slug, res.eventAccessToken], unlocked);
        queryClient.invalidateQueries({ queryKey: ['event', slug] });
        setPasswordInput('');
      }
    } catch (err: any) {
      setPasswordError(err.message || 'Incorrect password. Access denied.');
    } finally {
      setIsVerifyingPassword(false);
    }
  };

  const handleProceedToCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheckoutError(null);

    if (event?.isSoldOut && !hasActiveWaitlistOffer) {
      setCheckoutError('Tickets for this event are currently sold out.');
      return;
    }

    let hasError = false;

    if (totalTickets === 0) {
      setTicketsError('Please select at least 1 ticket to continue.');
      hasError = true;
    } else {
      setTicketsError(null);
    }

    const trimmedName = attendeeName.trim();
    if (!trimmedName) {
      setNameError('Please enter your full name.');
      hasError = true;
    } else {
      setNameError(null);
    }

    const trimmedEmail = attendeeEmail.trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!trimmedEmail) {
      setEmailError('Please enter your email address.');
      hasError = true;
    } else if (!emailRegex.test(trimmedEmail)) {
      setEmailError('Please enter a valid email address.');
      hasError = true;
    } else {
      setEmailError(null);
    }

    const trimmedPhone = attendeePhone.trim();
    const phoneCheck = validateAndNormalizePhone(trimmedPhone);
    if (!trimmedPhone) {
      setPhoneError('Please enter your phone number.');
      hasError = true;
    } else if (!phoneCheck.isValid) {
      setPhoneError(phoneCheck.error || 'Please enter a valid phone number (e.g. +1 555-123-4567 or +254 712 345678).');
      hasError = true;
    } else {
      setPhoneError(null);
    }

    if (hasError || !event) {
      return;
    }

    if (submitInFlightRef.current || isReserving) {
      return;
    }

    const normalizedPhone = phoneCheck.normalized || trimmedPhone;

    // Build snapshot key to check if current selection matches active paymentSession
    const currentSnapshotKey = JSON.stringify({
      items: Object.entries(selectedQuantities)
        .filter(([_, qty]) => qty > 0)
        .sort(([a], [b]) => a.localeCompare(b)),
      name: trimmedName,
      email: trimmedEmail.toLowerCase(),
      phone: normalizedPhone,
      marketingConsent,
    });

    const now = Date.now();
    const hasExpiredPaymentSession = Boolean(
      paymentSession && new Date(paymentSession.expiresAt).getTime() <= now + 15000
    );
    if (hasExpiredPaymentSession) {
      setPaymentSession(null);
      setSessionSnapshotKey(null);
      pendingIdempotencyRef.current = null;
    }

    const isSessionValid =
      !isFreeCheckout &&
      !hasExpiredPaymentSession &&
      paymentSession &&
      Boolean(paymentSession.clientSecret) &&
      sessionSnapshotKey === currentSnapshotKey;

    if (isSessionValid) {
      setIsCheckoutOpen(true);
      return;
    }

    if (
      !pendingIdempotencyRef.current ||
      pendingIdempotencyRef.current.snapshotKey !== currentSnapshotKey
    ) {
      const generatedKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `chk_${crypto.randomUUID()}`
          : `chk_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
      pendingIdempotencyRef.current = { snapshotKey: currentSnapshotKey, key: generatedKey };
    }
    const idempotencyKey = pendingIdempotencyRef.current.key;

    submitInFlightRef.current = true;
    setIsReserving(true);

    try {
      const items = Object.entries(selectedQuantities)
        .filter(([_, qty]) => qty > 0)
        .map(([ticketTierId, quantity]) => ({ ticketTierId, quantity }));

      const isOfferActive = Boolean(offerInfo && (offerSecondsRemaining ?? 0) > 0);
      const activeEventToken =
        eventAccessToken ||
        (typeof window !== 'undefined' && slug
          ? sessionStorage.getItem(`outside_event_token_${slug}`)
          : null);

      const res = await api.checkout.createSession({
        eventId: event.id,
        items,
        customerEmail: trimmedEmail,
        customerName: trimmedName,
        customerPhone: normalizedPhone,
        marketingConsent,
        idempotencyKey,
        eventAccessToken: activeEventToken || undefined,
        offerToken: isOfferActive ? offerInfo!.token : undefined,
      });

      const isFreeResult =
        res.isFreeOrder === true ||
        res.paymentProvider === 'FREE' ||
        (res.status === 'COMPLETED' && res.totalInCents === 0 && !res.clientSecret);

      if (isFreeResult) {
        pendingIdempotencyRef.current = null;
        setPaymentSession(null);
        setSessionSnapshotKey(null);
        setIsCheckoutOpen(false);
        navigate(
          `/orders/${res.orderNumber}?token=${encodeURIComponent(res.orderAccessToken)}`
        );
        return;
      }

      if (res.clientSecret) {
        setPaymentSession(res);
        setSessionSnapshotKey(currentSnapshotKey);
        setIsCheckoutOpen(true);
      } else {
        throw new Error('Unable to initialize payment session.');
      }
    } catch (err: any) {
      const statusCode = err?.statusCode ?? err?.status;
      if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
        pendingIdempotencyRef.current = null;
      }
      setCheckoutError(err.message || 'Failed to initiate checkout. Please try again.');
    } finally {
      submitInFlightRef.current = false;
      setIsReserving(false);
    }
  };

  const handleUpdateAttendee = (updated: { name: string; email: string; phone: string }) => {
    setAttendeeName(updated.name);
    setAttendeeEmail(updated.email);
    setAttendeePhone(updated.phone);
  };

  const handleCloseCheckout = () => {
    setIsCheckoutOpen(false);
    if (paymentSession && new Date(paymentSession.expiresAt).getTime() <= Date.now()) {
      setPaymentSession(null);
      setSessionSnapshotKey(null);
      pendingIdempotencyRef.current = null;
    }
  };

  const handleSessionExpired = () => {
    setSessionSnapshotKey(null);
    pendingIdempotencyRef.current = null;
  };

  if (isLoading) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6 animate-pulse">
        <div className="h-4 w-24 bg-gray-100 rounded" />
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
          <div className="lg:col-span-7 space-y-4">
            <div className="aspect-[16/10] bg-gray-100 rounded-lg" />
            <div className="h-8 w-3/4 bg-gray-100 rounded" />
            <div className="h-4 w-1/2 bg-gray-100 rounded" />
          </div>
          <div className="lg:col-span-5 h-80 bg-gray-100 rounded-lg" />
        </div>
      </div>
    );
  }

  if (error || !event) {
    return (
      <div className="max-w-lg mx-auto px-4 py-20 text-center space-y-4">
        <h1 className="text-2xl font-bold text-gray-900">Event not found</h1>
        <p className="text-gray-500 text-sm">
          The requested event could not be found or has concluded.
        </p>
        <div className="pt-2 flex items-center justify-center gap-3">
          <Link
            to="/events"
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-gray-900 text-white font-medium text-xs hover:bg-black transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to events
          </Link>
          <button
            onClick={() => refetch()}
            className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 text-xs font-medium"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (event.isPasswordProtected && !event.hasAccess) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8 bg-white min-h-[70vh]">
        <div className="flex items-center justify-between text-xs">
          <Link
            to="/events"
            className="inline-flex items-center gap-1.5 text-gray-500 hover:text-gray-900 transition-colors font-medium"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Discover events</span>
          </Link>
        </div>

        <div className="max-w-xl mx-auto space-y-6 pt-4">
          <EventCoverImage
            src={event.coverImageUrl}
            alt={event.title}
            mode="fixed"
            fallbackSrc="https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1600&q=85"
            containerClassName="aspect-[16/10] rounded-xl bg-stone-900 border border-stone-200 shadow-md"
            imgClassName="filter blur-[2px] brightness-75 scale-105"
          >
            <div className="absolute inset-0 z-10 bg-gradient-to-t from-black/80 via-black/40 to-transparent flex flex-col justify-end p-6 text-white space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-0.5 rounded bg-amber-600 text-white font-mono text-[10px] font-bold uppercase flex items-center gap-1">
                  <Lock className="w-3 h-3" />
                  <span>Private Access</span>
                </span>
                <span className="text-stone-300 font-mono text-xs">
                  {event.city}, {event.country}
                </span>
              </div>
              <h1 className="font-display font-black text-2xl sm:text-3xl uppercase tracking-tight text-white leading-tight">
                {event.title}
              </h1>
              {event.tagline && (
                <p className="text-stone-300 text-xs sm:text-sm line-clamp-2">{event.tagline}</p>
              )}
            </div>
          </EventCoverImage>

          <div className="bg-[#FAF8F5] border border-stone-200 rounded-xl p-6 sm:p-8 space-y-5 text-center shadow-xs">
            <div className="w-12 h-12 rounded-full bg-amber-100 border border-amber-200 text-amber-800 flex items-center justify-center mx-auto shadow-2xs">
              <Lock className="w-6 h-6" />
            </div>

            <div className="space-y-1.5">
              <h2 className="font-display font-black text-xl text-stone-900 uppercase tracking-tight">
                Password Protected Event
              </h2>
              <p className="text-xs text-stone-600 font-sans max-w-md mx-auto">
                This experience is private. Please enter the access password provided by the host to unlock full event details, lineup, and ticket registration.
              </p>
            </div>

            <form onSubmit={handleVerifyPassword} className="space-y-4 max-w-sm mx-auto text-left">
              <div>
                <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                  Access Password
                </label>
                <PasswordInput
                  id="event-access-password"
                  placeholder="Enter password..."
                  value={passwordInput}
                  onChange={(e) => {
                    setPasswordInput(e.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                  autoFocus
                  className="w-full pl-3.5 pr-11 py-2.5 rounded-lg bg-white border border-stone-300 text-stone-900 placeholder-stone-400 text-sm font-mono focus:outline-none focus:border-stone-900 transition-colors"
                />
              </div>

              {passwordError && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{passwordError}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={isVerifyingPassword || !passwordInput.trim()}
                className="w-full py-2.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-bold uppercase tracking-wider transition-colors disabled:opacity-50 flex items-center justify-center gap-2 shadow-2xs"
              >
                {isVerifyingPassword ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    <span>Verifying...</span>
                  </>
                ) : (
                  <span>Unlock Event</span>
                )}
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  const mapSearchUrl = event.placeId
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
        `${event.venueName}, ${event.venueAddress || event.city}`
      )}&query_place_id=${encodeURIComponent(event.placeId)}`
    : event.latitude && event.longitude
    ? `https://www.google.com/maps/search/?api=1&query=${event.latitude},${event.longitude}`
    : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
        `${event.venueName}, ${event.venueAddress}, ${event.city}`
      )}`;

  const safeMapSearchUrl = sanitizeExternalHttpUrl(mapSearchUrl);
  const safeOrganizerWebsiteUrl = sanitizeExternalHttpUrl(event.organizer.organizer?.websiteUrl);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8 bg-white">
      <div className="flex items-center justify-between text-xs">
        <Link
          to="/events"
          className="inline-flex items-center gap-1.5 text-gray-500 hover:text-gray-900 transition-colors font-medium"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Discover events</span>
        </Link>

        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            onClick={handleShare}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-[#2E3446] text-gray-700 dark:text-[#CBC6BC] hover:text-black dark:hover:text-[#F3F1EC] hover:bg-gray-50 dark:hover:bg-[#1F232D] transition-colors font-medium"
          >
            {copiedLink ? (
              <>
                <Check className="w-3.5 h-3.5 text-green-600 dark:text-emerald-400" />
                <span className="text-green-700 dark:text-emerald-400">Link copied</span>
              </>
            ) : (
              <>
                <Share2 className="w-3.5 h-3.5" />
                <span>Share</span>
              </>
            )}
          </button>
          {shareFallbackUrl && (
            <p
              role="status"
              className="text-[11px] font-mono text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-700/50 rounded px-2 py-1"
            >
              Clipboard unavailable. Copy link: {shareFallbackUrl}
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
        <div className="lg:col-span-7 space-y-6">
          <EventCoverImage
            src={event.coverImageUrl}
            alt={event.title}
            mode="natural"
            fallbackSrc="https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1600&q=85"
            containerClassName="rounded-lg border border-gray-200 bg-stone-100"
          >
            {isPreLaunch ? (
              <div className="absolute top-3 right-3 z-10">
                <span className="px-2.5 py-1 rounded bg-indigo-600 text-white font-mono font-bold text-xs uppercase">
                  Pre-launch
                </span>
              </div>
            ) : event.isSoldOut ? (
              <div className="absolute top-3 right-3 z-10">
                <span className="px-2.5 py-1 rounded bg-black text-white font-mono font-bold text-xs uppercase">
                  Sold Out
                </span>
              </div>
            ) : null}
          </EventCoverImage>

          <div className="space-y-2">
            <h1 className="font-display font-extrabold text-2xl sm:text-3xl md:text-4xl text-gray-900 tracking-tight leading-tight">
              {event.title}
            </h1>
            {event.tagline && (
              <p className="text-gray-500 text-base leading-relaxed">
                {event.tagline}
              </p>
            )}
          </div>

          <div className={`p-4 rounded-lg bg-gray-50 border border-gray-200 grid grid-cols-1 ${!event.hideGuestCount && typeof event.guestCount === 'number' && event.guestCount > 0 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'} gap-4 text-xs`}>
            <div className="space-y-1">
              <div className="text-gray-400 font-medium flex items-center gap-1.5 uppercase tracking-wider text-[11px]">
                <Calendar className="w-3.5 h-3.5" />
                <span>Date & Time</span>
              </div>
              <div className="font-semibold text-gray-900 text-sm">
                {new Date(event.startAt).toLocaleDateString('en-US', {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                })}
              </div>
              <div className="text-gray-500">
                {new Date(event.startAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} —{' '}
                {new Date(event.endAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} ({event.timezone})
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-gray-400 font-medium flex items-center justify-between uppercase tracking-wider text-[11px]">
                <span className="flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5" />
                  Venue
                </span>
                {safeMapSearchUrl && (
                  <a
                    href={safeMapSearchUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-gray-600 hover:text-black hover:underline flex items-center gap-0.5"
                  >
                    <span>Google Maps</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
              <div className="font-semibold text-gray-900 text-sm truncate">
                {event.venueName}
              </div>
              <div className="text-gray-500 truncate">
                {event.venueAddress}, {event.city}
              </div>
            </div>

            {!event.hideGuestCount && typeof event.guestCount === 'number' && event.guestCount > 0 && (
              <div className="space-y-1">
                <div className="text-gray-400 font-medium flex items-center gap-1.5 uppercase tracking-wider text-[11px]">
                  <Users className="w-3.5 h-3.5" />
                  <span>Guests Going</span>
                </div>
                <div className="font-semibold text-gray-900 text-sm">
                  {event.guestCount.toLocaleString()} {event.guestCount === 1 ? 'Guest' : 'Guests'}
                </div>
                <div className="text-gray-500">
                  Confirmed attendance
                </div>
              </div>
            )}
          </div>

          <div className="p-4 rounded-lg border border-gray-200 flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-3">
              {event.organizer.avatarUrl ? (
                <img
                  src={event.organizer.avatarUrl}
                  alt={event.organizer.name}
                  className="w-10 h-10 rounded-full object-cover border border-gray-200"
                />
              ) : (
                <div className="w-10 h-10 rounded-full bg-gray-100 border border-gray-200 flex items-center justify-center font-bold text-gray-700">
                  {event.organizer.name.charAt(0)}
                </div>
              )}
              <div>
                <span className="text-gray-400 text-[11px] block">Hosted by</span>
                <span className="font-bold text-gray-900 text-sm">
                  {event.organizer.organizer?.displayName || event.organizer.name}
                </span>
                {event.organizer.organizer?.bio && (
                  <p className="text-gray-500 text-xs line-clamp-1 mt-0.5">
                    {event.organizer.organizer.bio}
                  </p>
                )}
              </div>
            </div>

            {safeOrganizerWebsiteUrl && (
              <a
                href={safeOrganizerWebsiteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-gray-400 hover:text-black p-2 rounded hover:bg-gray-50"
                title="Organizer Website"
              >
                <ExternalLink className="w-4 h-4" />
              </a>
            )}
          </div>

          <div className="space-y-3 pt-2">
            <h2 className="font-bold text-lg text-gray-900">About this event</h2>
            <div className="text-gray-700 text-sm leading-relaxed whitespace-pre-line font-normal">
              {event.description}
            </div>
          </div>

          <div className="p-4 rounded-lg bg-gray-50 border border-gray-200 space-y-2 text-xs text-gray-600">
            <div className="font-semibold text-gray-900">Important Information</div>
            <div className="grid grid-cols-2 gap-2 text-xs pt-1">
              <div>Age Policy: <span className="text-gray-900 font-medium">{event.ageRestriction || '18+'}</span></div>
              <div>Dress Code: <span className="text-gray-900 font-medium">{event.dressCode || 'Open'}</span></div>
            </div>
            <p className="text-gray-500 pt-1 border-t border-gray-200 text-[11px]">
              Please have a digital or printed pass ready at the gate. Valid photo ID matching attendee name may be requested.
            </p>
          </div>

          {event.features && event.features.length > 0 && (
            <div className="space-y-4 pt-4 border-t border-gray-100">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-gray-900" />
                <h2 className="font-bold text-lg text-gray-900">Lineup & Features</h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {event.features.map((feature, idx) => (
                  <div
                    key={feature.id || feature.name + idx}
                    className="p-3.5 rounded-xl border border-gray-200 bg-gray-50/70 hover:bg-gray-50 transition-colors flex items-start gap-3"
                  >
                    {feature.imageUrl ? (
                      <img
                        src={feature.imageUrl}
                        alt={feature.name}
                        className="w-12 h-12 rounded-full object-cover border border-gray-300 shrink-0"
                      />
                    ) : (
                      <div className="w-12 h-12 rounded-full bg-stone-900 text-white flex items-center justify-center font-display font-bold text-sm shrink-0">
                        {feature.name.charAt(0).toUpperCase()}
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-bold text-gray-900 text-sm">{feature.name}</span>
                        <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-white border border-gray-200 text-gray-700">
                          {feature.type}
                        </span>
                      </div>
                      {feature.description && (
                        <p className="text-gray-500 text-xs mt-1 leading-relaxed">{feature.description}</p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {event.youtubeVideoId && (
            <div className="space-y-3 pt-4 border-t border-gray-100">
              <h2 className="font-bold text-lg text-gray-900">Featured Video</h2>
              <div className="aspect-video rounded-xl overflow-hidden border border-gray-200 bg-black shadow-xs">
                <iframe
                  src={getYouTubeEmbedUrl(event.youtubeVideoId)}
                  title={`${event.title} video`}
                  className="w-full h-full border-0"
                  allow="accelerometer; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              </div>
            </div>
          )}

          {event.galleryImages && event.galleryImages.length > 0 && (
            <div className="space-y-3 pt-4 border-t border-gray-100">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-lg text-gray-900 flex items-center gap-2">
                  <ImageIcon className="w-4 h-4 text-gray-900" />
                  <span>Event Gallery</span>
                </h2>
                <span className="text-xs font-mono text-gray-500">
                  {event.galleryImages.length} {event.galleryImages.length === 1 ? 'photo' : 'photos'}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {event.galleryImages.map((img, idx) => (
                  <button
                    key={img.id || img.imageUrl + idx}
                    type="button"
                    onClick={() => setActiveGalleryModalImage(img.imageUrl)}
                    className="group aspect-[4/3] rounded-lg overflow-hidden border border-gray-200 bg-gray-100 relative focus:outline-none focus:ring-2 focus:ring-black cursor-pointer text-left"
                  >
                    <img
                      src={img.imageUrl}
                      alt={`Gallery photo ${idx + 1}`}
                      className="w-full h-full object-cover transition-transform group-hover:scale-105 duration-300"
                    />
                    <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div id="tickets-panel" className="lg:col-span-5 space-y-4">
          <div className="border border-gray-200 rounded-lg p-5 sm:p-6 space-y-5 sticky top-20 bg-white">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <h2 className="font-bold text-lg text-gray-900">Tickets</h2>
              {isPreLaunch ? (
                <span className="px-2 py-0.5 rounded bg-indigo-600 text-white font-mono font-bold text-[10px] uppercase tracking-wider">
                  Pre-launch
                </span>
              ) : event.isSoldOut ? (
                <span className="px-2 py-0.5 rounded bg-black text-white font-mono font-bold text-[10px] uppercase tracking-wider">
                  Sold Out
                </span>
              ) : (
                <span className="text-xs text-gray-500">Official passes</span>
              )}
            </div>

            {isPreLaunch && (
              <>
                <div
                  data-testid="event-pre-launch-banner"
                  className="p-3.5 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-900 text-xs flex items-start gap-2"
                >
                  <Clock className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-bold uppercase font-mono tracking-wider text-[11px]">
                      Tickets Coming Soon
                    </div>
                    <p className="leading-relaxed text-indigo-800">
                      Ticket sales are not open yet. Ticket pricing and availability shown below are previews and may change before sales open.
                    </p>
                  </div>
                </div>

                <div
                  data-testid="pre-launch-registration-box"
                  className="p-4 rounded-lg bg-stone-50 border border-stone-200 space-y-3"
                >
                  <div className="space-y-0.5">
                    <h3 className="font-bold text-sm text-gray-900">
                      Get Notified When Tickets Go Live
                    </h3>
                    <p className="text-[11px] text-gray-600 leading-relaxed">
                      Join the event notification list for an email alert when ticket sales open. Signing up does not reserve a ticket or guarantee availability.
                    </p>
                  </div>

                  {preLaunchSuccess ? (
                    <div
                      data-testid="pre-launch-registration-success"
                      className="p-3 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-start gap-2"
                    >
                      <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      <div className="space-y-0.5">
                        <div className="font-semibold">
                          {preLaunchSuccess.alreadyRegistered
                            ? 'Already Registered'
                            : "You're on the list!"}
                        </div>
                        <p className="text-[11px] text-emerald-800 leading-relaxed">
                          {preLaunchSuccess.message}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <form
                      onSubmit={handleJoinPreLaunchWaitlist}
                      data-testid="pre-launch-registration-form"
                      className="space-y-2.5 text-xs"
                      noValidate
                    >
                      <div>
                        <label
                          htmlFor="pre-launch-full-name"
                          className="font-semibold text-gray-900 block text-xs mb-1"
                        >
                          Full name <span className="text-rose-500">*</span>
                        </label>
                        <input
                          id="pre-launch-full-name"
                          data-testid="pre-launch-name-input"
                          type="text"
                          placeholder="e.g. Jane Doe"
                          value={preLaunchName}
                          onChange={(e) => {
                            setPreLaunchName(e.target.value);
                            if (preLaunchError) setPreLaunchError(null);
                          }}
                          className="w-full px-3 py-2 rounded-md bg-white border border-gray-300 text-gray-900 placeholder-gray-400 text-xs focus:outline-none focus:border-gray-900"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="pre-launch-email"
                          className="font-semibold text-gray-900 block text-xs mb-1"
                        >
                          Email address <span className="text-rose-500">*</span>
                        </label>
                        <input
                          id="pre-launch-email"
                          data-testid="pre-launch-email-input"
                          type="email"
                          placeholder="e.g. jane@example.com"
                          value={preLaunchEmail}
                          onChange={(e) => {
                            setPreLaunchEmail(e.target.value);
                            if (preLaunchError) setPreLaunchError(null);
                          }}
                          className="w-full px-3 py-2 rounded-md bg-white border border-gray-300 text-gray-900 placeholder-gray-400 text-xs focus:outline-none focus:border-gray-900"
                        />
                      </div>

                      {preLaunchError && (
                        <div className="p-2.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-[11px] flex items-center gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                          <span>{preLaunchError}</span>
                        </div>
                      )}

                      <button
                        type="submit"
                        data-testid="pre-launch-submit-btn"
                        disabled={preLaunchSubmitting}
                        className="w-full py-2.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {preLaunchSubmitting ? 'Joining list...' : 'Notify Me When Tickets Drop'}
                      </button>
                    </form>
                  )}
                </div>
              </>
            )}

            {!isPreLaunch && event.isSoldOut && (
              <div
                data-testid="event-sold-out-banner"
                className="p-3.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-bold uppercase font-mono tracking-wider text-[11px]">
                    Sold Out
                  </div>
                  <p className="leading-relaxed">
                    Tickets for this event are sold out and are no longer available for purchase.
                  </p>
                </div>
              </div>
            )}

            {!isPreLaunch && hasActiveWaitlistOffer && offerInfo && (
              <div
                data-testid="waitlist-offer-banner"
                className="p-4 rounded-xl bg-amber-500/10 border-2 border-amber-500 text-stone-900 space-y-3 shadow-xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <Sparkles className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <h3 className="font-display font-bold text-sm uppercase text-amber-950">
                        Exclusive Waitlist Ticket Offer
                      </h3>
                      <p className="text-xs text-amber-900 leading-snug">
                        {offerInfo.quantity}x <strong>{offerInfo.tierName}</strong> pass(es) reserved for {offerInfo.customerName}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-600 text-white font-mono text-xs font-bold shrink-0 shadow-2xs">
                    <Clock className="w-3.5 h-3.5" />
                    <span>{formatCountdown(offerSecondsRemaining ?? 0)}</span>
                  </div>
                </div>
                {showDeclineConfirmation ? (
                  <div
                    data-testid="waitlist-offer-decline-confirm"
                    className="p-3 rounded-lg bg-white/90 border border-amber-300 space-y-2.5 text-xs text-stone-800"
                  >
                    <p className="font-semibold text-amber-950">
                      Decline this waitlist offer?
                    </p>
                    <p className="text-stone-600 leading-relaxed">
                      Confirming will immediately release your {offerInfo.quantity}x{' '}
                      <strong>{offerInfo.tierName}</strong> reservation to the next person in line.
                    </p>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setShowDeclineConfirmation(false)}
                        disabled={isDecliningOffer}
                        className="px-3 py-1.5 rounded-lg border border-stone-300 text-stone-700 hover:bg-stone-100 text-xs font-medium transition-colors cursor-pointer"
                      >
                        Keep Offer
                      </button>
                      <button
                        type="button"
                        data-testid="waitlist-offer-confirm-decline-btn"
                        onClick={handleDeclineOffer}
                        disabled={isDecliningOffer}
                        className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {isDecliningOffer ? 'Declining...' : 'Confirm Decline'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between text-xs text-amber-950 pt-2 border-t border-amber-200">
                    <span>
                      Total:{' '}
                      <strong data-testid="waitlist-offer-total">
                        {formatPrice(offerInfo.totalInCents, offerInfo.currency)}
                      </strong>
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="waitlist-offer-decline-btn"
                        onClick={() => setShowDeclineConfirmation(true)}
                        disabled={isDecliningOffer}
                        className="px-3 py-1.5 rounded-lg border border-amber-300 text-amber-900 hover:bg-amber-100 text-xs font-medium transition-colors cursor-pointer"
                      >
                        Decline Offer
                      </button>
                      <button
                        type="button"
                        data-testid="waitlist-offer-claim-btn"
                        onClick={handleProceedToCheckout}
                        disabled={isReserving}
                        className="px-4 py-1.5 rounded-lg bg-stone-900 hover:bg-black text-white text-xs font-bold transition-colors cursor-pointer"
                      >
                        {isReserving ? 'Reserving...' : 'Claim & Checkout'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {offerTokenParam && ((offerSecondsRemaining !== null && offerSecondsRemaining <= 0) || offerError) && (
              <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">Waitlist Offer Unavailable</div>
                  <p className="mt-0.5 text-rose-700 leading-relaxed">
                    {offerError || 'Your purchase window has expired. The reserved tickets have been released to the next eligible person in queue.'}
                  </p>
                </div>
              </div>
            )}

            {offerDeclinedMessage && (
              <div className="p-3.5 rounded-xl bg-stone-100 border border-stone-300 text-stone-800 text-xs flex items-start gap-2.5">
                <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">Offer Declined</div>
                  <p className="mt-0.5 text-stone-600 leading-relaxed">{offerDeclinedMessage}</p>
                </div>
              </div>
            )}

            <div className="space-y-3">
              {visibleTicketTiers.length === 0 ? (
                <div className="p-4 rounded-lg border border-dashed border-gray-200 bg-gray-50 text-center text-xs text-gray-500">
                  Tickets are not currently available for this event.
                </div>
              ) : (
                visibleTicketTiers.map((tier: TicketTier) => {
                  const qty = selectedQuantities[tier.id] || 0;
                  const isSalesDisabled = Boolean(tier.salesDisabled) || tier.status === 'PAUSED';
                  const now = new Date();
                  const isSalesPending = Boolean(tier.salesStartAt && new Date(tier.salesStartAt) > now);
                  const isSalesEnded = Boolean(tier.salesEndAt && new Date(tier.salesEndAt) < now);
                  const isSoldOut =
                    Boolean(event.isSoldOut) ||
                    Boolean(tier.isSoldOut) ||
                    tier.status === 'SOLD_OUT' ||
                    (tier.remainingCapacity !== undefined && tier.remainingCapacity <= 0) ||
                    (tier.isAvailable === false && !isSalesDisabled && !isSalesPending && !isSalesEnded);
                  const isPurchasable =
                    !isPreLaunch &&
                    !isSalesDisabled &&
                    !isSoldOut &&
                    !isSalesPending &&
                    !isSalesEnded &&
                    tier.status === 'ACTIVE';
                  const canJoinWaitlist =
                    tier.canJoinWaitlist !== undefined
                      ? Boolean(tier.canJoinWaitlist)
                      : !isPreLaunch &&
                        !isSalesDisabled &&
                        isSoldOut &&
                        Boolean(tier.waitlistEnabled) &&
                        !isSalesEnded;

                  const formatTimeInEventTz = (dateString?: string | null) => {
                    if (!dateString) return '';
                    try {
                      return new Intl.DateTimeFormat('en-US', {
                        timeZone: event.timezone || 'UTC',
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      }).format(new Date(dateString));
                    } catch {
                      return new Date(dateString).toLocaleString();
                    }
                  };

                  if (isPreLaunch) {
                    return (
                      <div
                        key={tier.id}
                        data-testid={`public-ticket-tier-${tier.id}`}
                        className="p-3.5 rounded-lg border border-indigo-200/80 bg-indigo-50/20"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="space-y-0.5 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-gray-900 text-sm">
                                {tier.name}
                              </span>
                              <span className="text-[10px] text-indigo-800 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded font-mono font-bold uppercase tracking-wider">
                                Preview
                              </span>
                            </div>

                            {tier.description && (
                              <p className="text-xs text-gray-500 leading-snug">
                                {tier.description}
                              </p>
                            )}

                            {(tier.validityStartAt || tier.validityEndAt) && (
                              <div className="text-[11px] font-mono text-indigo-800 bg-indigo-50/80 border border-indigo-200/80 rounded px-2 py-0.5 mt-1 inline-flex items-center gap-1">
                                <span>Entry validity:</span>
                                <span className="font-semibold">
                                  {tier.validityStartAt && tier.validityEndAt
                                    ? `${formatTimeInEventTz(tier.validityStartAt)} – ${formatTimeInEventTz(tier.validityEndAt)}`
                                    : tier.validityStartAt
                                    ? `From ${formatTimeInEventTz(tier.validityStartAt)}`
                                    : `Until ${formatTimeInEventTz(tier.validityEndAt)}`}
                                </span>
                              </div>
                            )}

                            <div className="pt-1 font-semibold text-gray-900 text-xs">
                              {formatPrice(
                                tier.displayPriceInCents ?? calculateDisplayPriceFromGross(tier.priceInCents),
                                tier.currency
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={tier.id}
                      data-testid={`public-ticket-tier-${tier.id}`}
                      className={`p-3.5 rounded-lg border transition-colors ${
                        qty > 0
                          ? 'bg-gray-50 border-gray-900'
                          : isPurchasable
                          ? 'border-gray-200 hover:border-gray-300'
                          : canJoinWaitlist
                          ? 'bg-amber-50/20 border-amber-200/60'
                          : 'bg-gray-50/60 border-gray-200 opacity-75'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-0.5 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-gray-900 text-sm">
                              {tier.name}
                            </span>
                            {isSalesDisabled ? (
                              <span className="text-[10px] text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded font-mono font-bold uppercase tracking-wider">
                                Sales unavailable
                              </span>
                            ) : isSoldOut ? (
                              <span className="text-[10px] text-red-600 font-bold uppercase tracking-wider">
                                Sold out
                              </span>
                            ) : isSalesPending ? (
                              <span className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded font-mono font-bold uppercase tracking-wider">
                                Sales start {formatTimeInEventTz(tier.salesStartAt)}
                              </span>
                            ) : isSalesEnded ? (
                              <span className="text-[10px] text-stone-500 bg-stone-100 border border-stone-200 px-2 py-0.5 rounded font-mono font-bold uppercase tracking-wider">
                                Sales ended
                              </span>
                            ) : null}
                          </div>

                          {tier.description && (
                            <p className="text-xs text-gray-500 leading-snug">
                              {tier.description}
                            </p>
                          )}

                          {isSalesDisabled && (
                            <p className="text-[11px] text-amber-800/90 leading-snug">
                              New ticket sales are currently disabled by the organizer.
                            </p>
                          )}

                          {(tier.validityStartAt || tier.validityEndAt) && (
                            <div className="text-[11px] font-mono text-indigo-800 bg-indigo-50/80 border border-indigo-200/80 rounded px-2 py-0.5 mt-1 inline-flex items-center gap-1">
                              <span>Entry validity:</span>
                              <span className="font-semibold">
                                {tier.validityStartAt && tier.validityEndAt
                                  ? `${formatTimeInEventTz(tier.validityStartAt)} – ${formatTimeInEventTz(tier.validityEndAt)}`
                                  : tier.validityStartAt
                                  ? `From ${formatTimeInEventTz(tier.validityStartAt)}`
                                  : `Until ${formatTimeInEventTz(tier.validityEndAt)}`}
                              </span>
                            </div>
                          )}

                          <div className="pt-1 font-semibold text-gray-900 text-xs">
                            {formatPrice(
                              tier.displayPriceInCents ?? calculateDisplayPriceFromGross(tier.priceInCents),
                              tier.currency
                            )}
                          </div>
                        </div>

                        {isPurchasable ? (
                          <div className="flex items-center gap-1.5 bg-gray-50 border border-gray-200 rounded-md p-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => updateQuantity(tier.id, -1, tier.maxPerOrder)}
                              disabled={qty === 0 || isReserving}
                              className="w-6 h-6 rounded flex items-center justify-center text-gray-600 hover:text-black hover:bg-gray-200 disabled:opacity-20 cursor-pointer"
                              aria-label={`Decrease ${tier.name}`}
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <span className="w-5 text-center text-xs font-bold text-gray-900">
                              {qty}
                            </span>
                            <button
                              type="button"
                              onClick={() => updateQuantity(tier.id, 1, Math.min(tier.maxPerOrder, tier.remainingCapacity || 10))}
                              disabled={isReserving || qty >= (tier.remainingCapacity || tier.maxPerOrder)}
                              className="w-6 h-6 rounded flex items-center justify-center text-gray-600 hover:text-black hover:bg-gray-200 disabled:opacity-20 cursor-pointer"
                              aria-label={`Increase ${tier.name}`}
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                          </div>
                        ) : canJoinWaitlist ? (
                          <button
                            type="button"
                            onClick={() => setWaitlistModalTier(tier)}
                            className="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-black text-white text-xs font-bold flex items-center gap-1.5 shrink-0 transition-colors shadow-2xs cursor-pointer"
                          >
                            <Clock className="w-3.5 h-3.5 text-amber-400" />
                            <span>Join waitlist</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {ticketsError && (
              <div className="p-2.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                <span>{ticketsError}</span>
              </div>
            )}

            {!isPreLaunch && (!event.isSoldOut || hasActiveWaitlistOffer) && (
              <form onSubmit={handleProceedToCheckout} className="space-y-3 pt-3 border-t border-gray-100 text-xs" noValidate>
              <div className="space-y-2">
                <div>
                  <label htmlFor="attendee-name" className="font-semibold text-gray-900 block text-xs mb-1">
                    Full name
                  </label>
                  <input
                    id="attendee-name"
                    type="text"
                    placeholder="e.g. Jane Doe"
                    value={attendeeName}
                    onChange={(e) => {
                      setAttendeeName(e.target.value);
                      if (nameError) setNameError(null);
                      if (checkoutError) setCheckoutError(null);
                    }}
                    className={`w-full px-3 py-2 rounded-md bg-white border text-gray-900 placeholder-gray-400 text-xs focus:outline-none transition-colors ${
                      nameError
                        ? 'border-rose-400 focus:border-rose-500 bg-rose-50/20'
                        : 'border-gray-300 focus:border-gray-900'
                    }`}
                  />
                  {nameError && (
                    <p className="text-[11px] text-rose-600 font-medium mt-1">{nameError}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="attendee-email" className="font-semibold text-gray-900 block text-xs mb-1">
                    Email address <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="attendee-email"
                    type="email"
                    placeholder="e.g. jane@example.com"
                    value={attendeeEmail}
                    onChange={(e) => {
                      setAttendeeEmail(e.target.value);
                      if (emailError) setEmailError(null);
                      if (checkoutError) setCheckoutError(null);
                    }}
                    className={`w-full px-3 py-2 rounded-md bg-white border text-gray-900 placeholder-gray-400 text-xs focus:outline-none transition-colors ${
                      emailError
                        ? 'border-rose-400 focus:border-rose-500 bg-rose-50/20'
                        : 'border-gray-300 focus:border-gray-900'
                    }`}
                  />
                  {emailError && (
                    <p className="text-[11px] text-rose-600 font-medium mt-1">{emailError}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="attendee-phone" className="font-semibold text-gray-900 block text-xs mb-1">
                    Phone number <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="attendee-phone"
                    type="tel"
                    placeholder="e.g. +1 (555) 000-0000"
                    value={attendeePhone}
                    onChange={(e) => {
                      setAttendeePhone(e.target.value);
                      if (phoneError) setPhoneError(null);
                      if (checkoutError) setCheckoutError(null);
                    }}
                    className={`w-full px-3 py-2 rounded-md bg-white border text-gray-900 placeholder-gray-400 text-xs focus:outline-none transition-colors ${
                      phoneError
                        ? 'border-rose-400 focus:border-rose-500 bg-rose-50/20'
                        : 'border-gray-300 focus:border-gray-900'
                    }`}
                  />
                  {phoneError ? (
                    <p className="text-[11px] text-rose-600 font-medium mt-1">{phoneError}</p>
                  ) : (
                    <p className="text-[10px] text-gray-400 mt-1">Accepts US and international numbers with country code.</p>
                  )}
                </div>

                <div className="pt-1">
                  <label className="flex items-start gap-2.5 cursor-pointer select-none text-xs text-gray-600">
                    <input
                      id="marketing-consent-checkbox"
                      type="checkbox"
                      checked={marketingConsent}
                      onChange={(e) => setMarketingConsent(e.target.checked)}
                      className="mt-0.5 rounded border-gray-300 text-gray-900 focus:ring-gray-900 h-3.5 w-3.5"
                    />
                    <span className="text-[11px] leading-relaxed text-gray-600">
                      Keep me updated with news, announcements, and future events from this organizer (optional).
                    </span>
                  </label>
                </div>
              </div>

              {totalTickets > 0 && (
                <div className="p-3 rounded-lg bg-gray-50 border border-gray-200/80 space-y-2 text-xs">
                  <div className="flex justify-between text-gray-600">
                    <span>
                      Ticket price{totalTickets > 1 ? ` (${totalTickets} tickets)` : ''}
                    </span>
                    <span className="font-semibold text-gray-900 font-mono">
                      {checkoutFees.ticketSubtotalInCents === 0
                        ? 'Free'
                        : formatPriceWithCents(checkoutFees.ticketSubtotalInCents, event.currency)}
                    </span>
                  </div>

                  {checkoutFees.customerServiceFeeInCents > 0 && (
                    <div className="flex justify-between text-gray-600">
                      <span>Service fee</span>
                      <span className="font-semibold text-gray-900 font-mono">
                        {formatPriceWithCents(checkoutFees.customerServiceFeeInCents, event.currency)}
                      </span>
                    </div>
                  )}

                  <div className="pt-2 flex items-center justify-between text-sm font-bold text-gray-900 border-t border-gray-200">
                    <span>Total</span>
                    <span className="text-base font-mono text-gray-900">
                      {totalInCents === 0
                        ? 'Free'
                        : formatPriceWithCents(totalInCents, event.currency)}
                    </span>
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={isReserving}
                className="w-full py-2.5 rounded-md bg-gray-900 hover:bg-black text-white font-semibold text-xs transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {isReserving ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    <span>{isFreeCheckout ? 'Completing registration...' : 'Preparing checkout...'}</span>
                  </>
                ) : isFreeCheckout ? (
                  <span>Complete free registration · Free</span>
                ) : (
                  <span>Continue to payment · {formatPrice(totalInCents, event.currency)}</span>
                )}
              </button>
              </form>
            )}

            {checkoutError && (
              <div className="p-3 rounded-md bg-rose-50 border border-rose-200 text-rose-800 text-xs space-y-1">
                <div className="font-semibold">Checkout Unavailable</div>
                <div className="text-[11px] leading-relaxed">{checkoutError}</div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="fixed bottom-0 left-0 right-0 z-40 lg:hidden p-3 bg-white border-t border-gray-200 shadow-md">
        <div className="flex items-center justify-between gap-4 max-w-md mx-auto">
          <div>
            <div className="text-[10px] text-gray-500">
              {isPreLaunch
                ? 'Pre-launch'
                : event.isSoldOut
                ? 'Availability'
                : totalTickets > 0
                ? `${totalTickets} ticket(s) selected`
                : 'Price'}
            </div>
            <div className="text-sm font-bold text-gray-900">
              {isPreLaunch
                ? 'Coming Soon'
                : event.isSoldOut
                ? 'Sold Out'
                : totalTickets > 0
                ? formatPrice(totalInCents, event.currency)
                : `From ${formatPrice(event.minPriceInCents, event.currency)}`}
            </div>
          </div>

          <button
            type="button"
            disabled={isPreLaunch || Boolean(event.isSoldOut)}
            onClick={() => {
              if (isPreLaunch || event.isSoldOut) return;
              const el = document.getElementById('tickets-panel');
              if (el) {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }
            }}
            className="px-4 py-2 rounded-md bg-gray-900 text-white font-semibold text-xs hover:bg-black disabled:opacity-50 disabled:pointer-events-none"
          >
            {isPreLaunch
              ? 'Coming Soon'
              : event.isSoldOut
              ? 'Sold Out'
              : totalTickets > 0
              ? isFreeCheckout
                ? 'Register · Free'
                : `Continue · ${formatPrice(totalInCents, event.currency)}`
              : 'Select Tickets'}
          </button>
        </div>
      </div>

      {event && !isPreLaunch && (
        <CheckoutDialog
          isOpen={isCheckoutOpen}
          onClose={handleCloseCheckout}
          event={event}
          selectedItems={selectedItems}
          attendeeName={attendeeName}
          attendeeEmail={attendeeEmail}
          attendeePhone={attendeePhone}
          onUpdateAttendee={handleUpdateAttendee}
          totalInCents={totalInCents}
          currency={event.currency || 'USD'}
          paymentSession={paymentSession}
          formatPrice={formatPrice}
          onSessionExpired={handleSessionExpired}
        />
      )}

      {waitlistModalTier && event && !isPreLaunch && (
        <JoinWaitlistDialog
          isOpen={Boolean(waitlistModalTier)}
          onClose={() => setWaitlistModalTier(null)}
          tier={waitlistModalTier}
          eventSlug={event.slug}
          initialName={attendeeName}
          initialEmail={attendeeEmail}
          initialPhone={attendeePhone}
          formatPrice={formatPrice}
        />
      )}

      {activeGalleryModalImage && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4 backdrop-blur-xs"
          onClick={() => setActiveGalleryModalImage(null)}
        >
          <div className="relative max-w-4xl max-h-[90vh]" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setActiveGalleryModalImage(null)}
              className="absolute -top-10 right-0 text-white hover:text-stone-300 p-1 cursor-pointer"
            >
              <X className="w-6 h-6" />
            </button>
            <img
              src={activeGalleryModalImage}
              alt="Enlarged gallery photo"
              className="max-h-[85vh] max-w-full rounded-lg object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
};
