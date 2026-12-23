import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { TicketStatus } from '@prisma/client';
import { BadRequestError } from '../../utils/errors.js';
import {
  DEFAULT_REMOTE_IMAGE_TIMEOUT_MS,
  MAX_REMOTE_IMAGE_BYTES,
  SafeRemoteImageFetchDeps,
  fetchSafeRemoteImageBytes,
  parseAndValidateRemoteImageUrl,
} from '../../utils/safeRemoteImageFetch.js';

export const MAX_PDF_IMAGE_BYTES = MAX_REMOTE_IMAGE_BYTES;
export const MAX_PDF_IMAGE_DIMENSION_PX = 8192;
export const MAX_PDF_IMAGE_PIXELS = 40_000_000;

const ALLOWED_RASTER_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'avif']);

export const INELIGIBLE_ADMISSION_TICKET_STATUSES: ReadonlySet<string> = new Set([
  TicketStatus.REFUND_PENDING,
  TicketStatus.REFUNDED,
  TicketStatus.CANCELLED,
]);

export function isTicketAdmissionEligible(status?: TicketStatus | string | null): boolean {
  if (!status) return true; // Backward compatibility for unit fixtures omitting status
  return !INELIGIBLE_ADMISSION_TICKET_STATUSES.has(status);
}

export function filterEligiblePdfTickets<
  T extends { id: string; status?: TicketStatus | string | null }
>(tickets: T[], specificTicketId?: string): T[] {
  if (specificTicketId) {
    const match = tickets.find((t) => t.id === specificTicketId);
    if (!match || !isTicketAdmissionEligible(match.status)) {
      return [];
    }
    return [match];
  }
  return tickets.filter((t) => isTicketAdmissionEligible(t.status));
}


interface TicketPdfEvent {
  title: string;
  status?: string | null;
  tagline?: string | null;
  description?: string | null;
  category: string;
  coverImageUrl?: string | null;
  venueName?: string | null;
  venueAddress?: string | null;
  city?: string | null;
  country?: string | null;
  startAt: Date | string;
  endAt?: Date | string | null;
  timezone?: string | null;
  ageRestriction?: string | null;
  organizer?: {
    name?: string | null;
    organizer?: {
      displayName?: string | null;
    } | null;
  } | null;
}

interface TicketPdfItem {
  id: string;
  ticketToken: string;
  status?: TicketStatus | string | null;
  attendeeName?: string | null;
  attendeeEmail?: string | null;
  ticketTier?: {
    id: string;
    name: string;
    description?: string | null;
    priceInCents: number;
    currency?: string | null;
    validityStartAt?: Date | string | null;
    validityEndAt?: Date | string | null;
  } | null;
}

interface TicketPdfOrder {
  orderNumber: string;
  createdAt: Date | string;
  customerName: string;
  customerEmail: string;
  event: TicketPdfEvent;
  tickets: TicketPdfItem[];
}

/**
 * Format event date range matching the ticket reference:
 * e.g. "Sat, Nov 21, 2026, 10:00 PM – Sun, Nov 22, 2026, 2:00 AM"
 */
function formatEventDateRange(start: Date | string, end?: Date | string | null, timezone = 'America/New_York'): string {
  try {
    const startDate = new Date(start);
    const startStr = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timezone || 'America/New_York',
    }).format(startDate);

    if (!end) return startStr;

    const endDate = new Date(end);
    const endStr = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timezone || 'America/New_York',
    }).format(endDate);

    return `${startStr} – ${endStr}`;
  } catch {
    return new Date(start).toLocaleString();
  }
}

/**
 * Format order creation date matching the reference:
 * e.g. "Thu, Oct 15, 2026, 11:36 PM"
 */
function formatOrderDate(date: Date | string): string {
  try {
    const d = new Date(date);
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(d);
  } catch {
    return new Date(date).toLocaleString();
  }
}

/**
 * Validates that an image URL is a public external HTTP/HTTPS URL without embedded credentials
 * or private/loopback/link-local/multicast/reserved network destinations (SSRF prevention).
 */
export function isSafeRemoteImageUrl(rawUrl?: string | null): boolean {
  return parseAndValidateRemoteImageUrl(rawUrl) !== null;
}

/**
 * Normalizes Cloudinary image URLs to request JPEG delivery (f_jpg,q_auto) so PDFKit can render them natively.
 */
