import crypto from 'node:crypto';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import sharp from 'sharp';
import { Readable } from 'stream';
import { env } from '../config/env';
import { BadRequestError, ServiceUnavailableError } from '../utils/errors';
import { summarizeSafeErrorForLog } from '../utils/logRedaction.js';

export const CLOUDINARY_FOLDER = 'outside-vip/event-covers';
export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_IMAGE_FORMATS = ['jpg', 'png', 'webp'] as const;
export const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const MAX_IMAGE_DIMENSION_PX = 8192;
export const MAX_IMAGE_PIXELS = 40_000_000;
export const CLOUDINARY_MAX_OUTPUT_DIMENSION_PX = 4096;
export const CLOUDINARY_INCOMING_TRANSFORMATION = `c_limit,h_${CLOUDINARY_MAX_OUTPUT_DIMENSION_PX},w_${CLOUDINARY_MAX_OUTPUT_DIMENSION_PX}`;

const SAFE_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_ASSET_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,255}$/;

export type ParsedEventCoverPublicId =
  | { kind: 'scoped'; publicId: string; ownerUserId: string }
  | { kind: 'legacy'; publicId: string }
  | { kind: 'invalid' };

/**
 * Validates and builds the user-scoped Cloudinary folder for an organizer/editor.
 */
export function getOrganizerCloudinaryFolder(userId: string): string {
  if (typeof userId !== 'string') {
    throw new Error('Valid userId is required for Cloudinary folder scoping.');
  }
  const trimmed = userId.trim();
  if (!SAFE_USER_ID_PATTERN.test(trimmed)) {
    throw new Error('Invalid userId format for Cloudinary folder scoping.');
  }
  return `${CLOUDINARY_FOLDER}/${trimmed}`;
}

/**
 * Strictly parses a Cloudinary public_id within `outside-vip/event-covers/`,
 * rejecting traversal segments, encoded characters, backslashes, URLs, and loose prefixes.
 *
 * Returns:
 * - `scoped`: `outside-vip/event-covers/<userId>/<asset...>` (new user-scoped uploads)
 * - `legacy`: `outside-vip/event-covers/<asset>` (legacy pre-migration flat uploads)
 * - `invalid`: anything malformed, traversal-like, or outside the expected hierarchy
 */
export function parseEventCoverPublicId(publicId?: string | null): ParsedEventCoverPublicId {
  if (!publicId || typeof publicId !== 'string') {
    return { kind: 'invalid' };
  }

  const trimmed = publicId.trim();
  if (!trimmed || trimmed.length > 512) {
    return { kind: 'invalid' };
  }

  // Reject URL schemes, query/fragment injection, percent-encoding, backslashes, whitespace, control chars, or '..'
  if (
    /[\s\\?%#]/.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.includes('//')
  ) {
    return { kind: 'invalid' };
  }

  const requiredPrefix = `${CLOUDINARY_FOLDER}/`;
  if (!trimmed.startsWith(requiredPrefix)) {
    return { kind: 'invalid' };
  }

  const relativePath = trimmed.slice(requiredPrefix.length);
  if (!relativePath) {
    return { kind: 'invalid' };
  }

  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('..') ||
      segment.startsWith('.') ||
      segment.endsWith('.') ||
      !SAFE_ASSET_SEGMENT_PATTERN.test(segment)
    ) {
      return { kind: 'invalid' };
    }
  }

  if (segments.length === 1) {
    return { kind: 'legacy', publicId: trimmed };
  }

  const ownerSegment = segments[0];
  if (!SAFE_USER_ID_PATTERN.test(ownerSegment)) {
    return { kind: 'invalid' };
  }

  return {
    kind: 'scoped',
    publicId: trimmed,
    ownerUserId: ownerSegment,
  };
}

