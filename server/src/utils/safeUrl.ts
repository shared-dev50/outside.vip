import { z } from 'zod';

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const EXPLICIT_HTTP_SCHEME_REGEX = /^https?:\/\//i;

/**
 * Validates that an untrusted external URL uses only explicit `http:` or `https:`
 * schemes, rejecting `javascript:`, `data:`, `vbscript:`, protocol-relative URLs,
 * backslashes, control characters, whitespace obfuscation, and malformed URLs.
 *
 * Returns the trimmed safe URL string, or `null` when invalid/unsafe.
 */
export function validateSafeHttpUrl(rawUrl?: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }

  // Reject any ASCII control character (including tabs, newlines, null bytes) anywhere in the raw input
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  // Reject protocol-relative paths (//evil.com), backslashes, and whitespace inside scheme/origin
  if (trimmed.startsWith('//') || trimmed.includes('\\')) {
    return null;
  }

  if (!EXPLICIT_HTTP_SCHEME_REGEX.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (!parsed.hostname || parsed.hostname.trim().length === 0) {
    return null;
  }

  if (CONTROL_CHAR_REGEX.test(parsed.href)) {
    return null;
  }

  return trimmed;
}

/**
 * Read-time sanitizer for persisted URL fields. Preserves legitimate `http:`/`https:` URLs
 * and drops unsafe/malformed legacy values to `null` without rewriting them.
 */
export function sanitizePersistedHttpUrl(rawUrl?: string | null): string | null {
  return validateSafeHttpUrl(rawUrl);
}

/**
 * Zod schema for required safe `http:`/`https:` URL inputs.
 */
export function requiredSafeHttpUrlSchema(
  label = 'URL',
  maxLength = 2048,
  options?: { base64RejectionMessage?: string }
) {
  return z
    .string()
    .max(maxLength, `${label} must be at most ${maxLength} characters`)
    .superRefine((val, ctx) => {
      if (options?.base64RejectionMessage && val.trim().toLowerCase().startsWith('data:image/')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: options.base64RejectionMessage,
        });
        return;
      }
      if (validateSafeHttpUrl(val) === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be a valid http:// or https:// URL`,
        });
      }
    })
    .transform((val) => validateSafeHttpUrl(val)!);
}

/**
 * Zod schema for optional/nullable safe `http:`/`https:` URL inputs.
 * Empty string (`""` or ASCII spaces only) normalizes cleanly to `null`;
 * control characters (`\t`, `\n`, `\r`, `\0`) and unsafe schemes fail validation.
 */
export function optionalSafeHttpUrlSchema(
  label = 'URL',
  maxLength = 2048,
  options?: { base64RejectionMessage?: string }
) {
  return z
    .string()
    .max(maxLength, `${label} must be at most ${maxLength} characters`)
    .optional()
    .nullable()
    .transform((val, ctx) => {
      if (val === undefined || val === null) {
        return val;
      }
      if (CONTROL_CHAR_REGEX.test(val)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} contains invalid control characters`,
        });
        return z.NEVER;
      }
      const trimmed = val.trim();
      if (trimmed === '') {
        return null;
      }
      if (options?.base64RejectionMessage && trimmed.toLowerCase().startsWith('data:image/')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: options.base64RejectionMessage,
        });
        return z.NEVER;
      }
      const validated = validateSafeHttpUrl(trimmed);
      if (validated === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be a valid http:// or https:// URL`,
        });
        return z.NEVER;
      }
      return validated;
    });
}
