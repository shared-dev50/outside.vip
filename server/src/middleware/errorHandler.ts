import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import multer from 'multer';
import { Prisma } from '@prisma/client';
import { AppError, TooManyRequestsError } from '../utils/errors.js';
import { sanitizeErrorMessage } from '../modules/finance/stripeError.js';
import { summarizeSafeErrorForLog } from '../utils/logRedaction.js';

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    const retryAfter =
      err instanceof TooManyRequestsError &&
      typeof err.retryAfterSeconds === 'number' &&
      err.retryAfterSeconds > 0
        ? Math.max(1, Math.ceil(err.retryAfterSeconds))
        : undefined;

    if (retryAfter !== undefined) {
      res.set('Retry-After', String(retryAfter));
    }

    res.status(err.statusCode).json({
      success: false,
      error: {
        message: sanitizeErrorMessage(err.message),
        statusCode: err.statusCode,
        code: err.code || (err.statusCode === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      },
    });
    return;
  }

  if (err instanceof multer.MulterError) {
    const isFileTooLarge = err.code === 'LIMIT_FILE_SIZE';
    const statusCode = isFileTooLarge ? 413 : 400;
    const message = isFileTooLarge
      ? 'Image file exceeds maximum allowed size of 5 MB.'
      : err.message || 'Invalid multipart upload request.';

    res.status(statusCode).json({
      success: false,
      error: {
        message,
        statusCode,
        code: isFileTooLarge ? 'PAYLOAD_TOO_LARGE' : 'UPLOAD_VALIDATION_ERROR',
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    const formattedErrors = err.errors.map((e) => ({
      field: e.path.join('.'),
      message: e.message,
    }));

    res.status(400).json({
      success: false,
      error: {
        message: 'Validation failed',
        statusCode: 400,
        details: formattedErrors,
      },
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const target = (err.meta?.target as string[])?.join(', ') || 'field';
      res.status(409).json({
        success: false,
        error: {
          message: `A record with this ${target} already exists.`,
          statusCode: 409,
        },
      });
      return;
    }

    if (err.code === 'P2025') {
      res.status(404).json({
        success: false,
        error: {
          message: 'Requested record was not found.',
          statusCode: 404,
        },
      });
      return;
    }
  }

  console.error('Unhandled Server Error:', summarizeSafeErrorForLog(err));

  res.status(500).json({
    success: false,
    error: {
      message: 'Internal server error',
      statusCode: 500,
    },
  });
}
