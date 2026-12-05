import { z } from 'zod';

export const MAX_COMPLIMENTARY_QUANTITY_PER_REQUEST = 10;
export const COMPLIMENTARY_NOTE_MIN_LENGTH = 2;
export const COMPLIMENTARY_NOTE_MAX_LENGTH = 120;
export const RECIPIENT_NAME_MAX_LENGTH = 120;

const NO_CONTROL_CHARS_REGEX = /^[^\r\n\0]+$/;
export const COMPLIMENTARY_IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{8,128}$/;

export const issueComplimentaryTicketsBodySchema = z.object({
  ticketTierId: z
    .string({ required_error: 'Ticket tier ID is required' })
    .trim()
    .min(1, 'Ticket tier ID is required')
    .max(128, 'Invalid ticket tier ID')
    .refine((v) => NO_CONTROL_CHARS_REGEX.test(v), 'Invalid characters in ticket tier ID'),
  recipientName: z
    .string({ required_error: 'Recipient name is required' })
    .trim()
    .min(1, 'Recipient name is required')
    .max(RECIPIENT_NAME_MAX_LENGTH, `Recipient name must be ${RECIPIENT_NAME_MAX_LENGTH} characters or fewer`)
    .refine((v) => NO_CONTROL_CHARS_REGEX.test(v), 'Invalid control characters in recipient name'),
  recipientEmail: z
    .string({ required_error: 'Recipient email is required' })
    .trim()
    .toLowerCase()
    .max(254, 'Recipient email is too long')
    .refine((v) => NO_CONTROL_CHARS_REGEX.test(v), 'Invalid control characters in recipient email')
    .pipe(z.string().email('Valid recipient email is required')),
  complimentaryNote: z
    .string({ required_error: 'Complimentary reason is required' })
    .trim()
    .min(
      COMPLIMENTARY_NOTE_MIN_LENGTH,
      `Complimentary reason must be at least ${COMPLIMENTARY_NOTE_MIN_LENGTH} characters`
    )
    .max(
      COMPLIMENTARY_NOTE_MAX_LENGTH,
      `Complimentary reason must be ${COMPLIMENTARY_NOTE_MAX_LENGTH} characters or fewer`
    )
    .refine((v) => NO_CONTROL_CHARS_REGEX.test(v), 'Invalid control characters in complimentary reason'),
  quantity: z
    .number({ invalid_type_error: 'Quantity must be a whole number' })
    .int('Quantity must be a whole number')
    .min(1, 'Quantity must be at least 1')
    .max(
      MAX_COMPLIMENTARY_QUANTITY_PER_REQUEST,
      `Cannot issue more than ${MAX_COMPLIMENTARY_QUANTITY_PER_REQUEST} complimentary tickets per request`
    )
    .default(1),
  idempotencyKey: z
    .string()
    .trim()
    .min(8, 'Idempotency key must be at least 8 characters long')
    .max(128, 'Idempotency key must be 128 characters or fewer')
    .regex(
      COMPLIMENTARY_IDEMPOTENCY_KEY_REGEX,
      'Idempotency key may only contain letters, numbers, dots, underscores, colons, and hyphens'
    )
    .optional(),
});

export type IssueComplimentaryTicketsBody = z.infer<typeof issueComplimentaryTicketsBodySchema>;
