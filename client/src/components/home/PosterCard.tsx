import React from 'react';
import { Link } from 'react-router-dom';
import { Event } from '../../types';
import { EventCoverImage } from '../events/EventCoverImage';
import { formatDiscoveryPriceLabel } from '../../lib/fees';

interface PosterCardProps {
  event: Event;
  isElevated?: boolean;
  onHover?: () => void;
  onLeave?: () => void;
  index?: number;
}

export const PosterCard: React.FC<PosterCardProps> = ({
  event,
  isElevated = false,
  onHover,
  onLeave,
  index = 0,
}) => {

  const formatPosterDate = (dateString: string) => {
    const d = new Date(dateString);
    const day = d.getDate().toString().padStart(2, '0');
    const month = d.toLocaleDateString('en-US', { month: 'long' }).toUpperCase();
    const year = d.getFullYear();
    return `${day} ${month} || ${year}`;
  };

  const isPreLaunch = event.status === 'PRE_LAUNCH' || Boolean(event.isPreLaunch);
  const venueLabel = event.venueName ? event.venueName.split(',')[0].toUpperCase() : event.city.toUpperCase();

  return (
    <Link
      to={`/events/${event.slug}`}
      onMouseEnter={onHover}
      onMouseLeave={onLeave}
      className={`group block text-left transition-all duration-500 ease-out focus:outline-none select-none relative ${isElevated
          ? '-translate-y-3 sm:-translate-y-5 z-20'
          : 'translate-y-0 hover:-translate-y-2 z-10'
        }`}
      style={{
        animationDelay: `${index * 80}ms`,
      }}
    >
      <div
        className={`rounded-sm transition-all duration-500 ease-out p-2.5 sm:p-3 relative ${isElevated
            ? 'bg-[#EAE4D9] dark:bg-[#171922] border border-[#DDD5C7] dark:border-[#2E3446] shadow-[0_25px_45px_-12px_rgba(40,30,20,0.22)] dark:shadow-[0_25px_45px_-12px_rgba(0,0,0,0.65)]'
            : 'bg-transparent border border-transparent hover:bg-[#F2ECE1]/60 dark:hover:bg-[#1A1D27] hover:border-[#E2DAD0] dark:hover:border-[#2A2F3D]'
          }`}
      >
        <EventCoverImage
          src={event.coverImageUrl}
          alt={event.title}
          mode="poster"
          loading="lazy"
          containerClassName="border border-stone-200/80 dark:border-[#2E3446] shadow-inner"
          imgClassName="group-hover:scale-[1.04] transition-transform duration-700 ease-out"
        >
          {isPreLaunch ? (
            <div className="absolute top-2.5 right-2.5 z-10">
              <span className="px-2 py-0.5 rounded bg-indigo-950/90 text-indigo-100 border border-indigo-400/40 font-mono text-[10px] font-bold uppercase tracking-wider">
                Pre-launch
              </span>
            </div>
          ) : event.isSoldOut ? (
            <div className="absolute top-2.5 right-2.5 z-10">
              <span className="px-2 py-0.5 rounded bg-black/90 text-white font-mono text-[10px] font-bold uppercase tracking-wider">
                Sold Out
              </span>
            </div>
          ) : null}

          <div className="absolute inset-0 pointer-events-none border border-black/10 z-10" />
        </EventCoverImage>

        <div className="pt-2.5 sm:pt-3 pb-2 sm:pb-2.5 space-y-1 sm:space-y-1.5">
          <h3
            className="font-display font-black text-sm sm:text-base text-stone-900 dark:text-[#F3F1EC] uppercase tracking-tight leading-snug line-clamp-2 break-words group-hover:text-stone-700 dark:group-hover:text-white transition-colors"
            title={event.title}
          >
            {event.title}
          </h3>

          <div className="font-display font-bold text-[11px] sm:text-xs tracking-wider text-stone-700 dark:text-[#CBC6BC] uppercase">
            {formatPosterDate(event.startAt)}
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-widest text-stone-600 dark:text-[#CBC6BC] font-bold truncate pt-0.5">
            <span className="truncate max-w-[170px]">{venueLabel}</span>
            <span className="text-[10px] text-stone-500 dark:text-[#9B958C] font-normal">
              {formatDiscoveryPriceLabel(event)}
            </span>
          </div>
        </div>

        {isElevated && (
          <div className="absolute bottom-1.5 sm:bottom-2 right-2.5 sm:right-3 text-[#96846D] dark:text-[#C4B299] pointer-events-none select-none text-[11px] leading-none">
            ✦
          </div>
        )}
      </div>
    </Link>
  );
};