function normalizeAuthorizedOwnerIds(
  authorizedOwnerIds?: string | ReadonlyArray<string>
): string[] {
  if (!authorizedOwnerIds) return [];
  const rawList = typeof authorizedOwnerIds === 'string' ? [authorizedOwnerIds] : authorizedOwnerIds;
  const normalized: string[] = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (SAFE_USER_ID_PATTERN.test(trimmed) && !normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  return normalized;
}

/**
 * Verifies exact folder ownership for a user-scoped Cloudinary asset (`outside-vip/event-covers/<userId>/...`).
 * Legacy unscoped assets never match ownership automatically.
 */
export function isCloudinaryAssetOwnedBy(
  publicId: string | null | undefined,
  authorizedOwnerIds?: string | ReadonlyArray<string>
): boolean {
  const allowed = normalizeAuthorizedOwnerIds(authorizedOwnerIds);
  if (allowed.length === 0) return false;
  const parsed = parseEventCoverPublicId(publicId);
  if (parsed.kind !== 'scoped') return false;
  return allowed.includes(parsed.ownerUserId);
}

function assertValidUploadFolder(folder: string): string {
  const trimmed = (folder || '').trim();
  const requiredPrefix = `${CLOUDINARY_FOLDER}/`;
  if (trimmed.startsWith(requiredPrefix)) {
    const userPart = trimmed.slice(requiredPrefix.length);
    if (SAFE_USER_ID_PATTERN.test(userPart)) {
      return trimmed;
    }
  }
  throw new BadRequestError('Invalid Cloudinary upload folder; uploads must target an authorized user folder.');
}

function generateUploadAssetId(): string {
  return `evt_${crypto.randomUUID().replace(/-/g, '')}`;
}

if (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

/**
 * Check if Cloudinary credentials are fully configured on the server
 */
export function isCloudinaryConfigured(): boolean {
  return Boolean(
    env.CLOUDINARY_CLOUD_NAME &&
    env.CLOUDINARY_CLOUD_NAME.trim().length > 0 &&
    env.CLOUDINARY_API_KEY &&
    env.CLOUDINARY_API_KEY.trim().length > 0 &&
    env.CLOUDINARY_API_SECRET &&
    env.CLOUDINARY_API_SECRET.trim().length > 0
  );
}

export interface ImageValidationResult {
  isValid: boolean;
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  error?: string;
}

function looksLikeSvgOrTextMarkup(buffer: Buffer): boolean {
  const head = buffer.subarray(0, Math.min(buffer.length, 512)).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<!doctype svg')) {
    return true;
  }
  if ((head.startsWith('<?xml') || head.startsWith('<!--')) && head.includes('<svg')) {
    return true;
  }
  return false;
}

export function validateImageBuffer(buffer: Buffer): ImageValidationResult {
  if (!buffer || buffer.length === 0) {
    return { isValid: false, error: 'No image data received or file is empty.' };
  }

  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    return {
      isValid: false,
      error: `Image file exceeds maximum allowed size of 5 MB (received ${(buffer.length / (1024 * 1024)).toFixed(2)} MB).`,
    };
  }

  if (looksLikeSvgOrTextMarkup(buffer)) {
    return {
      isValid: false,
      error: 'SVG files are not permitted. Only authentic JPEG, PNG, and WebP raster images are allowed.',
    };
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { isValid: true, mimeType: 'image/jpeg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { isValid: true, mimeType: 'image/png' };
  }

  // WebP: RIFF...WEBP
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { isValid: true, mimeType: 'image/webp' };
  }

  return {
    isValid: false,
    error: 'Invalid image format. Only authentic JPEG, PNG, and WebP images are permitted.',
  };
}

/**
 * Full structural & dimension validation for server-mediated image uploads.
 * Rejects SVG, raw, video, malformed containers, and oversized pixel dimensions.
 */
