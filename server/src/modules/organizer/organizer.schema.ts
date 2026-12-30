import { z } from 'zod';
import { EventCategory, EventStatus, TicketTierStatus, RecurrenceFrequency, EventFeatureType, OrderStatus } from '@prisma/client';
import { extractYouTubeVideoId } from '../../utils/youtube.js';
import { validateAndResolveTicketTierPricing } from '../checkout/checkout.financials.js';
import { isSupportedPlatformCurrency } from '../finance/stripeCountries.js';
import {
  optionalSafeHttpUrlSchema,
  requiredSafeHttpUrlSchema,
} from '../../utils/safeUrl.js';
import { boundedArray } from '../../utils/boundedZodArray.js';

export const galleryImageInputSchema = z.object({
  id: z.string().optional(),
  imageUrl: requiredSafeHttpUrlSchema('Gallery image URL', 2000, {
    base64RejectionMessage: 'Base64 image data is not permitted',
  }),
  publicId: z.string().optional().nullable(),
  displayOrder: z.number().int().min(0).default(0),
});

export type GalleryImageInput = z.infer<typeof galleryImageInputSchema>;

export const eventFeatureInputSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, 'Feature name is required').max(150),
  type: z.nativeEnum(EventFeatureType).default(EventFeatureType.PERFORMER),
  imageUrl: optionalSafeHttpUrlSchema('Feature image URL', 2000, {
    base64RejectionMessage: 'Base64 image data is not permitted',
  }),
  imagePublicId: z.string().optional().nullable(),
  description: z.string().trim().max(500).optional().nullable(),
  displayOrder: z.number().int().min(0).default(0),
});

export type EventFeatureInput = z.infer<typeof eventFeatureInputSchema>;

export const ticketTierInputSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().trim().min(1, 'Ticket name is required').max(100),
    description: z.string().optional().nullable(),
    priceInCents: z.number().int().min(0, 'Price must be 0 or greater').optional(),
    displayPriceInCents: z.number().int().min(0, 'Display price must be 0 or greater').optional().nullable(),
    currency: z
      .string()
      .default('USD')
      .transform((v) => v.trim().toUpperCase())
      .refine((v) => isSupportedPlatformCurrency(v), {
        message: 'Only USD currency is currently supported for ticket tiers.',
      }),
    totalCapacity: z.number().int().min(1, 'Capacity must be at least 1'),
    minPerOrder: z.number().int().min(1, 'Min per order must be at least 1').default(1),
    maxPerOrder: z.number().int().min(1, 'Max per order must be at least 1').default(10),
    salesStartAt: z.string().datetime().optional().nullable(),
    salesEndAt: z.string().datetime().optional().nullable(),
    validityStartAt: z.string().datetime().optional().nullable(),
    validityEndAt: z.string().datetime().optional().nullable(),
    status: z.nativeEnum(TicketTierStatus).optional(),
    isHidden: z.boolean().optional(),
    salesDisabled: z.boolean().optional(),
    waitlistEnabled: z.boolean().default(false),
  })
  .refine(
    (data) => {
      if (data.salesStartAt && data.salesEndAt) {
        return new Date(data.salesStartAt) < new Date(data.salesEndAt);
      }
      return true;
    },
    {
      message: 'Sales start time must precede sales end time',
      path: ['salesEndAt'],
    }
  )
  .refine(
    (data) => {
      if (data.validityStartAt && data.validityEndAt) {
        return new Date(data.validityStartAt) < new Date(data.validityEndAt);
      }
      return true;
    },
    {
      message: 'Ticket validity start time must precede validity end time',
      path: ['validityEndAt'],
    }
  )
  .superRefine((data, ctx) => {
    const pricing = validateAndResolveTicketTierPricing(data);
    if (!pricing.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: pricing.message || 'Invalid ticket tier pricing configuration.',
        path: [pricing.field || 'displayPriceInCents'],
      });
    }
  })
  .transform((data) => {
    const pricing = validateAndResolveTicketTierPricing(data);
    return {
      ...data,
      priceInCents: pricing.resolvedPriceInCents ?? 0,
    };
  })
  .refine((data) => data.maxPerOrder >= data.minPerOrder, {
    message: 'Max tickets per order must be greater than or equal to min tickets per order',
    path: ['maxPerOrder'],
  });

