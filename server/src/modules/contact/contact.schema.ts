import { z } from 'zod';

const NO_HEADER_BREAKS_REGEX = /^[^\r\n\0]*$/;

export const CONTACT_LIMITS = {
  NAME_MIN: 2,
  NAME_MAX: 120,
  EMAIL_MAX: 254,
  SUBJECT_MIN: 3,
  SUBJECT_MAX: 150,
  MESSAGE_MIN: 10,
  MESSAGE_MAX: 3000,
  HONEYPOT_MAX: 200,
} as const;

export const contactSubmissionSchema = z.object({
  name: z
    .string({ required_error: 'Name is required.' })
    .refine((v) => NO_HEADER_BREAKS_REGEX.test(v), 'Name contains invalid characters.')
    .transform((v) => v.trim())
    .refine(
      (v) => v.length >= CONTACT_LIMITS.NAME_MIN,
      `Name must be at least ${CONTACT_LIMITS.NAME_MIN} characters.`
    )
    .refine(
      (v) => v.length <= CONTACT_LIMITS.NAME_MAX,
      `Name must be ${CONTACT_LIMITS.NAME_MAX} characters or fewer.`
    ),

  email: z
    .string({ required_error: 'Email address is required.' })
    .refine((v) => NO_HEADER_BREAKS_REGEX.test(v), 'Email address contains invalid characters.')
    .transform((v) => v.trim().toLowerCase())
    .refine(
      (v) => v.length <= CONTACT_LIMITS.EMAIL_MAX,
      `Email address must be ${CONTACT_LIMITS.EMAIL_MAX} characters or fewer.`
    )
    .pipe(z.string().email('Please enter a valid email address.')),

  subject: z
    .string({ required_error: 'Subject is required.' })
    .refine((v) => NO_HEADER_BREAKS_REGEX.test(v), 'Subject contains invalid characters.')
    .transform((v) => v.trim())
    .refine(
      (v) => v.length >= CONTACT_LIMITS.SUBJECT_MIN,
      `Subject must be at least ${CONTACT_LIMITS.SUBJECT_MIN} characters.`
    )
    .refine(
      (v) => v.length <= CONTACT_LIMITS.SUBJECT_MAX,
      `Subject must be ${CONTACT_LIMITS.SUBJECT_MAX} characters or fewer.`
    ),

  message: z
    .string({ required_error: 'Message is required.' })
    .refine((v) => !v.includes('\0'), 'Message contains invalid characters.')
    .transform((v) => v.replace(/\r\n/g, '\n').trim())
    .refine(
      (v) => v.length >= CONTACT_LIMITS.MESSAGE_MIN,
      `Message must be at least ${CONTACT_LIMITS.MESSAGE_MIN} characters.`
    )
    .refine(
      (v) => v.length <= CONTACT_LIMITS.MESSAGE_MAX,
      `Message must be ${CONTACT_LIMITS.MESSAGE_MAX} characters or fewer.`
    ),

  // Hidden honeypot field: humans leave this empty; automated form fillers often populate it.
  website: z
    .string()
    .max(CONTACT_LIMITS.HONEYPOT_MAX)
    .optional(),
});

export type ContactSubmissionInput = z.infer<typeof contactSubmissionSchema>;