export async function validateRasterImageForUpload(buffer: Buffer): Promise<{
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  format: 'jpeg' | 'png' | 'webp';
  width: number;
  height: number;
}> {
  const magic = validateImageBuffer(buffer);
  if (!magic.isValid || !magic.mimeType) {
    throw new BadRequestError(magic.error || 'Invalid image file.', 'INVALID_IMAGE_FILE');
  }

  let metadata: sharp.Metadata;
  try {
    metadata = await sharp(buffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: 'error',
    }).metadata();
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.toLowerCase().includes('pixel limit')) {
      throw new BadRequestError(
        `Image dimensions exceed maximum allowed pixel limit (${MAX_IMAGE_PIXELS.toLocaleString()} pixels).`,
        'IMAGE_DIMENSIONS_TOO_LARGE'
      );
    }
    throw new BadRequestError(
      'Corrupted or unsupported image payload. Only valid JPEG, PNG, and WebP raster images are permitted.',
      'INVALID_IMAGE_FILE'
    );
  }

  if (metadata.format !== 'jpeg' && metadata.format !== 'png' && metadata.format !== 'webp') {
    throw new BadRequestError(
      'Unsupported image format. Only JPEG, PNG, and WebP raster images are allowed.',
      'INVALID_IMAGE_FORMAT'
    );
  }

  const expectedFormat =
    magic.mimeType === 'image/jpeg'
      ? 'jpeg'
      : magic.mimeType === 'image/png'
        ? 'png'
        : 'webp';
  if (metadata.format !== expectedFormat) {
    throw new BadRequestError('Image file header does not match container format.', 'INVALID_IMAGE_FILE');
  }

  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width < 1 || height < 1) {
    throw new BadRequestError('Image has invalid dimensions.', 'INVALID_IMAGE_DIMENSIONS');
  }
  if (width > MAX_IMAGE_DIMENSION_PX || height > MAX_IMAGE_DIMENSION_PX || width * height > MAX_IMAGE_PIXELS) {
    throw new BadRequestError(
      `Image dimensions exceed maximum allowed size (${MAX_IMAGE_DIMENSION_PX}x${MAX_IMAGE_DIMENSION_PX}px).`,
      'IMAGE_DIMENSIONS_TOO_LARGE'
    );
  }

  return {
    mimeType: magic.mimeType,
    format: metadata.format,
    width,
    height,
  };
}

export interface SignedUploadOptions {
  uploadPreset?: string;
}

export function generateSignedUploadParams(folder: string, options?: SignedUploadOptions) {
  if (!isCloudinaryConfigured()) {
    throw new ServiceUnavailableError(
      'Cloudinary is not configured on the server. Please configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.',
      'CLOUDINARY_NOT_CONFIGURED'
    );
  }

  const effectivePreset = (
    options?.uploadPreset ??
    process.env.CLOUDINARY_UPLOAD_PRESET ??
    ''
  ).trim();

  const validatedFolder = assertValidUploadFolder(folder);
  const publicId = generateUploadAssetId();
  const timestamp = Math.floor(Date.now() / 1000);
  const paramsToSign: Record<string, string | number> = {
    allowed_formats: ALLOWED_IMAGE_FORMATS.join(','),
    folder: validatedFolder,
    overwrite: 'false',
    public_id: publicId,
    timestamp,
    transformation: CLOUDINARY_INCOMING_TRANSFORMATION,
    unique_filename: 'false',
    use_filename: 'false',
    ...(effectivePreset ? { upload_preset: effectivePreset } : {}),
  };

  const signature = cloudinary.utils.api_sign_request(paramsToSign, env.CLOUDINARY_API_SECRET);

  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    timestamp,
    folder: validatedFolder,
    publicId,
    allowedFormats: [...ALLOWED_IMAGE_FORMATS],
    maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
    maxDimensionPx: CLOUDINARY_MAX_OUTPUT_DIMENSION_PX,
    ...(effectivePreset ? { uploadPreset: effectivePreset } : {}),
    uploadParams: paramsToSign,
    signature,
    uploadUrl: `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`,
  };
}

export function generateThumbnailUrl(secureUrl: string): string {
  if (secureUrl.includes('/upload/')) {
    return secureUrl.replace('/upload/', '/upload/c_fill,g_auto,w_600,h_400,q_auto,f_auto/');
  }
  return secureUrl;
}

export interface UploadResult {
  secure_url: string;
  public_id: string;
  thumbnailUrl: string;
  format: string;
  width: number;
  height: number;
}