export function toPdfOptimizedImageUrl(rawUrl?: string | null): string | null {
  const parsed = parseAndValidateRemoteImageUrl(rawUrl);
  if (!parsed) return null;

  const normalized = parsed.toString();
  if (parsed.hostname.toLowerCase() === 'res.cloudinary.com' && parsed.pathname.includes('/image/upload/')) {
    let transformed = normalized.replace(/\.(webp|avif|gif|svg|png|jpeg|jpg)($|\?)/i, '.jpg$2');
    if (!transformed.includes('.jpg')) {
      const [base, query] = transformed.split('?');
      transformed = `${base}.jpg${query ? `?${query}` : ''}`;
    }

    if (transformed.includes('/upload/')) {
      if (transformed.includes('f_auto')) {
        transformed = transformed.replace(/f_auto/g, 'f_jpg');
      } else if (!transformed.includes('f_jpg') && !transformed.includes('f_png')) {
        transformed = transformed.replace('/upload/', '/upload/f_jpg,q_auto/');
      }
    }
    return transformed;
  }

  return normalized;
}

/**
 * Inspects buffer magic bytes and returns true if already compatible with PDFKit (JPEG or PNG).
 */
export function isPdfCompatibleImageBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 4) return false;
  // JPEG magic: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG magic: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  return false;
}

/**
 * Ensures an image buffer is in a valid, bounded raster format PDFKit can render (JPEG or PNG)
 * and bakes in EXIF orientation while defending against oversized decoded dimensions / bombs.
 */
export async function ensurePdfCompatibleImageBuffer(buf: Buffer): Promise<Buffer | null> {
  if (!buf || buf.length === 0 || buf.length > MAX_PDF_IMAGE_BYTES) {
    return null;
  }

  const isNativePdfFormat = isPdfCompatibleImageBuffer(buf);

  try {
    const metadata = await sharp(buf, { limitInputPixels: MAX_PDF_IMAGE_PIXELS }).metadata();
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;

    if (
      !metadata.format ||
      !ALLOWED_RASTER_FORMATS.has(metadata.format) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 1 ||
      height < 1 ||
      width > MAX_PDF_IMAGE_DIMENSION_PX ||
      height > MAX_PDF_IMAGE_DIMENSION_PX ||
      width * height > MAX_PDF_IMAGE_PIXELS
    ) {
      return null;
    }

    const needsExifRotation = Boolean(metadata.orientation && metadata.orientation >= 2);
    if (isNativePdfFormat && !needsExifRotation) {
      return buf;
    }

    const pipeline = sharp(buf, { limitInputPixels: MAX_PDF_IMAGE_PIXELS }).rotate();
    const encoded =
      metadata.format === 'png' && !needsExifRotation
        ? await pipeline.png().toBuffer()
        : await pipeline.jpeg({ quality: 90, progressive: false }).toBuffer();

    if (encoded.length === 0 || encoded.length > MAX_PDF_IMAGE_BYTES) {
      return null;
    }

    return isPdfCompatibleImageBuffer(encoded) ? encoded : null;
  } catch {
    return null;
  }
}

export type PdfCoverImageOrientation = 'portrait' | 'landscape' | 'square';

export interface PdfCoverImageLayout {
  width: number;
  height: number;
  orientation: PdfCoverImageOrientation;
}

/**
 * Computes rendered PDF cover dimensions preserving the image's natural orientation and aspect ratio
 * without stretching or cropping.
 */
export function computePdfCoverImageLayout(
  imageWidth: number,
  imageHeight: number,
  maxWidth = 531.28,
  maxHeight = 250
): PdfCoverImageLayout {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return { width: maxWidth, height: 190, orientation: 'landscape' };
  }

  const scale = Math.min(maxWidth / imageWidth, maxHeight / imageHeight);
  const width = Math.round(imageWidth * scale * 100) / 100;
  const height = Math.round(imageHeight * scale * 100) / 100;
  const ratioDiff = Math.abs(imageWidth - imageHeight) / Math.max(imageWidth, imageHeight);

  let orientation: PdfCoverImageOrientation;
  if (ratioDiff <= 0.01) {
    orientation = 'square';
  } else if (imageHeight > imageWidth) {
    orientation = 'portrait';
  } else {
    orientation = 'landscape';
  }

  return { width, height, orientation };
}

