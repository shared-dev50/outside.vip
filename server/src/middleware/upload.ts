import multer from 'multer';
import { BadRequestError } from '../utils/errors.js';
import { ALLOWED_IMAGE_MIME_TYPES, MAX_FILE_SIZE_BYTES } from '../lib/cloudinary.js';

const FORBIDDEN_UPLOAD_EXTENSION_PATTERN = /\.(svgz?|html?|xhtml|xml|js|mjs|cjs|ts|php|sh|exe|bat|cmd|mp4|mov|avi|mkv|webm|pdf)$/i;

export const uploadCoverMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
    fields: 5,
    parts: 10,
  },
  fileFilter: (_req, file, cb) => {
    const filename = (file.originalname || '').trim();
    if (FORBIDDEN_UPLOAD_EXTENSION_PATTERN.test(filename)) {
      cb(
        new BadRequestError(
          'Invalid file type. Only JPEG, PNG, and WebP raster images are allowed; SVG, raw, and video files are rejected.'
        )
      );
      return;
    }

    if ((ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new BadRequestError(
          'Invalid file type. Only JPEG, PNG, and WebP raster images are allowed.'
        )
      );
    }
  },
});