export const payoutDetailsInputSchema = z
  .object({
    orgType: z.enum(['Company', 'Partnership', 'NGO/Non-profit', 'Other'], {
      errorMap: () => ({ message: 'Please select a valid organisation type' }),
    }),
    orgTypeOther: z.string().optional().nullable(),
    registeredName: z.string().min(2, 'Registered organisation name must be at least 2 characters').max(200),
    registrationNumber: z.string().max(100).optional().nullable(),
    country: z.string().min(2, 'Country of registration is required').max(100),
    address: z.string().max(500).optional().nullable(),
    contactPersonName: z.string().min(2, "Authorised contact person's full name is required").max(150),
    contactEmail: z.string().email('Please enter a valid contact email').max(255),
    accountHolderName: z.string().min(2, 'Account holder name is required').max(150),
    bankName: z.string().min(2, 'Bank name is required').max(150),
    bankCountry: z.string().min(2, 'Bank country is required').max(100),
    accountCurrency: z.string().min(3).max(10).default('USD'),
    accountNumber: z.string().min(4, 'Account number must be at least 4 digits').max(50).optional().nullable(),
    confirmAccountNumber: z.string().optional().nullable(),
    bankBranch: z.string().max(150).optional().nullable(),
    swiftBic: z.string().max(50).optional().nullable(),
    routingCode: z.string().max(50).optional().nullable(),
  })
  .superRefine((data, ctx) => {
    if (data.orgType === 'Other' && (!data.orgTypeOther || !data.orgTypeOther.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Please specify the organisation type',
        path: ['orgTypeOther'],
      });
    }

    if (data.accountNumber && !data.accountNumber.startsWith('••••')) {
      if (data.accountNumber.trim().length < 4) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Account number must be at least 4 characters',
          path: ['accountNumber'],
        });
      }
      if (data.accountNumber !== data.confirmAccountNumber) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Account number and confirmation do not match',
          path: ['confirmAccountNumber'],
        });
      }
    }
  });

export type PayoutDetailsInput = z.infer<typeof payoutDetailsInputSchema>;

export const recurrenceRuleInputSchema = z
  .object({
    frequency: z.nativeEnum(RecurrenceFrequency),
    interval: z.number().int().min(1).max(12).default(1),
    byWeekday: boundedArray(z.number().int().min(0).max(6), {
      max: 7,
      maxMessage: 'At most 7 weekdays may be selected',
    })
      .optional()
      .default([]),
    endDate: z.string().datetime().optional().nullable(),
    count: z.number().int().min(1).max(52).optional().nullable(),
  })
  .refine((data) => data.endDate || data.count, {
    message: 'Recurrence rule must specify either an end date or a count of occurrences',
    path: ['count'],
  });

export type RecurrenceRuleInput = z.infer<typeof recurrenceRuleInputSchema>;

