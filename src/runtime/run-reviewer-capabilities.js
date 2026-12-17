import { withPublicationLock } from './endpoint-discovery.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { writeFileAtomic } from '../config/store.js';
import { executionIdentity, validExecutionId } from '../jobs/execution-control.js';

export const REVIEWER_AUTH_FILE = 'reviewer-auth.json';
export const DEFAULT_READY_TTL_MS = 120_000;
export const DEFAULT_LEASE_TTL_MS = 180_000;
export const MAX_READY_TTL_MS = 600_000;
export const MAX_LEASE_TTL_MS = 900_000;
const MIN_TTL_MS = 500;
const MAX_AUTH_FILE_BYTES = 4096;
const MAX_RECORDS = 256;

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function safeSecretEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function clampTtl(value, fallback, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < MIN_TTL_MS || value > max) return null;
  return value;
}

function unavailable(message, details = {}) {
  const err = new Error(message);
  err.code = 'JOB_RUN_REVIEWER_UNAVAILABLE';
  err.details = details;
  return err;
}

/**
 * Write the per-instance local reviewer handshake secret (0o600, never exposed in
 * MCP output, logs, review prompts, or runtime-endpoint.json).
 */
export async function publishReviewerAuth({ filePath, instanceId, registrationSecret }) {
  const record = {
    schemaVersion: 1,
    instanceId,
    registrationSecret,
  };
  await withPublicationLock(filePath, () => writeFileAtomic(filePath, `${JSON.stringify(record)}\n`));
  return {
    filePath,
    instanceId,
    async dispose() {
      try {
        await withPublicationLock(filePath, async () => {
          const current = await readReviewerAuth(filePath);
          if (current?.instanceId === instanceId) await rm(filePath, { force: true });
        });
      } catch {
        // Ignore already-removed or replaced auth files.
      }
    },
  };
}

/**
 * Read the local reviewer handshake auth file (regular non-symlink bounded file only).
 */
export async function readReviewerAuth(filePath) {
  let meta;
  try {
    meta = await lstat(filePath);
  } catch {
    return null;
  }
  if (!meta.isFile() || meta.isSymbolicLink() || meta.size > MAX_AUTH_FILE_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.schemaVersion !== 1
    || typeof parsed.instanceId !== 'string' || parsed.instanceId.length < 8 || parsed.instanceId.length > 128
    || typeof parsed.registrationSecret !== 'string' || parsed.registrationSecret.length < 16 || parsed.registrationSecret.length > 256) {
    return null;
  }
  return {
    instanceId: parsed.instanceId,
    registrationSecret: parsed.registrationSecret,
  };
}

/**
 * Server-side authority for short-lived, one-shot reviewer readiness records and
 * per-run liveness leases. Model-agnostic: knows only protocol version, capabilities,
 * instance binding, owner/runId/plan scope, and liveness.
 */
export class RunReviewerCapabilities {
  constructor(options = {}) {
    this.instanceId = typeof options.instanceId === 'string' && options.instanceId.trim() !== ''
      ? options.instanceId.trim()
      : randomUUID();
    this.registrationSecret = typeof options.registrationSecret === 'string' && options.registrationSecret.length >= 16
      ? options.registrationSecret
      : randomBytes(32).toString('hex');
    this.requireSecretOnExecutionPlane = options.requireSecretOnExecutionPlane !== false;
    this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    this.defaultReadyTtlMs = options.readyTtlMs ?? DEFAULT_READY_TTL_MS;
    this.defaultLeaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.onRevoked = typeof options.onRevoked === 'function' ? options.onRevoked : null;
    this.records = new Map();
    this.activeBindings = new Map();
  }

  now() {
    return this.clock();
  }

  setInstanceId(instanceId) {
    if (typeof instanceId === 'string' && instanceId.trim() !== '') {
      this.instanceId = instanceId.trim();
    }
  }

  setOnRevoked(handler) {
    this.onRevoked = typeof handler === 'function' ? handler : null;
  }

  prune(now = this.now()) {
    for (const [id, rec] of this.records.entries()) {
      const dead = rec.revokedAt !== null
        || (rec.consumedAt === null && rec.expiresAt <= now)
        || rec.leaseExpiresAt <= now;
      if (dead && now - Math.max(rec.issuedAt, rec.leaseExpiresAt) > MAX_LEASE_TTL_MS) {
        this.records.delete(id);
      }
    }
    if (this.records.size > MAX_RECORDS) {
      const oldest = [...this.records.entries()].sort((a, b) => a[1].issuedAt - b[1].issuedAt);
      for (let i = 0; i < oldest.length - MAX_RECORDS; i += 1) {
        this.records.delete(oldest[i][0]);
      }
    }
  }