async function resolvePdfCoverImageLayout(
  buf: Buffer,
  maxWidth: number,
  maxHeight = 250
): Promise<PdfCoverImageLayout> {
  try {
    const meta = await sharp(buf, { limitInputPixels: MAX_PDF_IMAGE_PIXELS }).metadata();
    const rawW = meta.width ?? 0;
    const rawH = meta.height ?? 0;
    const swapsAxes = Boolean(meta.orientation && meta.orientation >= 5 && meta.orientation <= 8);
    const width = swapsAxes ? rawH : rawW;
    const height = swapsAxes ? rawW : rawH;
    return computePdfCoverImageLayout(width, height, maxWidth, maxHeight);
  } catch {
    return computePdfCoverImageLayout(0, 0, maxWidth, maxHeight);
  }
}

export async function fetchImageBuffer(
  url?: string | null,
  timeoutMs = DEFAULT_REMOTE_IMAGE_TIMEOUT_MS,
  deps?: SafeRemoteImageFetchDeps
): Promise<Buffer | null> {
  if (!url || typeof url !== 'string') return null;

  const targetUrl = toPdfOptimizedImageUrl(url);
  if (!targetUrl) return null;

  const rawBuffer = await fetchSafeRemoteImageBytes(
    targetUrl,
    {
      timeoutMs,
      maxBytes: MAX_PDF_IMAGE_BYTES,
    },
    deps
  );
  if (!rawBuffer) return null;

  return await ensurePdfCompatibleImageBuffer(rawBuffer);
}

async function generateQrBuffer(token: string): Promise<Buffer> {
  return QRCode.toBuffer(token, {
    type: 'png',
    margin: 1,
    errorCorrectionLevel: 'M',
    width: 320,
    color: {
      dark: '#111827',
      light: '#FFFFFF',
    },
  });
}