export const createEventSchema = z
  .object({
    title: z.string().trim().min(2, 'Title must be at least 2 characters').max(200),
    tagline: z.string().max(300).optional().nullable(),
    description: z.string().default(''),
    category: z.nativeEnum(EventCategory).default(EventCategory.MUSIC),
    coverImageUrl: requiredSafeHttpUrlSchema('Cover image URL', 2000, {
      base64RejectionMessage:
        'Base64 image data is not permitted. Please upload your image to obtain a Cloudinary URL.',
    }),
    coverImagePublicId: z.string().optional().nullable(),
    thumbnailUrl: optionalSafeHttpUrlSchema('Thumbnail URL', 2000),
    venueName: z.string().default(''),
    venueAddress: z.string().default(''),
    city: z.string().default('New York'),
    country: z.string().default('United States'),
    latitude: z.number().min(-90).max(90).optional().nullable(),
    longitude: z.number().min(-180).max(180).optional().nullable(),
    placeId: z.string().max(255).optional().nullable(),
    startAt: z.string().datetime().or(z.date()),
    endAt: z.string().datetime().or(z.date()),
    timezone: z.string().default('America/New_York'),
    ageRestriction: z.string().optional().nullable().default('18+'),
    dressCode: z.string().optional().nullable(),
    status: z.nativeEnum(EventStatus).default(EventStatus.DRAFT),
    ticketTiers: boundedArray(ticketTierInputSchema, {
      max: 50,
      maxMessage: 'Maximum 50 ticket tiers allowed per event',
    }).default([]),
    payoutDetails: payoutDetailsInputSchema.optional().nullable(),
    recurrence: recurrenceRuleInputSchema.optional().nullable(),
    youtubeVideoUrl: z
      .string()
      .trim()
      .optional()
      .nullable()
      .refine(
        (url) => !url || extractYouTubeVideoId(url) !== null,
        {
          message: 'Please provide a valid YouTube watch, youtu.be, or embed video URL',
        }
      ),
    showOnExplore: z.boolean().optional(),
    hideGuestCount: z.boolean().default(false),
    isPasswordProtected: z.boolean().default(false),
    password: z.string().min(4, 'Password must be at least 4 characters').max(100).optional().nullable(),
    galleryImages: boundedArray(galleryImageInputSchema, {
      max: 10,
      maxMessage: 'Maximum 10 gallery images allowed',
    }).default([]),
    features: boundedArray(eventFeatureInputSchema, {
      max: 30,
      maxMessage: 'Maximum 30 features allowed',
    }).default([]),
  })
  .superRefine((data, ctx) => {
    if (new Date(data.endAt).getTime() <= new Date(data.startAt).getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Event end time must be after the start time',
        path: ['endAt'],
      });
    }
    if (data.isPasswordProtected && (!data.password || data.password.trim().length < 4)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Password is required when password protection is enabled (min 4 characters)',
        path: ['password'],
      });
    }
  });

export const updateEventSchema = z.object({
  title: z.string().trim().min(2, 'Title must be at least 2 characters').max(200).optional(),
  cancellationReason: z.string().trim().max(500).optional(),
  tagline: z.string().max(300).optional().nullable(),
  description: z.string().optional(),
  category: z.nativeEnum(EventCategory).optional(),
  coverImageUrl: requiredSafeHttpUrlSchema('Cover image URL', 2000, {
    base64RejectionMessage:
      'Base64 image data is not permitted. Please upload your image to obtain a Cloudinary URL.',
  }).optional(),
  coverImagePublicId: z.string().optional().nullable(),
  thumbnailUrl: optionalSafeHttpUrlSchema('Thumbnail URL', 2000),
  venueName: z.string().optional(),
  venueAddress: z.string().optional(),
  city: z.string().optional(),
  country: z.string().optional(),
  latitude: z.number().min(-90).max(90).optional().nullable(),
  longitude: z.number().min(-180).max(180).optional().nullable(),
  placeId: z.string().max(255).optional().nullable(),
  startAt: z.string().datetime().or(z.date()).optional(),
  endAt: z.string().datetime().or(z.date()).optional(),
  timezone: z.string().optional(),
  ageRestriction: z.string().optional().nullable(),
  dressCode: z.string().optional().nullable(),
  status: z.nativeEnum(EventStatus).optional(),
  ticketTiers: boundedArray(ticketTierInputSchema, {
    max: 50,
    maxMessage: 'Maximum 50 ticket tiers allowed per event',
  }).optional(),
  payoutDetails: payoutDetailsInputSchema.optional().nullable(),
  recurrence: recurrenceRuleInputSchema.optional().nullable(),
  applyToFuture: z.boolean().optional().default(false),
  youtubeVideoUrl: z
    .string()
    .trim()
    .optional()
    .nullable()
    .refine(
      (url) => !url || extractYouTubeVideoId(url) !== null,
      {
        message: 'Please provide a valid YouTube watch, youtu.be, or embed video URL',
      }
    ),
  showOnExplore: z.boolean().optional(),
  hideGuestCount: z.boolean().optional(),
  isPasswordProtected: z.boolean().optional(),
  password: z.string().min(4, 'Password must be at least 4 characters').max(100).optional().nullable(),
  galleryImages: boundedArray(galleryImageInputSchema, {
    max: 10,
    maxMessage: 'Maximum 10 gallery images allowed',
  }).optional(),
  features: boundedArray(eventFeatureInputSchema, {
    max: 30,
    maxMessage: 'Maximum 30 features allowed',
  }).optional(),
});

