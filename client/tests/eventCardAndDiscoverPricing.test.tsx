import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EventCard } from '../src/components/events/EventCard';
import { PosterCard } from '../src/components/home/PosterCard';
import { DiscoverPage } from '../src/pages/DiscoverPage';
import {
  formatCents,
  formatPrice,
  formatDiscoveryPriceLabel,
  normalizeCurrencyCode,
} from '../src/lib/fees';
import { Event } from '../src/types';

function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: 'evt-disc-001',
    slug: 'sol-sunset-sessions',
    organizerId: 'org-001',
    organizer: {
      id: 'org-001',
      name: 'Sol Collective',
      avatarUrl: null,
    },
    title: 'Sol Sunset Sessions',
    tagline: 'Afro-house by the coast',
    description: 'Open-air sunset gathering.',
    category: 'MUSIC',
    status: 'PUBLISHED',
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Bofa Beach Club',
    venueAddress: 'Bofa Road, Kilifi',
    city: 'Kilifi',
    country: 'Kenya',
    startAt: '2026-12-20T16:00:00.000Z',
    endAt: '2026-12-20T23:00:00.000Z',
    timezone: 'Africa/Nairobi',
    isSoldOut: false,
    isFeatured: false,
    minPriceInCents: 2500,
    currency: 'USD',
    ticketTiers: [],
    ...overrides,
  };
}

