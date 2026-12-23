import { z } from 'zod';

const HEADER_INJECTION_PATTERN = /[\r\n\u0000]/;

export const joinPreLaunchWaitlistSchema = z
  .object({
    fullName: z
      .string({ required_error: 'Full name is required.' })
      .trim()
      .min(2, 'Please enter your full name (at least 2 characters).')
      .max(120, 'Full name cannot exceed 120 characters.')
      .refine((v) => !HEADER_INJECTION_PATTERN.test(v), 'Invalid characters in full name.'),
    email: z
      .string({ required_error: 'Email address is required.' })
      .trim()
      .email('Please enter a valid email address.')
      .max(254, 'Email address is too long.')
      .refine((v) => !HEADER_INJECTION_PATTERN.test(v), 'Invalid characters in email address.'),
    // Optional invisible honeypot field to reject automated bot submissions
    website: z.string().max(256).optional(),
  })
  .strict();

export type JoinPreLaunchWaitlistInput = z.infer<typeof joinPreLaunchWaitlistSchema>;

export const unsubscribePreLaunchWaitlistSchema = z
  .object({
    token: z
      .string({ required_error: 'Unsubscribe token is required.' })
      .trim()
      .min(10, 'Invalid unsubscribe link.')
      .max(256, 'Invalid unsubscribe link.'),
  })
  .strict();

export type UnsubscribePreLaunchWaitlistInput = z.infer<
  typeof unsubscribePreLaunchWaitlistSchema
>;
