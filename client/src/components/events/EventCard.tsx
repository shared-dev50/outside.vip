import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Check, Share2 } from 'lucide-react';
import { Event } from '../../types';
import { EventCoverImage } from './EventCoverImage';
import { buildPublicEventPath, copyPublicEventUrl } from '../../lib/socialSharing';
import { formatDiscoveryPriceLabel } from '../../lib/fees';

interface EventCardProps {
  event: Event;
  aspectRatio?: '4/5' | '16/10' | '4/3' | '3/2';
  priority?: boolean;
}

export const EventCard: React.FC<EventCardProps> = ({
  event,
  aspectRatio = '4/5',
}) => {
  const [shareState, setShareState] = useState<'idle' | 'copied' | 'error'>('idle');
  const [shareFallbackUrl, setShareFallbackUrl] = useState<string | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const isPreLaunch = event.status === 'PRE_LAUNCH' || Boolean(event.isPreLaunch);
  const eventPath = buildPublicEventPath(event.slug);

  const handleShare = async () => {
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
    }

    const { url, copied } = await copyPublicEventUrl(event.slug);
    if (copied) {
      setShareFallbackUrl(null);
      setShareState('copied');
      resetTimerRef.current = setTimeout(() => setShareState('idle'), 2000);
    } else {
      setShareFallbackUrl(url);
      setShareState('error');
      resetTimerRef.current = setTimeout(() => setShareState('idle'), 4000);
    }
  };

  // Formats date parts: "SUN", "18", "APR 24"
  const getBadgeDate = (dateString: string) => {
    const d = new Date(dateString);
    const weekday = d.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
    const day = d.getDate();
    const month = d.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
    const year = d.getFullYear().toString().slice(-2);
    return { weekday, day, monthYear: `${month} ${year}` };
  };

  const { weekday, day, monthYear } = getBadgeDate(event.startAt);
  const venueShort = event.venueName ? event.venueName.split(',')[0].trim() : event.city;

  const aspectClass =
    aspectRatio === '4/3'
      ? 'aspect-[4/3]'
      : aspectRatio === '3/2'
      ? 'aspect-[3/2]'
      : 'aspect-[16/10]';

  return (
    <article className="group flex flex-col justify-between text-left transition-all duration-300 rounded-lg p-2.5 sm:p-3 bg-white dark:bg-[#15171E] border border-stone-200/80 dark:border-[#2A2F3D] hover:border-stone-400 dark:hover:border-[#49526B] hover:shadow-md dark:hover:bg-[#191C25]">
      <Link
        to={eventPath}
        className="space-y-3.5 block focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-900 dark:focus-visible:ring-[#F3F1EC] rounded-md"
      >
        <EventCoverImage
          src={event.coverImageUrl}
          alt={event.title}
          mode={aspectRatio === '4/5' ? 'poster' : 'fixed'}
          loading="lazy"
          containerClassName={
            aspectRatio === '4/5'
              ? 'rounded-md border border-stone-200/60 dark:border-[#2E3446]'
              : `${aspectClass} w-full rounded-md bg-stone-900`
          }
          imgClassName="group-hover:scale-[1.03] transition-transform duration-500 ease-out"
        >
          {isPreLaunch ? (
            <div className="absolute top-2.5 right-2.5 z-10">
              <span className="px-2 py-0.5 rounded bg-indigo-950/90 text-indigo-100 border border-indigo-400/40 font-mono text-[10px] font-bold uppercase tracking-wider backdrop-blur-xs">
                Pre-launch
              </span>
            </div>
          ) : event.isSoldOut ? (
            <div className="absolute top-2.5 right-2.5 z-10">
              <span className="px-2 py-0.5 rounded bg-black/90 text-white font-mono text-[10px] font-bold uppercase tracking-wider backdrop-blur-xs">
                Sold Out
              </span>
            </div>
          ) : null}

          <div className="absolute inset-0 pointer-events-none border border-black/10 rounded-md z-10" />
        </EventCoverImage>

        <div>
          <div className="inline-flex flex-col items-center justify-center border border-stone-300/90 dark:border-[#3A4154] rounded-sm overflow-hidden bg-white dark:bg-[#1C1F28] shadow-xs w-11 text-center select-none">
            <div className="w-full bg-[#EFECE5] dark:bg-[#242834] text-[#5C5346] dark:text-[#CBC6BC] font-mono text-[9px] font-bold uppercase py-0.5 border-b border-stone-200/90 dark:border-[#2E3446] tracking-wider">
              {weekday}
            </div>
            <div className="font-display font-black text-stone-900 dark:text-[#F3F1EC] text-base leading-none py-1">
              {day}
            </div>
            <div className="w-full font-mono text-[8px] font-bold text-stone-500 dark:text-[#9B958C] uppercase tracking-tight pb-1">
              {monthYear}
            </div>
          </div>
        </div>

        <div className="space-y-1">
          <h2 className="font-display font-black text-lg sm:text-xl text-stone-900 dark:text-[#F3F1EC] uppercase tracking-tight leading-tight line-clamp-2 group-hover:text-stone-700 dark:group-hover:text-white transition-colors">
            {event.title}
          </h2>
          <p className="text-xs text-stone-500 dark:text-[#9B958C] font-sans line-clamp-1">
            {event.tagline || event.description || `Presented by Sol Collective`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span className="inline-block px-2.5 py-0.5 rounded-full border border-stone-300 dark:border-[#2E3446] bg-[#FAF8F5] dark:bg-[#1F232D] text-stone-700 dark:text-[#CBC6BC] text-[10px] font-mono uppercase font-semibold">
            {event.city}
          </span>
          <span className="inline-block px-2.5 py-0.5 rounded-full border border-stone-300 dark:border-[#2E3446] bg-[#FAF8F5] dark:bg-[#1F232D] text-stone-700 dark:text-[#CBC6BC] text-[10px] font-mono uppercase font-semibold truncate max-w-[150px]">
            {venueShort}
          </span>
        </div>
      </Link>

      <div className="pt-4 mt-3 border-t border-stone-200/80 dark:border-[#2A2F3D] space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Link
              to={eventPath}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#1C1F28] hover:bg-stone-900 dark:hover:bg-[#F3F1EC] hover:text-white dark:hover:text-[#121318] hover:border-stone-900 dark:hover:border-[#F3F1EC] text-stone-900 dark:text-[#F3F1EC] text-xs font-mono uppercase font-bold tracking-wider transition-all duration-200 shadow-2xs focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-900 dark:focus-visible:ring-[#F3F1EC]"
            >
              <span>{isPreLaunch ? 'Preview Event' : 'Find Tickets'}</span>
              <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
            </Link>

            <button
              type="button"
              onClick={handleShare}
              aria-label={`Copy link for ${event.title}`}
              title={shareState === 'copied' ? 'Link copied' : 'Copy event link'}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border text-[11px] font-mono font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-900 dark:focus-visible:ring-[#F3F1EC] ${
                shareState === 'copied'
                  ? 'border-emerald-300 dark:border-emerald-700/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                  : shareState === 'error'
                  ? 'border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300'
                  : 'border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#1C1F28] text-stone-600 dark:text-[#CBC6BC] hover:text-stone-900 dark:hover:text-[#F3F1EC] hover:border-stone-400 dark:hover:border-[#49526B] hover:bg-stone-50 dark:hover:bg-[#242834]'
              }`}
            >
              {shareState === 'copied' ? (
                <>
                  <Check className="w-3.5 h-3.5 shrink-0" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Share2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{shareState === 'error' ? 'Failed' : 'Share'}</span>
                </>
              )}
            </button>
          </div>

          <span className="text-xs font-mono font-bold text-stone-600 dark:text-[#CBC6BC]">
            {formatDiscoveryPriceLabel(event)}
          </span>
        </div>

        {shareState === 'error' && shareFallbackUrl && (
          <p
            role="status"
            className="text-[10px] font-mono text-amber-800 dark:text-amber-300 break-all"
          >
            Copy failed. Link: {shareFallbackUrl}
          </p>
        )}
      </div>
    </article>
  );
};