export async function uploadImageBuffer(
  buffer: Buffer,
  folder: string
): Promise<UploadResult> {
  if (!isCloudinaryConfigured()) {
    throw new ServiceUnavailableError(
      'Cloudinary is not configured on the server. Please configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.',
      'CLOUDINARY_NOT_CONFIGURED'
    );
  }

  const validatedFolder = assertValidUploadFolder(folder);
  await validateRasterImageForUpload(buffer);
  const assetId = generateUploadAssetId();

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: validatedFolder,
        public_id: assetId,
        overwrite: false,
        use_filename: false,
        unique_filename: false,
        resource_type: 'image',
        allowed_formats: [...ALLOWED_IMAGE_FORMATS],
        transformation: [
          {
            width: CLOUDINARY_MAX_OUTPUT_DIMENSION_PX,
            height: CLOUDINARY_MAX_OUTPUT_DIMENSION_PX,
            crop: 'limit',
          },
          { quality: 'auto', fetch_format: 'auto' },
        ],
      },
      (error, result: UploadApiResponse | undefined) => {
        if (error || !result) {
          return reject(error || new Error('Upload to Cloudinary failed without result.'));
        }

        const thumbnailUrl = generateThumbnailUrl(result.secure_url);

        resolve({
          secure_url: result.secure_url,
          public_id: result.public_id,
          thumbnailUrl,
          format: result.format,
          width: result.width,
          height: result.height,
        });
      }
    );

    const stream = new Readable();
    stream.push(buffer);
    stream.push(null);
    stream.pipe(uploadStream);
  });
}

export const CLOUDINARY_DESTROY_TIMEOUT_MS = 8_000;

export interface DeleteCloudinaryAssetOptions {
  authorizedOwnerIds?: string | ReadonlyArray<string>;
  timeoutMs?: number;
}

/**
 * Destroys a Cloudinary asset ONLY when:
 * 1. Cloudinary is configured.
 * 2. The publicId strictly parses as a user-scoped asset (`outside-vip/event-covers/<userId>/<asset>`).
 * 3. Its folder owner `<userId>` is explicitly authorized by server-side caller verification.
 *
 * Legacy unscoped paths, malformed IDs, traversal sequences, and similarly prefixed folders fail closed.
 * Enforces an explicit bounded HTTP/wall-clock timeout so cleanup locks cannot remain held indefinitely.
 */
export async function deleteCloudinaryAsset(
  publicId?: string | null,
  options?: DeleteCloudinaryAssetOptions
): Promise<boolean> {
  if (!isCloudinaryConfigured()) return false;
  if (!publicId || typeof publicId !== 'string') return false;

  const parsed = parseEventCoverPublicId(publicId);
  if (parsed.kind === 'invalid') {
    console.warn(`[Cloudinary] Skipped deletion: Asset "${publicId.trim()}" failed strict path validation.`);
    return false;
  }

  if (parsed.kind === 'legacy') {
    console.warn(
      `[Cloudinary] Skipped automated deletion for legacy unscoped asset "${parsed.publicId}".`
    );
    return false;
  }

  if (!isCloudinaryAssetOwnedBy(parsed.publicId, options?.authorizedOwnerIds)) {
    console.warn(
      `[Cloudinary] Skipped unauthorized deletion: Asset "${parsed.publicId}" is outside authorized owner folder(s).`
    );
    return false;
  }

  const rawTimeout = options?.timeoutMs ?? CLOUDINARY_DESTROY_TIMEOUT_MS;
  const effectiveTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1, Math.floor(rawTimeout))
      : CLOUDINARY_DESTROY_TIMEOUT_MS;

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    const destroyPromise = Promise.resolve(
      cloudinary.uploader.destroy(parsed.publicId, {
        invalidate: true,
        timeout: effectiveTimeoutMs,
      } as any)
    );
    // Prevent late unhandled rejection if the underlying request rejects after timeout wins the race.
    destroyPromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`Cloudinary destroy timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);
    });

    const res = await Promise.race([destroyPromise, timeoutPromise]);
    return res?.result === 'ok';
  } catch (err) {
    console.error(`[Cloudinary] Error destroying asset "${parsed.publicId}":`, summarizeSafeErrorForLog(err));
    return false;
  } finally {
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
    }
  }
}

export { cloudinary };
