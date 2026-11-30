import { z } from 'zod';

export interface BoundedArrayOptions {
  max: number;
  maxMessage?: string;
  min?: number;
  minMessage?: string;
}

/**
 * Mitigates GHSA-mrhx-c7xc-m3w5 on Zod v3 by failing closed in O(1) time when
 * an input array exceeds `max` before ZodArray validates individual elements
 * and accumulates unbounded ZodIssue entries.
 */
export function boundedArray<T extends z.ZodTypeAny>(
  itemSchema: T,
  options: BoundedArrayOptions
): z.ZodType<T['_output'][], z.ZodTypeDef, T['_input'][]> {
  let inner = z.array(itemSchema);
  if (options.min !== undefined) {
    inner = inner.min(options.min, options.minMessage);
  }
  inner = inner.max(options.max, options.maxMessage);

  return z
    .any()
    .superRefine((val, ctx) => {
      if (Array.isArray(val) && val.length > options.max) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_big,
          maximum: options.max,
          type: 'array',
          inclusive: true,
          message: options.maxMessage,
        });
        return z.NEVER;
      }
    })
    .pipe(inner);
}
