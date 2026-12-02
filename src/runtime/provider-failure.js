import { diagnostic } from '../config/redact.js';

const POOL_CODES = new Set(['no_available_account', 'all_accounts_unavailable', 'model_pool_unavailable']);
const QUOTA_CODES = new Set(['insufficient_quota', 'quota_exceeded', 'usage_limit_reached', 'billing_hard_limit_reached']);
const UNKNOWN_RECOVERY_PROBE_MS = 5 * 60_000;

/** Retain provider facts before the native error is flattened for display. */
export function providerFailureOf(error, selection, now = Date.now()) {
  const message = typeof error === 'string' ? error : error?.message ?? '';
  const response = error?.response;
  const body = response?.data?.error ?? error?.error;
  const encodedCode = /["']code["']\s*:\s*["']([\w-]{1,80})["']/i.exec(message)?.[1];
  const knownCode = /\b(no_available_account|all_accounts_unavailable|model_pool_unavailable|insufficient_quota|quota_exceeded|usage_limit_reached|billing_hard_limit_reached)\b/i.exec(message)?.[1];
  const code = [body?.code, error?.code, encodedCode, knownCode]
    .find((value) => typeof value === 'string' && /^[\w-]{1,80}$/.test(value));
  const status = [error?.status, error?.statusCode, response?.status, error?.code,
    /\b(?:HTTP(?: status)?|status(?: code)?)[: ]+([45]\d\d)\b/i.exec(message)?.[1],
    /^([45]\d\d)\b/.exec(message)?.[1]]
    .map(Number).find((value) => Number.isInteger(value) && value >= 400 && value <= 599);
  const confirmedCode = [body?.code, encodedCode, code, knownCode]
    .map((value) => typeof value === 'string' ? value.toLowerCase() : '')
    .find((value) => POOL_CODES.has(value) || QUOTA_CODES.has(value));
  if (status === undefined && confirmedCode === undefined && code === undefined) return null;

  const kind = POOL_CODES.has(confirmedCode) ? 'pool-unavailable'
    : QUOTA_CODES.has(confirmedCode) ? 'quota'
      : status === 429 ? 'rate-limited' : status >= 500 ? 'upstream-error' : 'provider-error';
  const blocked = kind === 'pool-unavailable' || kind === 'quota';
  const rawRetry = response?.headers?.get?.('retry-after') ?? response?.headers?.['retry-after']
    ?? error?.headers?.['retry-after'] ?? error?.retryAfter ?? body?.retry_after;
  const retry = String(rawRetry ?? '').trim();
  const retryAt = /^\d+$/.test(retry) ? now + Number(retry) * 1000
    : /(?:Z|GMT|[+-]\d{2}:?\d{2})$/i.test(retry) ? Date.parse(retry) : NaN;
  const hint = body?.recovery_hint ?? error?.recoveryHint
    ?? /(?:earliest (?:recovery|available)[^\r\n]{0,160}|最早恢复[^\r\n]{0,160})/i.exec(message)?.[0]
    ?? (retry || undefined);
  return {
    kind,
    ...(confirmedCode || code ? { providerCode: confirmedCode ?? code } : {}),
    ...(status === undefined ? {} : { httpStatus: status }),
    ...(selection?.providerRoute && selection?.model ? {
      providerRoute: selection.providerRoute,
      model: selection.model,
    } : {}),
    ...(hint ? { recoveryHint: diagnostic(hint, 220) } : {}),
    ...(blocked ? {
      retryAllowedAt: Number.isSafeInteger(retryAt) && retryAt > now ? retryAt : now + UNKNOWN_RECOVERY_PROBE_MS,
      recoveryTimeConfirmed: Number.isSafeInteger(retryAt) && retryAt > now,
    } : {}),
  };
}

export function isProviderBlocked(failure) {
  return failure?.kind === 'pool-unavailable' || failure?.kind === 'quota';
}

export function deferProviderProbe(block, failure, now) {
  if (failure?.kind !== 'upstream-error' && failure?.kind !== 'rate-limited') return null;
  const probeFailures = Math.min((block.probeFailures ?? 0) + 1, 4);
  const backoff = Math.min(30 * 60_000, UNKNOWN_RECOVERY_PROBE_MS * (2 ** (probeFailures - 1)));
  return {
    ...block,
    probeFailures,
    retryAllowedAt: now + backoff,
    recoveryTimeConfirmed: false,
    lastProbe: {
      kind: failure.kind,
      ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
      at: now,
    },
  };
}