export type CreateEventInput = z.infer<typeof createEventSchema>;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;

export const cancelEventBodySchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const earningsPreviewInputSchema = z.object({
  tiers: boundedArray(
    z.object({
      priceInCents: z.number().int().min(0, 'Price must be 0 or greater'),
      capacity: z.number().int().min(1, 'Capacity must be at least 1').default(1),
    }),
    {
      min: 1,
      minMessage: 'At least one tier is required',
      max: 50,
      maxMessage: 'Maximum 50 ticket tiers allowed',
    }
  ),
});

export type EarningsPreviewInput = z.infer<typeof earningsPreviewInputSchema>;

export const organizerWorkspaceSchema = z.object({
  displayName: z
    .string()
    .trim()
    .min(2, 'Organizer or collective name must be at least 2 characters')
    .max(150),
  bio: z.string().trim().max(2000).optional().nullable(),
  websiteUrl: optionalSafeHttpUrlSchema('Website URL', 500),
  instagramHandle: z.string().trim().max(100).optional().nullable(),
  twitterHandle: z.string().trim().max(100).optional().nullable(),
  logoUrl: optionalSafeHttpUrlSchema('Logo URL', 1000),
});

export type OrganizerWorkspaceInput = z.infer<typeof organizerWorkspaceSchema>;

export type OrganizerOrderStatusFilter =
  | 'ALL'
  | 'PAID'
  | 'FREE'
  | 'COMPLIMENTARY'
  | OrderStatus;

export const STATUS_ALIAS_MAP: Record<string, OrganizerOrderStatusFilter> = {
  ALL: 'ALL',
  PAID: 'PAID',
  FREE: 'FREE',
  COMPLIMENTARY: 'COMPLIMENTARY',
  COMPLETED: OrderStatus.COMPLETED,
  PENDING: OrderStatus.PENDING,
  CANCELLED: OrderStatus.CANCELLED,
  EXPIRED: OrderStatus.EXPIRED,
  REFUNDED: OrderStatus.REFUNDED,
};

