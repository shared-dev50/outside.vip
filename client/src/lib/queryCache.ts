import { Query, QueryClient } from '@tanstack/react-query';

export const STRICTLY_PUBLIC_QUERY_ROOTS = new Set<string>([
  'homepage-events',
  'events-discover',
  'cities',
]);

export function isVerifiedPublicQuery(query: Query): boolean {
  const rootKey = query.queryKey[0];
  return typeof rootKey === 'string' && STRICTLY_PUBLIC_QUERY_ROOTS.has(rootKey);
}

export function clearAuthenticatedQueries(queryClient: QueryClient | null | undefined): void {
  if (!queryClient) return;
  queryClient.removeQueries({
    predicate: (query) => !isVerifiedPublicQuery(query),
  });
}

export function invalidateEventAvailabilityQueries(
  queryClient: QueryClient | null | undefined,
  eventId?: string,
  eventSlug?: string
): void {
  if (!queryClient) return;
  queryClient.invalidateQueries({ queryKey: ['organizer-dashboard'] });
  queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
  if (eventId) {
    queryClient.invalidateQueries({ queryKey: ['organizer-event', eventId] });
  }
  queryClient.invalidateQueries({ queryKey: ['homepage-events'] });
  queryClient.invalidateQueries({ queryKey: ['events-discover'] });
  queryClient.invalidateQueries({ queryKey: ['cities'] });
  queryClient.invalidateQueries({ queryKey: ['events'] });
  if (eventSlug) {
    queryClient.invalidateQueries({ queryKey: ['event', eventSlug] });
  } else {
    queryClient.invalidateQueries({ queryKey: ['event'] });
  }
}
