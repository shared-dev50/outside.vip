import {
  AccountStatus,
  EventStatus,
  OrderStatus,
  PaymentStatus,
  Role,
} from '@prisma/client';
import { z } from 'zod';
import { boundedArray } from '../../utils/boundedZodArray.js';

export const MAX_FINANCE_DATE_RANGE_DAYS = 366;
export const MAX_FINANCE_DATE_RANGE_MS = MAX_FINANCE_DATE_RANGE_DAYS * 24 * 60 * 60 * 1000;
export const MAX_ADMIN_PAGE_SIZE = 100;
export const DEFAULT_ADMIN_PAGE_SIZE = 20;

const ISO_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_OR_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2})))?$/;

function parseValidatedIsoDate(
  raw: string,
  boundary: 'start' | 'end'
): { date: Date } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    return { error: `Invalid ${boundary === 'start' ? 'startDate' : 'endDate'} parameter.` };
  }

  const match = ISO_DATE_OR_DATETIME_REGEX.exec(trimmed);
  if (!match) {
    return {
      error: `Invalid ${boundary === 'start' ? 'startDate' : 'endDate'} format. Expected YYYY-MM-DD or ISO-8601 timestamp with timezone.`,
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return {
      error: `Calendar date out of supported range (2000–2100) in ${boundary === 'start' ? 'startDate' : 'endDate'}.`,
    };
  }

  // Verify calendar date does not roll over (e.g., 2026-02-30 or 2026-04-31)
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return {
      error: `Impossible calendar date in ${boundary === 'start' ? 'startDate' : 'endDate'}.`,
    };
  }

  if (match[4] !== undefined) {
    const hours = Number(match[4]);
    const minutes = Number(match[5]);
    const seconds = Number(match[6]);
    if (hours > 23 || minutes > 59 || seconds > 59) {
      return {
        error: `Invalid time component in ${boundary === 'start' ? 'startDate' : 'endDate'}.`,
      };
    }
  }

  if (match[10] !== undefined) {
    const tzHours = Number(match[10]);
    const tzMinutes = Number(match[11]);
    if (tzHours > 23 || tzMinutes > 59) {
      return {
        error: `Invalid timezone offset in ${boundary === 'start' ? 'startDate' : 'endDate'}.`,
      };
    }
  }

  const normalizedInput = ISO_DATE_ONLY_REGEX.test(trimmed)
    ? `${trimmed}${boundary === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
    : trimmed;

  const parsed = new Date(normalizedInput);
  if (Number.isNaN(parsed.getTime())) {
    return { error: `Invalid ${boundary === 'start' ? 'startDate' : 'endDate'} parameter.` };
  }

  return { date: parsed };
}

const optionalQueryStringSchema = z
  .union([z.string().max(500), z.undefined()])
  .transform((val) => {
    if (val === undefined) return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const optionalSearchStringSchema = z
  .union([z.string().max(120, 'Search query is too long'), z.undefined()])
  .transform((val) => {
    if (val === undefined) return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const optionalIdStringSchema = z
  .union([z.string().max(128, 'Identifier is too long'), z.undefined()])
  .transform((val) => {
    if (val === undefined) return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const pageSchema = z
  .preprocess((val) => {
    if (val === undefined || val === null || val === '') return 1;
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
  }, z.number().int().min(1, 'Page must be an integer >= 1').max(10000, 'Page is too large'))
  .default(1);

const limitSchema = z
  .preprocess((val) => {
    if (val === undefined || val === null || val === '') return DEFAULT_ADMIN_PAGE_SIZE;
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
  }, z.number().int().min(1, 'Limit must be >= 1').max(MAX_ADMIN_PAGE_SIZE, `Limit cannot exceed ${MAX_ADMIN_PAGE_SIZE}`))
  .default(DEFAULT_ADMIN_PAGE_SIZE);

const optionalBooleanQuerySchema = z
  .union([z.enum(['true', 'false']), z.boolean(), z.undefined()])
  .transform((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'boolean') return val;
    return val === 'true';
  });

function validatePairedDateRange(
  data: { startDate?: string; endDate?: string },
  ctx: z.RefinementCtx
): { startDate?: Date; endDate?: Date } | null {
  const hasStart = data.startDate !== undefined;
  const hasEnd = data.endDate !== undefined;

  if (hasStart !== hasEnd) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasStart ? 'endDate' : 'startDate'],
      message: 'Both startDate and endDate must be provided together when filtering by date range.',
    });
    return null;
  }

  if (!hasStart || !hasEnd) {
    return {};
  }

  const parsedStart = parseValidatedIsoDate(data.startDate!, 'start');
  if ('error' in parsedStart) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['startDate'],
      message: parsedStart.error,
    });
  }

  const parsedEnd = parseValidatedIsoDate(data.endDate!, 'end');
  if ('error' in parsedEnd) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endDate'],
      message: parsedEnd.error,
    });
  }

  if ('error' in parsedStart || 'error' in parsedEnd) {
    return null;
  }

  if (parsedStart.date.getTime() > parsedEnd.date.getTime()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['startDate'],
      message: 'startDate must be before or equal to endDate.',
    });
    return null;
  }

  if (parsedEnd.date.getTime() - parsedStart.date.getTime() > MAX_FINANCE_DATE_RANGE_MS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endDate'],
      message: `Date range cannot exceed ${MAX_FINANCE_DATE_RANGE_DAYS} days.`,
    });
    return null;
  }

  return {
    startDate: parsedStart.date,
    endDate: parsedEnd.date,
  };
}

function resolveValidatedDateRange(data: { startDate?: string; endDate?: string }): {
  startDate?: Date;
  endDate?: Date;
} {
  if (!data.startDate || !data.endDate) {
    return {};
  }
  const parsedStart = parseValidatedIsoDate(data.startDate, 'start');
  const parsedEnd = parseValidatedIsoDate(data.endDate, 'end');
  if ('error' in parsedStart || 'error' in parsedEnd) {
    return {};
  }
  return {
    startDate: parsedStart.date,
    endDate: parsedEnd.date,
  };
}

export const adminFinanceQuerySchema = z
  .object({
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
  })
  .superRefine((data, ctx) => {
    validatePairedDateRange(data, ctx);
  })
  .transform((data): { startDate?: Date; endDate?: Date } => resolveValidatedDateRange(data));

export type AdminFinanceQuery = z.infer<typeof adminFinanceQuerySchema>;

export const adminStripePlatformBalanceQuerySchema = z.object({
  refresh: optionalBooleanQuerySchema.transform((val) => val === true),
});

export type AdminStripePlatformBalanceQuery = z.infer<
  typeof adminStripePlatformBalanceQuerySchema
>;

export const adminOrganizerParamsSchema = z.object({
  organizerId: z
    .string()
    .trim()
    .min(1, 'Organizer ID is required')
    .max(128, 'Organizer ID is invalid'),
});

export type AdminOrganizerVerificationFilter =
  | 'EMAIL_VERIFIED'
  | 'EMAIL_UNVERIFIED'
  | 'STRIPE_CONNECTED'
  | 'STRIPE_NOT_CONNECTED'
  | 'STRIPE_VERIFIED'
  | 'STRIPE_INCOMPLETE';

export const adminOrganizersQuerySchema = z.object({
  search: optionalSearchStringSchema,
  status: z.nativeEnum(AccountStatus).optional(),
  emailVerified: optionalBooleanQuerySchema,
  verificationStatus: z
    .enum([
      'EMAIL_VERIFIED',
      'EMAIL_UNVERIFIED',
      'STRIPE_CONNECTED',
      'STRIPE_NOT_CONNECTED',
      'STRIPE_VERIFIED',
      'STRIPE_INCOMPLETE',
    ])
    .optional(),
  page: pageSchema,
  limit: limitSchema,
});

export type AdminOrganizersQuery = z.infer<typeof adminOrganizersQuerySchema>;

export const adminOrganizerDetailQuerySchema = adminFinanceQuerySchema;
export type AdminOrganizerDetailQuery = z.infer<typeof adminOrganizerDetailQuerySchema>;

export const adminUsersQuerySchema = z.object({
  search: optionalSearchStringSchema,
  role: z.nativeEnum(Role).optional(),
  status: z.nativeEnum(AccountStatus).optional(),
  emailVerified: optionalBooleanQuerySchema,
  page: pageSchema,
  limit: limitSchema,
});

export type AdminUsersQuery = z.infer<typeof adminUsersQuerySchema>;

export const adminEventsDateBasisSchema = z.enum(['startAt', 'createdAt']).default('startAt');

export const adminOrganizerEventsQuerySchema = z
  .object({
    search: optionalSearchStringSchema,
    status: z.nativeEnum(EventStatus).optional(),
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
    dateBasis: adminEventsDateBasisSchema,
    page: pageSchema,
    limit: limitSchema,
  })
  .superRefine((data, ctx) => {
    validatePairedDateRange(data, ctx);
  })
  .transform((data) => {
    const dates = resolveValidatedDateRange(data);
    return {
      search: data.search,
      status: data.status,
      startDate: dates.startDate,
      endDate: dates.endDate,
      dateBasis: data.dateBasis,
      page: data.page,
      limit: data.limit,
    };
  });

export type AdminOrganizerEventsQuery = z.infer<typeof adminOrganizerEventsQuerySchema>;

export const adminEventsQuerySchema = z
  .object({
    search: optionalSearchStringSchema,
    status: z.nativeEnum(EventStatus).optional(),
    organizerId: optionalIdStringSchema,
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
    dateBasis: adminEventsDateBasisSchema,
    page: pageSchema,
    limit: limitSchema,
  })
  .superRefine((data, ctx) => {
    validatePairedDateRange(data, ctx);
  })
  .transform((data) => {
    const dates = resolveValidatedDateRange(data);
    return {
      search: data.search,
      status: data.status,
      organizerId: data.organizerId,
      startDate: dates.startDate,
      endDate: dates.endDate,
      dateBasis: data.dateBasis,
      page: data.page,
      limit: data.limit,
    };
  });

export type AdminEventsQuery = z.infer<typeof adminEventsQuerySchema>;

export type AdminOrderStatusFilter = 'ALL' | 'PAID' | 'FREE' | OrderStatus;

const ORDER_STATUS_FILTER_MAP: Record<string, AdminOrderStatusFilter> = {
  ALL: 'ALL',
  PAID: 'PAID',
  FREE: 'FREE',
  COMPLETED: OrderStatus.COMPLETED,
  PENDING: OrderStatus.PENDING,
  CANCELLED: OrderStatus.CANCELLED,
  EXPIRED: OrderStatus.EXPIRED,
  REFUNDED: OrderStatus.REFUNDED,
};

const orderStatusFilterSchema = z
  .union([
    z.string().max(200, 'Status filter parameter is too long'),
    boundedArray(z.string().max(50), {
      max: 10,
      maxMessage: 'Too many status filters',
    }),
  ])
  .optional()
  .transform((val, ctx) => {
    if (!val) return undefined;
    const rawList = Array.isArray(val) ? val : val.split(',');
    const normalized: AdminOrderStatusFilter[] = [];
    for (const item of rawList) {
      const trimmed = item.trim().toUpperCase();
      if (!trimmed) continue;
      const mapped = ORDER_STATUS_FILTER_MAP[trimmed];
      if (!mapped) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid order status '${item}'. Allowed values: ${Object.keys(ORDER_STATUS_FILTER_MAP).join(', ')}`,
        });
        return z.NEVER;
      }
      if (!normalized.includes(mapped)) {
        normalized.push(mapped);
      }
    }
    return normalized.length > 0 ? normalized : undefined;
  });

