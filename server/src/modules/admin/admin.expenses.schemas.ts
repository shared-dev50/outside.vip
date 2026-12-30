import {
  OperatingExpenseCategory,
  OperatingExpenseFrequency,
  OperatingExpenseStatus,
} from '@prisma/client';
import { z } from 'zod';

export const MAX_OPERATING_EXPENSE_AMOUNT_IN_CENTS = 100_000_000_000; // $1,000,000,000.00
export const MAX_EXPENSE_DATE_RANGE_DAYS = 3650; // up to 10 years for expense history filtering
export const MAX_EXPENSE_DATE_RANGE_MS = MAX_EXPENSE_DATE_RANGE_DAYS * 24 * 60 * 60 * 1000;

const ISO_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_OR_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2})))?$/;

function parseValidatedDateInput(
  raw: string,
  fieldLabel: string,
  boundary: 'start' | 'end' = 'start'
): { date: Date } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    return { error: `Invalid ${fieldLabel}.` };
  }

  const match = ISO_DATE_OR_DATETIME_REGEX.exec(trimmed);
  if (!match) {
    return {
      error: `Invalid ${fieldLabel} format. Expected YYYY-MM-DD or ISO-8601 timestamp.`,
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { error: `Calendar date out of supported range (2000–2100) in ${fieldLabel}.` };
  }

  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return { error: `Impossible calendar date in ${fieldLabel}.` };
  }

  if (match[4] !== undefined) {
    const hours = Number(match[4]);
    const minutes = Number(match[5]);
    const seconds = Number(match[6]);
    if (hours > 23 || minutes > 59 || seconds > 59) {
      return { error: `Invalid time component in ${fieldLabel}.` };
    }
  }

  if (match[10] !== undefined) {
    const tzHours = Number(match[10]);
    const tzMinutes = Number(match[11]);
    if (tzHours > 23 || tzMinutes > 59) {
      return { error: `Invalid timezone offset in ${fieldLabel}.` };
    }
  }

  const normalized = ISO_DATE_ONLY_REGEX.test(trimmed)
    ? `${trimmed}${boundary === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
    : trimmed;

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    return { error: `Invalid ${fieldLabel}.` };
  }

  return { date: parsed };
}

const optionalQueryStringSchema = z
  .union([z.string().max(64), z.undefined()])
  .transform((val) => {
    if (val === undefined) return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const paymentDateFieldSchema = z
  .string({ required_error: 'Payment date is required.' })
  .trim()
  .min(1, 'Payment date is required.')
  .transform((raw, ctx) => {
    const parsed = parseValidatedDateInput(raw, 'paymentDate', 'start');
    if ('error' in parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: parsed.error,
      });
      return z.NEVER;
    }
    return parsed.date;
  });

const currencyUsdOnlySchema = z
  .string()
  .trim()
  .transform((val) => val.toUpperCase())
  .refine((val) => val === 'USD', {
    message: 'Only USD operating expenses are supported.',
  });

const descriptionFieldSchema = z
  .union([z.string().max(2000, 'Description must be 2,000 characters or fewer.'), z.null(), z.undefined()])
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  });

export const operatingExpenseIdParamsSchema = z.object({
  expenseId: z
    .string()
    .trim()
    .min(1, 'Expense ID is required.')
    .max(128, 'Expense ID is invalid.'),
});

export const adminOperatingExpensesQuerySchema = z
  .object({
    category: z
      .union([z.nativeEnum(OperatingExpenseCategory), z.literal(''), z.undefined()])
      .transform((val) => (val ? val : undefined)),
    status: z
      .union([z.nativeEnum(OperatingExpenseStatus), z.literal(''), z.undefined()])
      .transform((val) => (val ? val : undefined)),
    startDate: optionalQueryStringSchema,
    endDate: optionalQueryStringSchema,
  })
  .superRefine((data, ctx) => {
    const hasStart = data.startDate !== undefined;
    const hasEnd = data.endDate !== undefined;

    if (hasStart !== hasEnd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasStart ? 'endDate' : 'startDate'],
        message: 'Both startDate and endDate must be provided together when filtering by date range.',
      });
      return;
    }

    if (!hasStart || !hasEnd) {
      return;
    }

    const parsedStart = parseValidatedDateInput(data.startDate!, 'startDate', 'start');
    if ('error' in parsedStart) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['startDate'],
        message: parsedStart.error,
      });
    }

    const parsedEnd = parseValidatedDateInput(data.endDate!, 'endDate', 'end');
    if ('error' in parsedEnd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: parsedEnd.error,
      });
    }

    if ('error' in parsedStart || 'error' in parsedEnd) {
      return;
    }

    if (parsedStart.date.getTime() > parsedEnd.date.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['startDate'],
        message: 'startDate must be before or equal to endDate.',
      });
      return;
    }

    if (parsedEnd.date.getTime() - parsedStart.date.getTime() > MAX_EXPENSE_DATE_RANGE_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: `Date range cannot exceed ${MAX_EXPENSE_DATE_RANGE_DAYS} days.`,
      });
    }
  })
  .transform((data) => {
    const startParsed = data.startDate
      ? parseValidatedDateInput(data.startDate, 'startDate', 'start')
      : null;
    const endParsed = data.endDate
      ? parseValidatedDateInput(data.endDate, 'endDate', 'end')
      : null;

    return {
      category: data.category,
      status: data.status,
      startDate: startParsed && 'date' in startParsed ? startParsed.date : undefined,
      endDate: endParsed && 'date' in endParsed ? endParsed.date : undefined,
    };
  });

export type AdminOperatingExpensesQuery = z.infer<typeof adminOperatingExpensesQuerySchema>;

export const createOperatingExpenseSchema = z.object({
  name: z
    .string({ required_error: 'Expense name is required.' })
    .trim()
    .min(1, 'Expense name is required.')
    .max(160, 'Expense name must be 160 characters or fewer.'),
  category: z.nativeEnum(OperatingExpenseCategory, {
    errorMap: () => ({ message: 'Invalid operating expense category.' }),
  }),
  amountInCents: z
    .number({ required_error: 'Amount in cents is required.' })
    .int('Amount must be a whole number of cents.')
    .min(1, 'Amount must be greater than $0.00.')
    .max(MAX_OPERATING_EXPENSE_AMOUNT_IN_CENTS, 'Amount exceeds maximum supported limit.'),
  currency: currencyUsdOnlySchema.optional().default('USD'),
  frequency: z.nativeEnum(OperatingExpenseFrequency, {
    errorMap: () => ({ message: 'Invalid operating expense frequency.' }),
  }),
  paymentDate: paymentDateFieldSchema,
  status: z
    .nativeEnum(OperatingExpenseStatus, {
      errorMap: () => ({ message: 'Invalid operating expense status.' }),
    })
    .optional()
    .default(OperatingExpenseStatus.ACTIVE),
  description: descriptionFieldSchema,
});

export type CreateOperatingExpenseInput = z.infer<typeof createOperatingExpenseSchema>;

export const updateOperatingExpenseSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Expense name cannot be empty.')
      .max(160, 'Expense name must be 160 characters or fewer.')
      .optional(),
    category: z
      .nativeEnum(OperatingExpenseCategory, {
        errorMap: () => ({ message: 'Invalid operating expense category.' }),
      })
      .optional(),
    amountInCents: z
      .number()
      .int('Amount must be a whole number of cents.')
      .min(1, 'Amount must be greater than $0.00.')
      .max(MAX_OPERATING_EXPENSE_AMOUNT_IN_CENTS, 'Amount exceeds maximum supported limit.')
      .optional(),
    currency: currencyUsdOnlySchema.optional(),
    frequency: z
      .nativeEnum(OperatingExpenseFrequency, {
        errorMap: () => ({ message: 'Invalid operating expense frequency.' }),
      })
      .optional(),
    paymentDate: paymentDateFieldSchema.optional(),
    status: z
      .nativeEnum(OperatingExpenseStatus, {
        errorMap: () => ({ message: 'Invalid operating expense status.' }),
      })
      .optional(),
    description: descriptionFieldSchema,
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.category !== undefined ||
      data.amountInCents !== undefined ||
      data.currency !== undefined ||
      data.frequency !== undefined ||
      data.paymentDate !== undefined ||
      data.status !== undefined ||
      data.description !== undefined,
    { message: 'At least one field must be provided to update an expense.' }
  );

export type UpdateOperatingExpenseInput = z.infer<typeof updateOperatingExpenseSchema>;