  /**
   * Register a short-lived reviewer readiness record for one `(owner, runId)`.
   * Only trusted surfaces (authenticated DSH user-plane or execution-plane with valid
   * instance-bound installation secret) may issue readiness records.
   */
  register(owner, input, { trustedSurface = 'execution-plane' } = {}) {
    const now = this.now();
    this.prune(now);
    const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const {
      runId,
      planId = null,
      planDigest = null,
      instanceId = null,
      registrationSecret = null,
      adapterId = 'host-reviewer',
      protocolVersion = 2,
      capabilities: rawCaps = {},
      ttlMs,
      leaseTtlMs,
      reattach = false,
    } = body;

    if (!validExecutionId(runId)) {
      throw unavailable('reviewer readiness requires a valid runId', { reason: 'invalid-run-id' });
    }
    if (planId !== null && !validExecutionId(planId)) {
      throw unavailable('reviewer readiness planId is invalid', { reason: 'invalid-plan-id' });
    }
    if (planDigest !== null && (typeof planDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(planDigest))) {
      throw unavailable('reviewer readiness planDigest must be a 64-char sha256 hex digest', { reason: 'invalid-plan-digest' });
    }
    if (typeof adapterId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(adapterId)) {
      throw unavailable('reviewer readiness adapterId is invalid', { reason: 'invalid-adapter-id' });
    }
    if (protocolVersion !== 1 && protocolVersion !== 2) {
      throw unavailable('unsupported reviewer protocolVersion', { reason: 'unsupported-protocol' });
    }
    if (rawCaps === null || typeof rawCaps !== 'object' || Array.isArray(rawCaps)) {
      throw unavailable('reviewer readiness capabilities must be an object', { reason: 'invalid-capabilities' });
    }
    const capabilities = {
      middlePrereview: rawCaps.middlePrereview !== false,
      finalAdvisory: rawCaps.finalAdvisory !== false,
    };
    const effectiveReadyTtl = clampTtl(ttlMs, this.defaultReadyTtlMs, MAX_READY_TTL_MS);
    const effectiveLeaseTtl = clampTtl(leaseTtlMs, this.defaultLeaseTtlMs, MAX_LEASE_TTL_MS);
    if (effectiveReadyTtl === null || effectiveLeaseTtl === null) {
      throw unavailable('reviewer readiness TTL is out of bounds', { reason: 'invalid-ttl' });
    }

    if (trustedSurface !== 'user-plane') {
      if (typeof instanceId !== 'string' || instanceId !== this.instanceId) {
        throw unavailable('reviewer readiness does not match this running DSH instance', {
          reason: 'instance-mismatch',
        });
      }
      if (this.requireSecretOnExecutionPlane && !safeSecretEqual(registrationSecret, this.registrationSecret)) {
        throw unavailable('reviewer readiness requires server-verified local installation authority', {
          reason: 'unauthorized-reviewer',
        });
      }
    } else if (instanceId !== null && instanceId !== this.instanceId) {
      throw unavailable('reviewer readiness does not match this running DSH instance', {
        reason: 'instance-mismatch',
      });
    }

    const readyId = `rr-${randomUUID()}`;
    const leaseToken = randomBytes(32).toString('hex');
    const leaseTokenHash = sha256Hex(leaseToken);
    const expiresAt = now + effectiveReadyTtl;
    const leaseExpiresAt = now + effectiveLeaseTtl;

    const record = {
      readyId,
      leaseTokenHash,
      owner,
      runId,
      planId,
      planDigest,
      instanceId: this.instanceId,
      adapterId,
      protocolVersion,
      capabilities,
      issuedAt: now,
      expiresAt,
      consumedAt: reattach === true ? now : null,
      revokedAt: null,
      revokeReason: null,
      lastHeartbeatAt: now,
      leaseExpiresAt,
    };
    this.records.set(readyId, record);

    if (reattach === true) {
      const runKey = executionIdentity(owner, runId);
      this.activeBindings.set(runKey, {
        reviewerReadyId: readyId,
        leaseTokenHash,
        adapterId,
        protocolVersion,
        capabilities,
        boundAt: now,
        leaseExpiresAt,
        revokedAt: null,
        revokeReason: null,
      });
    }

    return {
      reviewerReadyId: readyId,
      leaseToken,
      instanceId: this.instanceId,
      runId,
      protocolVersion,
      capabilities,
      expiresAt,
      leaseExpiresAt,
    };
  }