export type AdminPaymentStatusFilter = PaymentStatus | 'PAID' | 'FREE';

const paymentStatusFilterSchema = z
  .enum(['INITIATED', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PAID', 'FREE'])
  .optional();

export type AdminRefundStatusFilter =
  | 'NONE'
  | 'PENDING'
  | 'PARTIAL'
  | 'FULL'
  | 'MANUAL_REVIEW_REQUIRED';

const refundStatusFilterSchema = z
  .enum(['NONE', 'PENDING', 'PARTIAL', 'FULL', 'MANUAL_REVIEW_REQUIRED'])
  .optional();

export const adminOrganizerOrdersQuerySchema = z
  .object({
    search: optionalSearchStringSchema,
    status: orderStatusFilterSchema,
    paymentStatus: paymentStatusFilterSchema,
    refundStatus: refundStatusFilterSchema,
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
    page: pageSchema,
    limit: limitSchema,
  })
  .superRefine((data, ctx) => {
    validatePairedDateRange(data, ctx);
  })
  .transform((data) => {
    const dates = resolveValidatedDateRange(data);
    return {
      search: data.search,
      status: data.status,
      paymentStatus: data.paymentStatus,
      refundStatus: data.refundStatus,
      startDate: dates.startDate,
      endDate: dates.endDate,
      page: data.page,
      limit: data.limit,
    };
  });

export type AdminOrganizerOrdersQuery = z.infer<typeof adminOrganizerOrdersQuerySchema>;

export const adminOrdersQuerySchema = z
  .object({
    search: optionalSearchStringSchema,
    organizerId: optionalIdStringSchema,
    eventId: optionalIdStringSchema,
    status: orderStatusFilterSchema,
    paymentStatus: paymentStatusFilterSchema,
    refundStatus: refundStatusFilterSchema,
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
    page: pageSchema,
    limit: limitSchema,
  })
  .superRefine((data, ctx) => {
    validatePairedDateRange(data, ctx);
  })
  .transform((data) => {
    const dates = resolveValidatedDateRange(data);
    return {
      search: data.search,
      organizerId: data.organizerId,
      eventId: data.eventId,
      status: data.status,
      paymentStatus: data.paymentStatus,
      refundStatus: data.refundStatus,
      startDate: dates.startDate,
      endDate: dates.endDate,
      page: data.page,
      limit: data.limit,
    };
  });

export type AdminOrdersQuery = z.infer<typeof adminOrdersQuerySchema>;

export const ADMIN_ACTIVITY_CATEGORIES = [
  'AUDIT',
  'EMAIL',
  'PAYMENT',
  'SETTLEMENT',
  'REFUND',
  'TRANSFER',
  'PAYOUT',
] as const;

export type AdminActivityCategory = (typeof ADMIN_ACTIVITY_CATEGORIES)[number];

export const adminActivityStatusFilterSchema = z
  .enum([
    'ISSUES',
    'ALL',
    'FAILED',
    'PENDING',
    'MANUAL_REVIEW',
    'RECONCILIATION_REQUIRED',
    'SUCCEEDED',
  ])
  .default('ISSUES');

export type AdminActivityStatusFilter = z.infer<typeof adminActivityStatusFilterSchema>;

const activityTypeFilterSchema = z
  .union([
    z.string().max(200),
    boundedArray(z.string().max(40), {
      max: ADMIN_ACTIVITY_CATEGORIES.length,
      maxMessage: 'Too many activity types',
    }),
  ])
  .optional()
  .transform((val, ctx) => {
    if (!val) return undefined;
    const rawList = Array.isArray(val) ? val : val.split(',');
    const normalized: AdminActivityCategory[] = [];
    for (const item of rawList) {
      const upper = item.trim().toUpperCase();
      if (!upper) continue;
      if (upper === 'ALL') {
        return undefined;
      }
      if (!ADMIN_ACTIVITY_CATEGORIES.includes(upper as AdminActivityCategory)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid activity type '${item}'. Allowed values: ${ADMIN_ACTIVITY_CATEGORIES.join(', ')}`,
        });
        return z.NEVER;
      }
      const typed = upper as AdminActivityCategory;
      if (!normalized.includes(typed)) {
        normalized.push(typed);
      }
    }
    return normalized.length > 0 ? normalized : undefined;
  });

export const adminActivityQuerySchema = z
  .object({
    type: activityTypeFilterSchema,
    status: adminActivityStatusFilterSchema,
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
    page: z
      .preprocess((val) => {
        if (val === undefined || val === null || val === '') return 1;
        const num = Number(val);
        return Number.isFinite(num) ? num : NaN;
      }, z.number().int().min(1, 'Page must be an integer >= 1').max(50, 'Activity pagination is capped at page 50'))
      .default(1),
    limit: limitSchema,
  })
  .superRefine((data, ctx) => {
    validatePairedDateRange(data, ctx);
  })
  .transform((data) => {
    const dates = resolveValidatedDateRange(data);
    return {
      types: data.type,
      status: data.status,
      startDate: dates.startDate,
      endDate: dates.endDate,
      page: data.page,
      limit: data.limit,
    };
  });

export type AdminActivityQuery = z.infer<typeof adminActivityQuerySchema>;
