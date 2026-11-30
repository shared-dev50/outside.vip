import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { sanitizeExternalHttpUrl } from '../src/lib/utils';
import { EventDetailPage } from '../src/pages/EventDetailPage';

const buildMockEvent = (websiteUrl: string | null) => ({
  id: 'evt-sec11-1',
  organizerId: 'org-user-1',
  title: 'SEC-11 Test Gathering',
  slug: 'sec11-test-event',
  tagline: 'Safe link rendering verification',
  description: 'Testing organizer website URL sanitization in EventDetailPage.',
  category: 'CONCERT',
  status: 'PUBLISHED',
  startAt: '2026-12-20T18:00:00.000Z',
  endAt: '2026-12-20T23:00:00.000Z',
  timezone: 'Africa/Nairobi',
  venueName: 'Nairobi Sound Hall',
  venueAddress: '45 River Road',
  city: 'Nairobi',
  country: 'KE',
  coverImageUrl: 'https://cdn.example.com/cover.jpg',
  thumbnailUrl: null,
  ticketTiers: [],
  galleryImages: [],
  features: [],
  organizer: {
    id: 'org-user-1',
    name: 'Host Collective',
    avatarUrl: null,
    organizer: {
      id: 'org-profile-1',
      displayName: 'Collective Studio',
      slug: 'collective-studio',
      logoUrl: null,
      websiteUrl,
    },
  },
});

const renderEventPageWithWebsiteUrl = (websiteUrl: string | null): string => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(['event', 'sec11-test-event', null], {
    event: buildMockEvent(websiteUrl),
  });

  return renderToString(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/events/sec11-test-event']}>
        <Routes>
          <Route path="/events/:slug" element={<EventDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
};

describe('SEC-11 Client External URL Sanitization', () => {
  it('allows only valid http/https URLs in sanitizeExternalHttpUrl', () => {
    expect(sanitizeExternalHttpUrl('https://collective.example.com')).toBe(
      'https://collective.example.com'
    );
    expect(sanitizeExternalHttpUrl('http://events.example.org/lineup?day=1')).toBe(
      'http://events.example.org/lineup?day=1'
    );
  });

  it('rejects javascript, data, vbscript, protocol-relative, obfuscated, and malformed URLs', () => {
    const blocked = [
      null,
      undefined,
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      '  javascript:alert(document.domain)  ',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'java\rscript:alert(1)',
      'javascript\u0000:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '//evil.example.com/phish',
      'https:\\\\evil.example.com\\phish',
      'ftp://example.com/file',
      'not a url',
    ];

    for (const candidate of blocked) {
      expect(sanitizeExternalHttpUrl(candidate)).toBeNull();
    }
  });

  it('renders a safe organizer website link with rel="noopener noreferrer"', () => {
    const html = renderEventPageWithWebsiteUrl('https://collective.example.com');

    expect(html).toContain('href="https://collective.example.com"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('https://www.google.com/maps/search/?api=1&amp;query=');
  });

  it('does not render an executable anchor tag when organizer websiteUrl is malicious', () => {
    const maliciousInputs = [
      'javascript:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '//evil.example.com',
    ];

    for (const malicious of maliciousInputs) {
      const html = renderEventPageWithWebsiteUrl(malicious);
      expect(html).not.toContain('javascript:');
      expect(html).not.toContain('vbscript:');
      expect(html).not.toContain('data:text/html');
      expect(html).not.toContain('//evil.example.com');
    }
  });
});
