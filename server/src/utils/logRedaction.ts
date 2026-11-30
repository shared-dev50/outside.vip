const SENSITIVE_QUERY_PARAM_REGEX =
  /([?&](?:token|offerToken|accessToken|access_token|orderAccessToken|orderToken|eventAccessToken|resetToken|passwordResetToken|inviteToken|secret|code|otp|csrf|csrfToken|x-csrf-token|key|apiKey|api_key|signature|sig|auth|t)=)[^&#\s"'`<>]*/gi;

const SENSITIVE_PATH_SEGMENT_REGEX =
  /(\/(?:invitations|waitlist\/offers|offers|reset-password)\/)(?!(?:validate|accept|request-otp|verify-otp|decline)(?:[/?#]|$))([^/?#\s"'`<>]+)/gi;

const SAFE_STACK_LINE_COUNT = 5;

/**
 * Redacts sensitive query parameters and token-bearing path segments from a request
 * URL or redirect/claim link before writing it to logs.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return '/';
  }

  return rawUrl
    .replace(SENSITIVE_QUERY_PARAM_REGEX, '$1[REDACTED]')
    .replace(SENSITIVE_PATH_SEGMENT_REGEX, '$1[REDACTED]');
}

/**
 * Redacts bearer tokens, session cookies, API keys, app tokens, and token-bearing
 * URLs from free-form log strings while preserving diagnostic context.
 */
export function redactLogString(raw: string, extraSecrets: string[] = []): string {
  if (!raw || typeof raw !== 'string') {
    return '';
  }

  let clean = raw;

  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      clean = clean.split(secret).join('[REDACTED]');
    }
  }

  clean = clean
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(__Host-outside_sid|outside_sid)=[^;\s"'`<>]+/gi,
      '$1=[REDACTED]'
    )
    .replace(
      /((?:authorization|cookie|set-cookie|x-event-access-token|x-order-token|x-csrf-token)\s*[:=]\s*)[^\r\n,;}"']+/gi,
      '$1[REDACTED]'
    )
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9*_-]{4,}/gi, '[REDACTED_STRIPE_KEY]')
    .replace(/\bwhsec_[A-Za-z0-9*_-]{4,}/gi, '[REDACTED_STRIPE_WEBHOOK_SECRET]')
    .replace(/\bre_[A-Za-z0-9_-]{6,}/g, '[REDACTED_API_KEY]')
    .replace(/\boat_[A-Za-z0-9_-]{6,}/gi, '[REDACTED_ORDER_TOKEN]')
    .replace(/\btkt_sec_[A-Za-z0-9_-]{6,}/gi, '[REDACTED_TICKET_TOKEN]')
    .replace(/\bwlot_[A-Za-z0-9_-]{6,}/gi, '[REDACTED_WAITLIST_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

  clean = sanitizeUrlForLog(clean);

  return clean;
}

export interface SafeErrorLogSummary {
  name: string;
  code?: string;
  statusCode?: number;
  message: string;
  stackSummary?: string;
}

/**
 * Extracts only safe scalar fields and a redacted stack excerpt from an unknown error.
 * Prevents raw `console.error(..., err)` calls from inspecting nested HTTP request,
 * header, cookie, Stripe, or email payload objects.
 */
export function summarizeSafeErrorForLog(
  err: unknown,
  extraSecrets: string[] = []
): SafeErrorLogSummary {
  if (!err || typeof err !== 'object') {
    return {
      name: 'Error',
      message: redactLogString(String(err ?? 'Unknown error'), extraSecrets).slice(0, 500),
    };
  }

  const record = err as Record<string, unknown>;
  const name =
    typeof record.name === 'string' && record.name.trim()
      ? record.name.trim()
      : 'Error';
  const code =
    typeof record.code === 'string' && record.code.trim()
      ? record.code.trim()
      : undefined;
  const rawStatus = record.statusCode ?? record.status;
  const statusCode =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus)
      ? rawStatus
      : undefined;

  const rawMessage =
    typeof record.message === 'string' && record.message.trim()
      ? record.message
      : 'Unknown error';
  const message = redactLogString(rawMessage, extraSecrets).slice(0, 500);

  let stackSummary: string | undefined;
  if (typeof record.stack === 'string' && record.stack.trim()) {
    const truncatedStack = record.stack
      .split('\n')
      .slice(0, SAFE_STACK_LINE_COUNT)
      .join('\n');
    stackSummary = redactLogString(truncatedStack, extraSecrets).slice(0, 1000);
  }

  return {
    name,
    ...(code ? { code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    message,
    ...(stackSummary ? { stackSummary } : {}),
  };
}