describe('Discover & Shared Price Formatting Null-Currency Crash Fix', () => {
  describe('1. normalizeCurrencyCode, formatPrice & formatCents boundary behavior', () => {
    it('formats valid KES and other valid ISO currencies without changing event currency semantics', () => {
      expect(formatPrice(250000, 'KES')).toBe(
        new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: 'KES',
          maximumFractionDigits: 0,
        }).format(2500)
      );
      expect(formatPrice(250000, ' kes ')).toBe(
        new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: 'KES',
          maximumFractionDigits: 0,
        }).format(2500)
      );
      expect(formatPrice(4500, 'USD')).toBe('$45');
      expect(formatPrice(3000, 'EUR')).toBe('€30');
      expect(formatPrice(3000, 'GBP')).toBe('£30');
      expect(formatCents(2000, 'KES')).toBe(
        new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: 'KES',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(20)
      );
    });

    it('never throws RangeError on null, undefined, empty, or malformed currency codes', () => {
      expect(normalizeCurrencyCode(null)).toBe('USD');
      expect(normalizeCurrencyCode(undefined)).toBe('USD');
      expect(normalizeCurrencyCode('')).toBe('USD');
      expect(normalizeCurrencyCode('   ')).toBe('USD');
      expect(normalizeCurrencyCode('INVALID')).toBe('USD');
      expect(normalizeCurrencyCode('US')).toBe('USD');
      expect(normalizeCurrencyCode('123')).toBe('USD');

      expect(() => formatPrice(2500, null)).not.toThrow();
      expect(() => formatPrice(2500, undefined)).not.toThrow();
      expect(() => formatPrice(2500, '')).not.toThrow();
      expect(() => formatPrice(2500, '   ')).not.toThrow();
      expect(() => formatPrice(2500, 'INVALID')).not.toThrow();
      expect(() => formatPrice(2500, 'ZZZ')).not.toThrow();
      expect(() => formatCents(2500, null)).not.toThrow();
      expect(() => formatCents(2500, '')).not.toThrow();
      expect(() => formatCents(2500, 'BAD_CODE')).not.toThrow();

      expect(formatPrice(2500, null)).toBe('$25');
      expect(formatPrice(2500, '')).toBe('$25');
      expect(formatPrice(2500, 'INVALID')).toBe('$25');
    });

    it('keeps null/hidden pricing distinct rather than rendering Free or $0 while preserving explicit 0 as Free', () => {
      expect(formatPrice(null, null)).toBe('—');
      expect(formatPrice(null, 'USD', { hiddenLabel: 'Private' })).toBe('Private');
      expect(formatPrice(Number.NaN, 'USD')).toBe('—');
      expect(formatPrice(0, 'KES')).toBe('Free');
      expect(formatPrice(0, null)).toBe('Free');

      expect(
        formatDiscoveryPriceLabel({
          isPasswordProtected: true,
          isLocked: true,
          minPriceInCents: null,
          currency: null,
          isSoldOut: null,
        })
      ).toBe('Private');
      expect(
        formatDiscoveryPriceLabel({
          isPasswordProtected: true,
          isLocked: true,
          minPriceInCents: undefined,
          currency: null,
          isSoldOut: false,
        })
      ).toBe('Private');
    });
  });

  describe('2. EventCard & PosterCard Rendering with Null/Malformed Currency & Protected Events', () => {
    it('renders EventCard without crashing when currency and minPriceInCents are null (password-protected discovery event)', () => {
      const lockedEvent = makeEvent({
        id: 'evt-locked',
        title: 'Secret Penthouse Soiree',
        isPasswordProtected: true,
        isLocked: true,
        hasAccess: false,
        minPriceInCents: null,
        currency: null,
        isSoldOut: null,
      });

      const html = renderToString(
        <MemoryRouter>
          <EventCard event={lockedEvent} />
        </MemoryRouter>
      );

      expect(html).toContain('Secret Penthouse Soiree');
      expect(html).toContain('Private');
      expect(html).not.toContain('Free');
      expect(html).not.toContain('$0');
    });

    it('renders EventCard and PosterCard cleanly with KES, USD, empty/invalid currency fallback, Free, and SOLD OUT', () => {
      const kesEvent = makeEvent({
        id: 'evt-kes',
        title: 'Nairobi Rhythm',
        minPriceInCents: 250000,
        currency: 'KES',
      });
      const malformedCurrencyEvent = makeEvent({
        id: 'evt-bad-curr',
        title: 'Malformed Currency Gala',
        minPriceInCents: 4000,
        currency: 'INVALID' as any,
      });
      const soldOutEvent = makeEvent({
        id: 'evt-soldout',
        title: 'Sold Out Rave',
        isSoldOut: true,
        minPriceInCents: 5000,
        currency: null,
      });
      const freeEvent = makeEvent({
        id: 'evt-free',
        title: 'Community Jam',
        minPriceInCents: 0,
        currency: null,
      });

      const cardKesHtml = renderToString(
        <MemoryRouter>
          <EventCard event={kesEvent} />
        </MemoryRouter>
      );
      expect(cardKesHtml).toContain('KES');
      expect(cardKesHtml).toContain('2,500');

      const posterKesHtml = renderToString(
        <MemoryRouter>
          <PosterCard event={kesEvent} />
        </MemoryRouter>
      );
      expect(posterKesHtml).toContain('KES');
      expect(posterKesHtml).toContain('2,500');

      const badCurrHtml = renderToString(
        <MemoryRouter>
          <EventCard event={malformedCurrencyEvent} />
        </MemoryRouter>
      );
      expect(badCurrHtml).toContain('$40');

      const soldOutHtml = renderToString(
        <MemoryRouter>
          <EventCard event={soldOutEvent} />
        </MemoryRouter>
      );
      expect(soldOutHtml).toContain('SOLD OUT');
      expect(soldOutHtml).toContain('Sold Out');

      const freeHtml = renderToString(
        <MemoryRouter>
          <EventCard event={freeEvent} />
        </MemoryRouter>
      );
      expect(freeHtml).toContain('Free');
    });
  });

  describe('3. DiscoverPage Rendering with Null-Currency Protected Event in Results', () => {
    it('renders DiscoverPage completely without crashing when API results include null currency & locked pricing', () => {
      const queryClient = new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
          },
        },
      });

      const events: Event[] = [
        makeEvent({
          id: 'evt-locked-1',
          slug: 'locked-gala',
          title: 'Locked Members Gala',
          isPasswordProtected: true,
          isLocked: true,
          hasAccess: false,
          minPriceInCents: null,
          currency: null,
          isSoldOut: null,
        }),
        makeEvent({
          id: 'evt-kes-1',
          slug: 'kilifi-sunset-kes',
          title: 'Kilifi Sunset KES',
          minPriceInCents: 300000,
          currency: 'KES',
          isSoldOut: false,
        }),
        makeEvent({
          id: 'evt-usd-1',
          slug: 'coastal-vip-usd',
          title: 'Coastal VIP USD',
          minPriceInCents: 7500,
          currency: 'USD',
          isSoldOut: true,
        }),
      ];

      queryClient.setQueryData(
        ['events-discover', '', undefined, '', 'upcoming', 'date_asc', 1],
        {
          events,
          pagination: {
            page: 1,
            limit: 12,
            total: 3,
            totalPages: 1,
            hasNextPage: false,
            hasPreviousPage: false,
          },
        }
      );
      queryClient.setQueryData(['cities'], { cities: ['Kilifi', 'Nairobi'] });

      const html = renderToString(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/events']}>
            <DiscoverPage />
          </MemoryRouter>
        </QueryClientProvider>
      );

      expect(html).toContain('Locked Members Gala');
      expect(html).toContain('Private');
      expect(html).toContain('Kilifi Sunset KES');
      expect(html).toContain('3,000');
      expect(html).toContain('Coastal VIP USD');
      expect(html).toContain('SOLD OUT');
    });
  });
});