  /**
   * Consume one short-lived readiness record to admit a NEW managed run.
   * Rejects missing, expired, revoked, already-consumed, wrong-scope, wrong-owner,
   * or wrong-instance records before any run is persisted or Worker started.
   */
  admitRun(owner, {
    runId,
    planId = null,
    planDigest = null,
    reviewerReadyId = null,
    requireMiddle = false,
    requireFinal = false,
  }) {
    const now = this.now();
    this.prune(now);

    let record = null;
    if (typeof reviewerReadyId === 'string' && reviewerReadyId !== '') {
      record = this.records.get(reviewerReadyId) ?? null;
      if (!record) {
        return { ok: false, reason: 'missing', message: 'reviewerReadyId is unknown or expired; establish a fresh host reviewer handshake or use packet-by-packet dispatch' };
      }
    } else {
      // Lookup latest unconsumed active record matching (owner, runId) (supports legacy flash+prereview or implicit pre-registered runId)
      for (const candidate of this.records.values()) {
        if (candidate.owner === owner && candidate.runId === runId
          && candidate.consumedAt === null && candidate.revokedAt === null
          && candidate.expiresAt > now && candidate.leaseExpiresAt > now) {
          if (!record || candidate.issuedAt > record.issuedAt) record = candidate;
        }
      }
      if (!record) {
        return {
          ok: false,
          reason: 'missing',
          message: 'an active host reviewer readiness handshake is required before starting intermediate prereview; upgrade/register the host reviewer workflow or switch to packet-by-packet dispatch',
        };
      }
    }

    if (record.owner !== owner) {
      return { ok: false, reason: 'owner-mismatch', message: 'reviewer readiness belongs to another owner' };
    }
    if (record.runId !== runId) {
      return { ok: false, reason: 'run-mismatch', message: 'reviewer readiness is bound to a different runId' };
    }
    if (record.instanceId !== this.instanceId) {
      return { ok: false, reason: 'instance-mismatch', message: 'reviewer readiness is bound to a different DSH instance' };
    }
    if (record.revokedAt !== null) {
      return { ok: false, reason: 'revoked', message: 'reviewer readiness has been revoked' };
    }
    if (record.consumedAt !== null) {
      return { ok: false, reason: 'already-consumed', message: 'reviewer readiness was already consumed by another run admission' };
    }
    if (record.expiresAt <= now) {
      return { ok: false, reason: 'expired', message: 'reviewer readiness expired before run admission' };
    }
    if (record.leaseExpiresAt <= now) {
      return { ok: false, reason: 'lease-expired', message: 'reviewer liveness lease expired before run admission' };
    }
    if (record.planId !== null && planId !== null && record.planId !== planId) {
      return { ok: false, reason: 'plan-mismatch', message: 'reviewer readiness is bound to a different planId' };
    }
    if (record.planDigest !== null && planDigest !== null && record.planDigest !== planDigest) {
      return { ok: false, reason: 'plan-digest-mismatch', message: 'reviewer readiness is bound to a different normalized plan' };
    }
    if (requireMiddle && !record.capabilities.middlePrereview) {
      return { ok: false, reason: 'capability-missing', message: 'registered reviewer does not support intermediate prereview' };
    }
    if (requireFinal && !record.capabilities.finalAdvisory) {
      return { ok: false, reason: 'capability-missing', message: 'registered reviewer does not support final advisory review' };
    }

    record.consumedAt = now;
    const binding = {
      reviewerReadyId: record.readyId,
      leaseTokenHash: record.leaseTokenHash,
      adapterId: record.adapterId,
      protocolVersion: record.protocolVersion,
      capabilities: { ...record.capabilities },
      boundAt: now,
      leaseExpiresAt: record.leaseExpiresAt,
      revokedAt: null,
      revokeReason: null,
    };
    this.activeBindings.set(executionIdentity(owner, runId), binding);
    return { ok: true, binding };
  }