export const organizerOrdersQuerySchema = z.object({
  status: z
    .union([
      z.string().max(500, 'Status filter parameter is too long'),
      boundedArray(z.string().max(50), {
        max: 20,
        maxMessage: 'Too many status filters',
      }),
    ])
    .optional()
    .transform((val, ctx) => {
      if (!val) return undefined;
      const rawList = Array.isArray(val) ? val : val.split(',');
      if (rawList.length > 20) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_big,
          maximum: 20,
          type: 'array',
          inclusive: true,
          message: 'Too many status filters',
        });
        return z.NEVER;
      }
      const normalized: OrganizerOrderStatusFilter[] = [];
      for (const item of rawList) {
        const trimmed = item.trim().toUpperCase();
        if (!trimmed) continue;
        const mapped = STATUS_ALIAS_MAP[trimmed];
        if (!mapped) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid order status '${item}'. Allowed statuses are: ${Object.keys(STATUS_ALIAS_MAP).join(', ')}`,
          });
          return z.NEVER;
        }
        if (!normalized.includes(mapped)) {
          normalized.push(mapped);
        }
      }
      return normalized.length > 0 ? normalized : undefined;
    }),
  eventId: z
    .string()
    .trim()
    .optional()
    .transform((e) => (e && e.length > 0 ? e : undefined)),
  category: z
    .preprocess((val) => {
      if (typeof val !== 'string') return undefined;
      const upper = val.trim().toUpperCase();
      return upper || undefined;
    }, z.enum(['ALL', 'PAID', 'FREE', 'COMPLIMENTARY']).optional()),
  search: z
    .string()
    .trim()
    .optional()
    .transform((s) => (s && s.length > 0 ? s : undefined)),
  page: z
    .preprocess((val) => {
      if (val === undefined || val === null || val === '') return 1;
      const num = Number(val);
      return Number.isFinite(num) ? num : NaN;
    }, z.number().int().min(1, 'Page must be an integer >= 1'))
    .default(1),
  limit: z
    .preprocess((val) => {
      if (val === undefined || val === null || val === '') return 20;
      const num = Number(val);
      return Number.isFinite(num) ? num : NaN;
    }, z.number().int().min(1, 'Limit must be >= 1').max(100, 'Limit cannot exceed 100'))
    .default(20),
  sortBy: z
    .enum(['createdAt', 'updatedAt', 'totalInCents', 'orderNumber'])
    .default('createdAt'),
  sortOrder: z
    .enum(['asc', 'desc'])
    .default('desc'),
});

export type OrganizerOrdersQuery = z.infer<typeof organizerOrdersQuerySchema>;

export const organizerOrderAttendanceQuerySchema = z.object({
  eventId: z
    .string()
    .trim()
    .max(128, 'eventId is invalid')
    .optional()
    .transform((e) => (e && e.length > 0 && e.toUpperCase() !== 'ALL' ? e : undefined)),
});

export type OrganizerOrderAttendanceQuery = z.infer<typeof organizerOrderAttendanceQuerySchema>;

export const manualSoldOutBodySchema = z.object({
  isManuallySoldOut: z.boolean(),
});

export type ManualSoldOutBodyInput = z.infer<typeof manualSoldOutBodySchema>;

export const publishTierOverrideSchema = z.object({
  tierId: z.string().trim().min(1, 'Ticket tier ID is required').max(128, 'Ticket tier ID is invalid'),
  totalCapacity: z.number().int().min(1, 'Capacity must be at least 1').optional(),
  salesDisabled: z.boolean().optional(),
});

export type PublishTierOverrideInput = z.infer<typeof publishTierOverrideSchema>;

export const publishEventBodySchema = z.object({
  publishSeries: z.boolean().optional(),
  tierOverrides: boundedArray(publishTierOverrideSchema, {
    max: 50,
    maxMessage: 'Maximum 50 ticket tier overrides allowed',
  }).optional(),
});

export type PublishEventBodyInput = z.infer<typeof publishEventBodySchema>;

export const preLaunchEventBodySchema = z.object({
  preLaunchSeries: z.boolean().optional(),
  showOnExplore: z.boolean().optional(),
});

export type PreLaunchEventBodyInput = z.infer<typeof preLaunchEventBodySchema>;

export const organizerOrderParamsSchema = z.object({
  orderId: z.string().trim().min(1, 'Order ID is required').max(128, 'Order ID is invalid'),
});

export const organizerOrderTicketParamsSchema = z.object({
  orderId: z.string().trim().min(1, 'Order ID is required').max(128, 'Order ID is invalid'),
  ticketId: z.string().trim().min(1, 'Ticket ID is required').max(128, 'Ticket ID is invalid'),
});

