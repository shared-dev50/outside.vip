import { sanitizePayoutDetails } from './payoutCrypto.js';
import { sanitizePersistedHttpUrl } from '../utils/safeUrl.js';

/**
 * Strips internal credentials, session metadata, and sensitive Stripe lock fields
 * from User records before returning them in API responses, while normalizing safe URLs.
 */
export function sanitizePublicUser<
  T extends Record<string, any> | null | undefined,
>(
  user: T
): T extends null | undefined
  ? T
  : Omit<
      NonNullable<T>,
      | 'passwordHash'
      | 'passwordChangedAt'
      | 'sessionVersion'
      | 'stripeAccountCreationKey'
      | 'stripeAccountCreationLockedBy'
      | 'stripeAccountCreationLockedUntil'
      | 'stripeAccountCreationStartedAt'
    > {
  if (!user) return user as any;

  const {
    passwordHash: _passwordHash,
    passwordChangedAt: _passwordChangedAt,
    sessionVersion: _sessionVersion,
    stripeAccountCreationKey: _stripeAccountCreationKey,
    stripeAccountCreationLockedBy: _stripeAccountCreationLockedBy,
    stripeAccountCreationLockedUntil: _stripeAccountCreationLockedUntil,
    stripeAccountCreationStartedAt: _stripeAccountCreationStartedAt,
    ...safeUser
  } = user;

  return {
    ...safeUser,
    ...(safeUser.avatarUrl !== undefined && {
      avatarUrl: sanitizePersistedHttpUrl(safeUser.avatarUrl),
    }),
    ...(safeUser.organizer !== undefined && {
      organizer: safeUser.organizer
        ? {
            ...safeUser.organizer,
            ...(safeUser.organizer.websiteUrl !== undefined && {
              websiteUrl: sanitizePersistedHttpUrl(safeUser.organizer.websiteUrl),
            }),
            ...(safeUser.organizer.logoUrl !== undefined && {
              logoUrl: sanitizePersistedHttpUrl(safeUser.organizer.logoUrl),
            }),
          }
        : null,
    }),
    ...(safeUser.payoutDetails !== undefined && {
      payoutDetails: sanitizePayoutDetails(safeUser.payoutDetails),
    }),
  } as any;
}

/**
 * Removes passwordHash and sanitizes nested payoutDetails / organizer fields
 * from Event or EventSeries objects prior to JSON serialization.
 */
export function omitSecretFieldsFromEvent<
  T extends Record<string, any> | null | undefined,
>(
  record: T
): T extends null | undefined
  ? T
  : Omit<NonNullable<T>, 'passwordHash' | 'preLaunchBroadcastLeaseUntil'> {
  if (!record) return record as any;

  const {
    passwordHash: _passwordHash,
    preLaunchBroadcastLeaseUntil: _preLaunchBroadcastLeaseUntil,
    ...cleanRecord
  } = record;

  return {
    ...cleanRecord,
    ...(cleanRecord.payoutDetails !== undefined && {
      payoutDetails: sanitizePayoutDetails(cleanRecord.payoutDetails),
    }),
    ...(cleanRecord.organizer !== undefined && {
      organizer: sanitizePublicUser(cleanRecord.organizer),
    }),
    ...(cleanRecord.series !== undefined && {
      series: cleanRecord.series ? omitSecretFieldsFromEvent(cleanRecord.series) : cleanRecord.series,
    }),
    ...(Array.isArray(cleanRecord.events) && {
      events: cleanRecord.events.map((ev: any) => omitSecretFieldsFromEvent(ev)),
    }),
  } as any;
}