  /**
   * Renew the liveness lease for one bound run using its scoped `leaseToken`.
   */
  heartbeat(owner, input) {
    const now = this.now();
    const { runId, reviewerReadyId, leaseToken, leaseTtlMs } = input ?? {};
    if (!validExecutionId(runId) || typeof reviewerReadyId !== 'string' || typeof leaseToken !== 'string') {
      throw unavailable('reviewer heartbeat requires runId, reviewerReadyId, and leaseToken', { reason: 'invalid-heartbeat' });
    }
    const record = this.records.get(reviewerReadyId);
    if (!record || record.owner !== owner || record.runId !== runId || record.instanceId !== this.instanceId) {
      throw unavailable('reviewer readiness record not found for this run', { reason: 'missing' });
    }
    if (!safeSecretEqual(sha256Hex(leaseToken), record.leaseTokenHash)) {
      throw unavailable('invalid reviewer lease token', { reason: 'unauthorized-lease' });
    }
    if (record.revokedAt !== null) {
      throw unavailable('reviewer lease has been revoked', { reason: 'revoked' });
    }
    if (record.leaseExpiresAt <= now) {
      throw unavailable('reviewer lease already expired', { reason: 'lease-expired' });
    }
    const ttl = clampTtl(leaseTtlMs, this.defaultLeaseTtlMs, MAX_LEASE_TTL_MS);
    if (ttl === null) {
      throw unavailable('reviewer heartbeat TTL is out of bounds', { reason: 'invalid-ttl' });
    }
    record.lastHeartbeatAt = now;
    record.leaseExpiresAt = now + ttl;
    const runKey = executionIdentity(owner, runId);
    const binding = this.activeBindings.get(runKey);
    if (binding && binding.reviewerReadyId === reviewerReadyId) {
      binding.leaseExpiresAt = record.leaseExpiresAt;
    }
    return {
      runId,
      reviewerReadyId,
      leaseExpiresAt: record.leaseExpiresAt,
    };
  }

  /**
   * Explicitly revoke a reviewer readiness/lease (e.g., when a background workflow exits or fails).
   */
  revoke(owner, input) {
    const now = this.now();
    const { runId, reviewerReadyId, leaseToken, reason } = input ?? {};
    if (!validExecutionId(runId) || typeof reviewerReadyId !== 'string' || typeof leaseToken !== 'string') {
      throw unavailable('reviewer revoke requires runId, reviewerReadyId, and leaseToken', { reason: 'invalid-revoke' });
    }
    const record = this.records.get(reviewerReadyId);
    if (!record || record.owner !== owner || record.runId !== runId || record.instanceId !== this.instanceId) {
      throw unavailable('reviewer readiness record not found for this run', { reason: 'missing' });
    }
    if (!safeSecretEqual(sha256Hex(leaseToken), record.leaseTokenHash)) {
      throw unavailable('invalid reviewer lease token', { reason: 'unauthorized-lease' });
    }
    const cleanReason = typeof reason === 'string' && /^[A-Za-z0-9._-]{1,64}$/u.test(reason.trim())
      ? reason.trim()
      : 'reviewer-revoked';
    record.revokedAt = now;
    record.revokeReason = cleanReason;
    const runKey = executionIdentity(owner, runId);
    const binding = this.activeBindings.get(runKey);
    if (binding && binding.reviewerReadyId === reviewerReadyId) {
      binding.revokedAt = now;
      binding.revokeReason = cleanReason;
    }
    if (this.onRevoked) {
      Promise.resolve(this.onRevoked(owner, runId, cleanReason)).catch(() => {});
    }
    return {
      runId,
      reviewerReadyId,
      revoked: true,
      reason: cleanReason,
    };
  }

  /**
   * Check whether an active, non-expired, non-revoked reviewer lease currently covers `(owner, runId)`.
   */
  livenessForRun(owner, runId, now = this.now()) {
    const binding = this.activeBindings.get(executionIdentity(owner, runId));
    if (!binding) {
      return {
        active: false,
        reason: 'reviewer-unavailable',
        leaseExpiresAt: null,
        adapterId: null,
        capabilities: null,
      };
    }
    if (binding.revokedAt !== null) {
      return {
        active: false,
        reason: binding.revokeReason ?? 'reviewer-revoked',
        leaseExpiresAt: binding.leaseExpiresAt,
        adapterId: binding.adapterId,
        capabilities: binding.capabilities,
      };
    }
    if (binding.leaseExpiresAt <= now) {
      return {
        active: false,
        reason: 'reviewer-lease-expired',
        leaseExpiresAt: binding.leaseExpiresAt,
        adapterId: binding.adapterId,
        capabilities: binding.capabilities,
      };
    }
    return {
      active: true,
      reason: null,
      leaseExpiresAt: binding.leaseExpiresAt,
      adapterId: binding.adapterId,
      capabilities: binding.capabilities,
    };
  }
}