export async function generateTicketsPdf(
  order: TicketPdfOrder,
  specificTicketId?: string,
  options?: { skipCoverImageFetch?: boolean }
): Promise<Buffer> {
  if (order.event?.status === 'CANCELLED') {
    throw new BadRequestError(
      'This event has been cancelled. Admission passes are no longer valid or downloadable.',
      'EVENT_CANCELLED_NO_ADMISSION_PASSES'
    );
  }

  const ticketsToRender = filterEligiblePdfTickets(order.tickets, specificTicketId);

  if (ticketsToRender.length === 0) {
    throw new Error('No eligible admission tickets found for this order.');
  }

  // Pre-fetch cover image buffer once for all pages
  const coverImageBuffer = options?.skipCoverImageFetch
    ? null
    : await fetchImageBuffer(order.event.coverImageUrl);

  return new Promise(async (resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 32,
        info: {
          Title: `Outside.vip Passes - Order ${order.orderNumber}`,
          Author: 'Outside.vip',
          Subject: order.event.title,
        },
      });

      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

      const leftMargin = 32;
      const rightMargin = 595.28 - 32;
      const contentWidth = 531.28;
      const coverImageLayout = coverImageBuffer
        ? await resolvePdfCoverImageLayout(coverImageBuffer, contentWidth)
        : null;
      const totalTickets = order.tickets.length;

      for (let i = 0; i < ticketsToRender.length; i++) {
        const ticket = ticketsToRender[i];
        const ticketIndex = order.tickets.findIndex((t) => t.id === ticket.id);
        const displayIndex = ticketIndex !== -1 ? ticketIndex + 1 : i + 1;

        if (i > 0) {
          doc.addPage();
        }

        let currentY = 32;

        let renderedCover = false;
        let usedBannerHeight = coverImageLayout ? coverImageLayout.height : 190;

        if (coverImageBuffer && coverImageLayout) {
          const imageX = leftMargin + (contentWidth - coverImageLayout.width) / 2;
          doc.save();
          doc.roundedRect(imageX, currentY, coverImageLayout.width, coverImageLayout.height, 8).clip();
          try {
            doc.image(coverImageBuffer, imageX, currentY, {
              fit: [coverImageLayout.width, coverImageLayout.height],
              align: 'center',
              valign: 'center',
            });
            renderedCover = true;
          } catch {
            renderedCover = false;
          }
          doc.restore();

          if (renderedCover) {
            doc.save();
            doc.roundedRect(imageX, currentY, coverImageLayout.width, coverImageLayout.height, 8)
               .strokeColor('#E5E7EB')
               .lineWidth(0.75)
               .stroke();
            doc.restore();
          }
        }

        if (!renderedCover) {
          usedBannerHeight = 190;
          doc.save();
          doc.roundedRect(leftMargin, currentY, contentWidth, usedBannerHeight, 8).fill('#111827');
          doc.fillColor('#FAF8F5').fontSize(20).font('Helvetica-Bold')
             .text(order.event.title, leftMargin + 20, currentY + 70, { width: contentWidth - 40, align: 'center' });
          doc.fillColor('#9CA3AF').fontSize(9).font('Helvetica')
             .text(`${(order.event.category || 'EVENT').toUpperCase()} · OUTSIDE.VIP`, leftMargin + 20, currentY + 105, { width: contentWidth - 40, align: 'center' });
          doc.restore();
        }

        currentY += usedBannerHeight + 14;

        const headerTopY = currentY;
        const col1Width = 285;
        const col2X = leftMargin + 295;
        const col2Width = contentWidth - 295;

        doc.font('Helvetica-Bold').fontSize(14).fillColor('#111827')
           .text(order.event.title, leftMargin, headerTopY, { width: col1Width });

        const titleHeight = doc.heightOfString(order.event.title, { width: col1Width });
        const organizerName =
          order.event.organizer?.name ||
          order.event.organizer?.organizer?.displayName ||
          'Outside.vip Collective';

        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#4B5563')
           .text(`By ${organizerName.toUpperCase()}`, leftMargin, headerTopY + titleHeight + 4, { width: col1Width });

        let rightHeaderY = headerTopY;
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#6B7280')
           .text('TICKET VALIDITY', col2X, rightHeaderY);
        rightHeaderY += 10;

        const hasCustomValidity = Boolean(ticket.ticketTier?.validityStartAt || ticket.ticketTier?.validityEndAt);
        const validityText = hasCustomValidity
          ? formatEventDateRange(
              ticket.ticketTier?.validityStartAt || order.event.startAt,
              ticket.ticketTier?.validityEndAt || order.event.endAt,
              order.event.timezone || undefined
            )
          : formatEventDateRange(order.event.startAt, order.event.endAt, order.event.timezone || undefined);
        const eventDateText = formatEventDateRange(order.event.startAt, order.event.endAt, order.event.timezone || undefined);

        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1F2937')
           .text(validityText, col2X, rightHeaderY, { width: col2Width });
        rightHeaderY += doc.heightOfString(validityText, { width: col2Width }) + 6;

        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#6B7280')
           .text('ADDRESS', col2X, rightHeaderY);
        rightHeaderY += 10;

        const addressParts = [
          order.event.venueName,
          order.event.venueAddress,
          order.event.city,
          order.event.country,
        ].filter(Boolean);
        const addressText = addressParts.join(', ') || 'Venue Location';

        doc.font('Helvetica').fontSize(8.5).fillColor('#1F2937')
           .text(addressText, col2X, rightHeaderY, { width: col2Width });
        rightHeaderY += doc.heightOfString(addressText, { width: col2Width });

        currentY = Math.max(headerTopY + titleHeight + 24, rightHeaderY) + 12;

        doc.strokeColor('#E5E7EB').lineWidth(0.75)
           .moveTo(leftMargin, currentY)
           .lineTo(rightMargin, currentY)
           .stroke();

        currentY += 14;

        const bodyTopY = currentY;
        const bodyCol1Width = 300;
        const bodyCol2X = leftMargin + 318;
        const bodyCol2Width = 213;

        let leftColY = bodyTopY;
        const tierName = ticket.ticketTier?.name || 'General Admission Pass';
        doc.font('Helvetica-Bold').fontSize(13.5).fillColor('#111827')
           .text(tierName, leftMargin, leftColY, { width: bodyCol1Width });
        leftColY += 18;

        const desc = ticket.ticketTier?.description || order.event.description || order.event.tagline || '';
        if (desc) {
          // Truncate narrative cleanly if exceptionally long to prevent overlapping
          const cleanDesc = desc.length > 450 ? `${desc.slice(0, 447)}...` : desc;
          doc.font('Helvetica').fontSize(8.5).fillColor('#374151').lineGap(2)
             .text(cleanDesc, leftMargin, leftColY, { width: bodyCol1Width });
          leftColY += doc.heightOfString(cleanDesc, { width: bodyCol1Width, lineGap: 2 }) + 14;
        } else {
          leftColY += 8;
        }

        const priceCents = ticket.ticketTier?.priceInCents ?? 0;
        const formattedPrice = priceCents === 0 ? '$0.00 (Free)' : `$${(priceCents / 100).toFixed(2)}`;
        const shortToken = ticket.ticketToken.replace(/^tkt_sec_/, '').slice(0, 14);

        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#111827')
           .text(`Ticket #${shortToken} – Price: ${formattedPrice}`, leftMargin, leftColY);
        leftColY += 13;

        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#111827')
           .text(`Event date: ${eventDateText}`, leftMargin, leftColY, { width: bodyCol1Width });
        leftColY += doc.heightOfString(`Event date: ${eventDateText}`, { width: bodyCol1Width }) + 4;

        if (hasCustomValidity) {
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#111827')
             .text(`Entry validity: ${validityText}`, leftMargin, leftColY, { width: bodyCol1Width });
          leftColY += doc.heightOfString(`Entry validity: ${validityText}`, { width: bodyCol1Width }) + 4;
        }

        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#111827')
           .text(`Order #${order.orderNumber} – ${formatOrderDate(order.createdAt)}`, leftMargin, leftColY);
        leftColY += 13;

        const attendee = ticket.attendeeName || order.customerName || 'Attendee';
        const email = ticket.attendeeEmail || order.customerEmail || '';
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#111827')
           .text(`Customer: ${attendee} <${email}>`, leftMargin, leftColY, { width: bodyCol1Width });

        let rightColY = bodyTopY;

        const noticeBoxHeight = 44;
        doc.save();
        doc.roundedRect(bodyCol2X, rightColY, bodyCol2Width, noticeBoxHeight, 6)
           .fillAndStroke('#F9FAFB', '#E5E7EB');

        doc.roundedRect(bodyCol2X + 8, rightColY + 8, 28, 28, 4).fill('#111827');
        doc.strokeColor('#FFFFFF').lineWidth(1.5)
           .moveTo(bodyCol2X + 16, rightColY + 22)
           .lineTo(bodyCol2X + 21, rightColY + 27)
           .lineTo(bodyCol2X + 29, rightColY + 17)
           .stroke();

        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#111827')
           .text('Authentic pass verified by Outside.vip', bodyCol2X + 42, rightColY + 8, { width: bodyCol2Width - 48 });
        doc.font('Helvetica').fontSize(6.5).fillColor('#6B7280').lineGap(1)
           .text('Tickets acquired outside Outside.vip are not secure and do not guarantee entry.', bodyCol2X + 42, rightColY + 20, { width: bodyCol2Width - 48 });
        doc.restore();

        rightColY += noticeBoxHeight + 14;

        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#111827')
           .text(`Ticket ${displayIndex} / ${totalTickets}`, bodyCol2X, rightColY, { width: bodyCol2Width, align: 'center' });
        rightColY += 15;

        const qrBuffer = await generateQrBuffer(ticket.ticketToken);
        const qrSize = 130;
        const qrX = bodyCol2X + (bodyCol2Width - qrSize) / 2;
        doc.image(qrBuffer, qrX, rightColY, { width: qrSize, height: qrSize });
        rightColY += qrSize + 6;

        doc.font('Helvetica-Bold').fontSize(8).fillColor('#1F2937')
           .text(ticket.ticketToken, bodyCol2X, rightColY, { width: bodyCol2Width, align: 'center' });
        rightColY += 14;

        const agePolicy = order.event.ageRestriction || '18+';
        doc.font('Helvetica').fontSize(6.5).fillColor('#6B7280')
           .text(`${agePolicy} W/ ID`, bodyCol2X, rightColY, { width: bodyCol2Width, align: 'center' });
        rightColY += 9;

        doc.font('Helvetica').fontSize(6.5).fillColor('#6B7280')
           .text('Tickets sold are non-refundable', bodyCol2X, rightColY, { width: bodyCol2Width, align: 'center' });

        const footerY = 780;
        doc.font('Helvetica-Bold').fontSize(11).fillColor('#111827')
           .text('OUTSIDE.VIP', leftMargin, footerY, { width: contentWidth, align: 'center', characterSpacing: 1.5 });

        doc.font('Helvetica').fontSize(6.5).fillColor('#6B7280')
           .text('Delivered by Outside.vip · Verified Secure Event Ticketing · support@out-side.vip', leftMargin, footerY + 14, { width: contentWidth, align: 'center' });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
