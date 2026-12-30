import { z } from 'zod';

export const onboardingLinkSchema = z.object({
  returnUrl: z.string().url().optional(),
  refreshUrl: z.string().url().optional(),
  reconnect: z.boolean().optional(),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .length(2, 'Country must be a 2-letter ISO 3166-1 alpha-2 code.')
    .optional(),
});

export const loginLinkSchema = z.object({
  returnUrl: z.string().url().optional(),
});

export const updatePayoutScheduleSchema = z.object({
  interval: z.enum(['manual', 'daily', 'weekly', 'monthly']),
  weeklyAnchor: z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']).optional(),
  monthlyAnchor: z.number().int().min(1).max(31).optional(),
  delayDays: z.number().int().min(0).max(30).optional(),
});

export const withdrawFundsSchema = z.object({
  amountInCents: z.number().int().min(100, 'Minimum withdrawal amount is $1.00 (100 cents).'),
  idempotencyKey: z.string().min(1).max(100).optional(),
  notes: z.string().max(255).optional(),
});

export const adminWithdrawFundsSchema = z.object({
  organizerId: z.string().uuid('Valid organizer user ID is required.'),
  amountInCents: z.number().int().min(100, 'Minimum withdrawal amount is $1.00 (100 cents).'),
  idempotencyKey: z.string().min(1).max(100).optional(),
  notes: z.string().max(255).optional(),
});

export const adminReplaceConnectedAccountSchema = z.object({
  organizerId: z.string().uuid('Valid organizer user ID is required.'),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .length(2, 'Country must be a 2-letter ISO 3166-1 alpha-2 code.')
    .optional(),
  reason: z.string().trim().min(5, 'An audit reason (minimum 5 characters) is required.').max(500),
});

export const eventFinancialBreakdownQuerySchema = z.object({
  search: z.string().trim().max(120).optional().default(''),
  status: z.enum(['all', 'upcoming', 'past', 'cancelled']).optional().default('all'),
  sort: z
    .enum(['newest', 'oldest', 'highest_net_earnings'])
    .optional()
    .default('newest'),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce
    .number()
    .int()
    .refine((v) => v === 10 || v === 25 || v === 50, {
      message: 'pageSize must be 10, 25, or 50.',
    })
    .optional()
    .default(10),
});
