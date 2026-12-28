// Per-task DSH native approval and sandbox policy for delegated worker sessions.
//
// TaskBridge 2.0 delegates routine per-tool risk decisions to DSH's native
// `permissionPresets` (`auto`) + `approval` (`never`) pipeline instead of
// running a host-mediated approval bridge:
//
//  1. `auto` review policy (shared mode default):
//     - Subscribe `permission-presets/catalog-changed`, then verify `auto` is live
//       in `permissionPresets.catalog()`.
//     - Select `auto` via `permissionPresets.set(session, 'auto')`, then pin
//       `approval/policy` to `'never'` so reviewer denials stay final without
//       interactive prompts or Desktop popups.
//     - Read back ALL FOUR facts: `permissionPresets.current(session) === 'auto'`,
//       `sandboxPolicy.resolve({ session }).mode === 'danger-full-access'`,
//       matching `workspaceRoot`, and `approval` policy === `'never'`.
//     - Under `auto` review policy, bare `danger-full-access + never` WITHOUT
//       verified `auto` is REFUSED.
//
//  2. `full` review policy (isolated mode default, or explicitly trusted shared repo):
//     - Select `danger-full-access` via `permissionPresets.set(session, 'danger-full-access')`,
//       pin `approval/policy` to `'never'`, and read back full-access + workspaceRoot +
//       `never` (isolated runs rely on slot isolation, boundary observer, and
//       review-before-promote; trusted shared repos require explicit per-repo opt-in).
//
//  3. `restricted` (`workspace-write` legacy project in shared mode):
//     - Install `sandbox/mode: 'workspace-write'` and `approval/policy: 'never'`,
//       then read back both facts. Escalations reject deterministically.
//
//  4. Runtime constant-time guard (`armDelegatedPolicyGuard`):
//     - Subscribes to `permission-presets/catalog-changed` and prepends a
//       `tools/pre-execute` guard scoped strictly to tracked delegated agents
//       (and their child subagents).
//     - Blocks unreviewed outer PTC `run_code` calls, freezes and cancels on
//       hot-unload or policy drift before any unprotected tool can execute,
//       counts `AUTO_REVIEW_DENIED`, tolerates transient `AUTO_REVIEW_FAILED`
//       decisions up to consecutive/total step limits while keeping every
//       unreviewed call denied (aborting immediately on aborted failures or once
//       the threshold is reached), and fails closed if any downstream gate emits `ask`.

import { sameSessionPath } from './session-placement.js';
import { FULL_WORKER_SANDBOX_MODE, WORKER_SANDBOX_MODES, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';

export const AUTO_PRESET = 'auto';
export const FULL_ACCESS_PRESET = 'danger-full-access';
export const DELEGATE_SANDBOX_MODE = WORKSPACE_WRITE_SANDBOX_MODE;
export const DELEGATE_APPROVAL_POLICY = 'never';
export const AUTO_REVIEW_FAILURE_CONSECUTIVE_LIMIT = 3;
export const AUTO_REVIEW_FAILURE_TOTAL_LIMIT = 6;

export const REVIEW_POLICIES = Object.freeze({
  restricted: 'restricted',
  auto: 'auto',
  full: 'full',
});

export const SANDBOX_CODES = Object.freeze({
  unavailable: 'RUN_SANDBOX_POLICY_UNAVAILABLE',
  autoReviewUnavailable: 'RUN_AUTO_REVIEW_UNAVAILABLE',
  fullAccessUnverifiable: 'RUN_FULL_ACCESS_UNVERIFIABLE',
  autoReviewDrift: 'AUTO_REVIEW_DRIFT',
  autoReviewFailed: 'AUTO_REVIEW_FAILED',
  ptcUnsupported: 'RUN_PTC_UNSUPPORTED',
});

const REASONS = Object.freeze({
  noSession: 'session.append unavailable',
  noPolicyService: 'sandbox policy service unavailable',
  noApprovalService: 'approval service unavailable',
  noPermissionPresets: 'permission presets service unavailable',
  autoPresetUnavailable: 'DSH Auto Review preset is not available in permission presets catalog',
  fullPresetUnavailable: 'DSH full-access preset ("danger-full-access") is not available in permission presets catalog',
  writeRejected: 'policy event rejected',
  sandboxUnreadable: 'sandbox policy could not be read back',
  approvalUnreadable: 'approval policy could not be read back',
  presetUnreadable: 'permission preset could not be read back',
  sandboxMismatch: 'sandbox policy read back disagrees',
  approvalMismatch: 'approval policy read back disagrees',
  presetMismatch: 'permission preset did not resolve as expected',
});

export class SandboxPolicyError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SandboxPolicyError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Live accessor for DSH policy & runtime services.
 * Read per run so services composed after plugin activation are observed.
 */
export function policyServicesOf(ctx) {
  return {
    sandboxPolicy: readOptionalService(ctx, 'sandboxPolicy'),
    approval: readOptionalService(ctx, 'approval'),
    permissionPresets: readOptionalService(ctx, 'permissionPresets'),
    agentTeams: readOptionalService(ctx, 'agentTeams'),
    userQuestions: readOptionalService(ctx, 'userQuestions'),
    tools: readOptionalService(ctx, 'tools'),
    ctx: ctx ?? null,
  };
}

function readOptionalService(ctx, name) {
  if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return null;
  try {
    return ctx.get(name, false) ?? null;
  } catch {
    return null;
  }
}

function sessionOf(agentOrSession) {
  const candidate = agentOrSession?.session ?? agentOrSession ?? null;
  if (candidate === null || typeof candidate !== 'object') return null;
  return typeof candidate.append === 'function' ? candidate : null;
}

function catalogHasPreset(permissionPresets, presetId) {
  if (!permissionPresets || typeof permissionPresets.catalog !== 'function') return false;
  try {
    const cat = permissionPresets.catalog();
    return Array.isArray(cat?.options) && cat.options.some((opt) => opt?.value === presetId);
  } catch {
    return false;
  }
}

function catalogHasAuto(permissionPresets) {
  return catalogHasPreset(permissionPresets, AUTO_PRESET);
}

/**
 * Read the effective reviewPolicy from a frozen worker config, falling back
 * deterministically from `sandboxMode` only for legacy records lacking `reviewPolicy`.
 * @param {object | null | undefined} worker - worker config or prompt input.
 * @returns {'restricted' | 'auto' | 'full'}
 */
export function effectiveReviewPolicyOf(worker) {
  if (worker?.reviewPolicy === REVIEW_POLICIES.restricted
    || worker?.reviewPolicy === REVIEW_POLICIES.auto
    || worker?.reviewPolicy === REVIEW_POLICIES.full) {
    return worker.reviewPolicy;
  }
  return worker?.sandboxMode === FULL_WORKER_SANDBOX_MODE
    ? REVIEW_POLICIES.auto
    : REVIEW_POLICIES.restricted;
}

/**
 * Safety gate for full-access policy: open by default so isolated workspace tasks run
 * with DSH native `danger-full-access` + `never` and shared mode can unlock per-project
 * trusted full-access via local `runtime-policy.json`. Can be explicitly closed via
 * `DSH_TASKBRIDGE_ALLOW_TRUSTED_FULL_ACCESS=0` (or `deps.trustedFullAccessEnabled = false`).
 */
export function isTrustedFullAccessGateOpen(deps = null) {
  if (typeof deps?.trustedFullAccessEnabled === 'boolean') {
    return deps.trustedFullAccessEnabled;
  }
  return process.env.DSH_TASKBRIDGE_ALLOW_TRUSTED_FULL_ACCESS !== '0';
}

/**
 * Single authoritative task review-policy resolver (§5.1).
 * - `workspace-write`: refused in isolated mode; `restricted` in shared mode.
 * - `isolated` + `danger-full-access`: defaults directly to `full` when gate is open
 *   (no per-project `runtime-policy.json` grant required); falls back to `auto` if gate closed.
 * - `shared` + `danger-full-access`: defaults to `auto` (DSH native Auto Review);
 *   unlocks `full` only when gate is open AND this project holds an active local trusted grant
 *   (bound to `authRevision`; continuations never escalate and fail closed on revoke/corruption).
 * Never writable by MCP/model callers.
 * @param {object} input
 * @returns {{ ok: true, reviewPolicy: 'restricted'|'auto'|'full', authRevision: number|null } | { ok: false, code: string, message: string, details: object }}
 */
export function resolveTaskReviewPolicy(input = {}) {
  const isolation = input.isolation === 'isolated' ? 'isolated' : 'shared';
  const sandboxMode = input.sandboxMode ?? WORKSPACE_WRITE_SANDBOX_MODE;
  const projectGrant = input.projectGrant ?? null;
  const continuationReviewPolicy = input.continuationReviewPolicy ?? null;
  const continuationAuthRevision = input.continuationAuthRevision ?? null;
  const gateOpen = input.trustedFullAccessAllowed === true;

  if (isolation === 'isolated' && sandboxMode !== FULL_WORKER_SANDBOX_MODE) {
    return {
      ok: false,
      code: 'JOB_ISOLATION_REQUIRES_FULL_ACCESS',
      message: 'isolated workspace mode requires danger-full-access; update sandbox settings or use shared mode for this repository',
      details: { isolation, sandboxMode },
    };
  }

  if (sandboxMode === WORKSPACE_WRITE_SANDBOX_MODE) {
    return { ok: true, reviewPolicy: REVIEW_POLICIES.restricted, authRevision: null };
  }

  const isContinuation = Boolean(input.isContinuation)
    || continuationReviewPolicy !== null
    || continuationAuthRevision !== null;

  if (isContinuation && input.continuationPolicyConflict === true) {
    return {
      ok: false,
      code: 'JOB_CONTINUATION_POLICY_CONFLICT',
      message: 'parent task policy evidence conflicts across stored records; start a new task under the current policy',
      details: {
        recoveryAction: 'start-new-task-under-current-policy',
      },
    };
  }

  if (continuationReviewPolicy === REVIEW_POLICIES.restricted) {
    return { ok: true, reviewPolicy: REVIEW_POLICIES.restricted, authRevision: null };
  }
  if (continuationReviewPolicy === REVIEW_POLICIES.auto) {
    return { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null };
  }

  // Isolated mode under danger-full-access: defaults directly to `full` when gate is open,
  // independent of per-project shared-mode runtime-policy grants.
  if (isolation === 'isolated') {
    if (continuationReviewPolicy === REVIEW_POLICIES.full) {
      if (!gateOpen) {
        return {
          ok: false,
          code: 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
          message: 'full-access gate is closed for this task; start a new task under the current policy',
          details: { grantStatus: 'gate-closed', gateOpen, recoveryAction: 'start-new-task-under-current-policy' },
        };
      }
      return { ok: true, reviewPolicy: REVIEW_POLICIES.full, authRevision: null };
    }
    if (isContinuation) {
      // Legacy continuation lacking `reviewPolicy`: never escalate.
      return { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null };
    }
    return { ok: true, reviewPolicy: gateOpen ? REVIEW_POLICIES.full : REVIEW_POLICIES.auto, authRevision: null };
  }

  // Shared mode under danger-full-access: defaults to DSH Auto Review (`auto`);
  // unlocks `full` only with an active, uncorrupted per-project local grant bound to `authRevision`.
  if (continuationReviewPolicy === REVIEW_POLICIES.full) {
    if (projectGrant?.status === 'corrupted') {
      return {
        ok: false,
        code: 'JOB_RUNTIME_POLICY_CORRUPTED',
        message: 'local trusted-project authorization storage is corrupted; repair or re-confirm project settings before continuing full-access tasks',
        details: { grantStatus: 'corrupted', recoveryAction: 'repair-runtime-policy' },
      };
    }
    if (!gateOpen || projectGrant?.trusted !== true
      || continuationAuthRevision === null
      || projectGrant.authRevision !== continuationAuthRevision) {
      return {
        ok: false,
        code: 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
        message: 'the trusted full-access authorization for this task is no longer valid; start a new task under the current policy',
        details: {
          grantStatus: projectGrant?.status ?? 'none',
          gateOpen,
          recoveryAction: 'start-new-task-under-current-policy',
        },
      };
    }
    return { ok: true, reviewPolicy: REVIEW_POLICIES.full, authRevision: projectGrant.authRevision ?? null };
  }

  if (isContinuation) {
    // Legacy shared continuation lacking `reviewPolicy`: never escalate from current project trust.
    return { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null };
  }

  if (projectGrant?.status === 'corrupted') {
    return {
      ok: false,
      code: 'JOB_RUNTIME_POLICY_CORRUPTED',
      message: 'local trusted-project authorization storage is corrupted; repair or re-confirm project settings before running full-access tasks',
      details: { grantStatus: 'corrupted', recoveryAction: 'repair-runtime-policy' },
    };
  }

  if (gateOpen && projectGrant?.trusted === true) {
    return { ok: true, reviewPolicy: REVIEW_POLICIES.full, authRevision: projectGrant.authRevision ?? null };
  }

  return { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null };
}

/**
 * Read-only capability inspection for preflight/status.
 * Never mutates settings, never creates a session, never invokes any model.
 * Before a session is initialized, Auto can only be reported as "configurable",
 * never "active".
 */
export function inspectNativeApprovalCapabilities(ctx, options = {}) {
  const services = policyServicesOf(ctx);
  const sandboxPolicyAvailable = typeof services.sandboxPolicy?.resolve === 'function';
  const approvalAvailable = services.approval !== null
    && (typeof services.approval.effectivePolicy === 'function' || typeof services.approval.overrideOf === 'function');
  const permissionPresetsAvailable = services.permissionPresets !== null
    && typeof services.permissionPresets.catalog === 'function'
    && typeof services.permissionPresets.set === 'function'
    && typeof services.permissionPresets.current === 'function';
  const autoPresetAvailable = permissionPresetsAvailable && catalogHasAuto(services.permissionPresets);
  const fullPresetAvailable = permissionPresetsAvailable && catalogHasPreset(services.permissionPresets, FULL_ACCESS_PRESET);
  const trustedFullAccessGateOpen = isTrustedFullAccessGateOpen(options);
  const userQuestionsAvailable = typeof services.userQuestions?.ask === 'function';
  const agentTeamsAvailable = services.agentTeams !== null
    && typeof services.agentTeams.setEnabled === 'function';
  return {
    sandboxPolicyAvailable,
    approvalAvailable,
    permissionPresetsAvailable,
    autoPresetAvailable,
    fullPresetAvailable,
    trustedFullAccessGateOpen,
    trustedFullAccessAvailable: sandboxPolicyAvailable && approvalAvailable && fullPresetAvailable && trustedFullAccessGateOpen,
    userQuestionsAvailable,
    agentTeamsAvailable,
    autoStatus: (sandboxPolicyAvailable && approvalAvailable && autoPresetAvailable)
      ? 'configurable'
      : 'unavailable',
  };
}

/**
 * Install and verify the native DSH policy for one delegated worker session.
 *
 * - `danger-full-access`: selects `auto` via `permissionPresets.set(session, 'auto')`,
 *   pins `approval/policy` to `'never'`, and verifies all four read-back facts.
 * - `workspace-write`: installs `workspace-write` + `'never'` and verifies both.
 */
export function configureDelegatedSession(agentOrSession, services = {}, options = {}) {
  const session = sessionOf(agentOrSession);
  if (session === null) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the delegated DSH session cannot accept sandbox policy events, so the worker was not started',
      { reason: REASONS.noSession },
    );
  }
  const sandboxPolicy = services?.sandboxPolicy ?? null;
  const approval = services?.approval ?? null;
  const permissionPresets = services?.permissionPresets ?? null;
  const mode = options.sandboxMode ?? DELEGATE_SANDBOX_MODE;
  if (!WORKER_SANDBOX_MODES.includes(mode)) {
    throw new SandboxPolicyError(SANDBOX_CODES.unavailable, 'unsupported delegated sandbox mode');
  }

  assertCapability(sandboxPolicy, 'resolve', REASONS.noPolicyService,
    'the DSH sandbox policy service is unavailable, so the worker could not be confined');
  if (approval === null || typeof approval !== 'object'
    || (typeof approval.effectivePolicy !== 'function' && typeof approval.overrideOf !== 'function')) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH approval service is unavailable, so the worker\'s approval stance could not be established',
      { reason: REASONS.noApprovalService },
    );
  }

  const stance = DELEGATE_APPROVAL_POLICY;
  const requestedReviewPolicy = options.reviewPolicy
    ?? (mode === FULL_WORKER_SANDBOX_MODE ? REVIEW_POLICIES.auto : REVIEW_POLICIES.restricted);
  let preset = null;

  if (mode === FULL_WORKER_SANDBOX_MODE) {
    if (permissionPresets === null || typeof permissionPresets !== 'object'
      || typeof permissionPresets.catalog !== 'function'
      || typeof permissionPresets.set !== 'function'
      || typeof permissionPresets.current !== 'function') {
      throw new SandboxPolicyError(
        requestedReviewPolicy === REVIEW_POLICIES.full ? SANDBOX_CODES.fullAccessUnverifiable : SANDBOX_CODES.autoReviewUnavailable,
        'DSH permissionPresets service is unavailable; permission preset cannot be verified, so the worker was not started',
        { reason: REASONS.noPermissionPresets },
      );
    }

    const targetPreset = requestedReviewPolicy === REVIEW_POLICIES.full ? FULL_ACCESS_PRESET : AUTO_PRESET;
    if (!catalogHasPreset(permissionPresets, targetPreset)) {
      throw new SandboxPolicyError(
        requestedReviewPolicy === REVIEW_POLICIES.full ? SANDBOX_CODES.fullAccessUnverifiable : SANDBOX_CODES.autoReviewUnavailable,
        requestedReviewPolicy === REVIEW_POLICIES.full
          ? 'DSH full-access preset ("danger-full-access") is not available in the permission presets catalog; refusing unverified full access'
          : 'DSH Auto Review ("auto") is not available in the permission presets catalog; check the Auto Review component or DSH version',
        { reason: requestedReviewPolicy === REVIEW_POLICIES.full ? REASONS.fullPresetUnavailable : REASONS.autoPresetUnavailable },
      );
    }

    try {
      permissionPresets.set(session, targetPreset);
      writeApprovalPolicy(session, approval, stance);
    } catch (error) {
      if (error instanceof SandboxPolicyError) throw error;
      throw new SandboxPolicyError(
        requestedReviewPolicy === REVIEW_POLICIES.full ? SANDBOX_CODES.fullAccessUnverifiable : SANDBOX_CODES.autoReviewUnavailable,
        `the delegated DSH session rejected "${targetPreset}" / never approval configuration, so the worker was not started`,
        { reason: REASONS.writeRejected, cause: typeof error?.code === 'string' ? error.code : null },
      );
    }

    preset = readCurrentPreset(permissionPresets, session);
    if (preset !== targetPreset) {
      throw new SandboxPolicyError(
        requestedReviewPolicy === REVIEW_POLICIES.full ? SANDBOX_CODES.fullAccessUnverifiable : SANDBOX_CODES.autoReviewUnavailable,
        `the delegated session did not resolve to preset "${targetPreset}" (observed "${String(preset)}"); unverified full access is refused`,
        { reason: REASONS.presetMismatch, expected: targetPreset, observed: preset },
      );
    }
  } else {
    try {
      session.append('sandbox/mode', { mode });
      writeApprovalPolicy(session, approval, stance);
    } catch (error) {
      if (error instanceof SandboxPolicyError) throw error;
      throw new SandboxPolicyError(
        SANDBOX_CODES.unavailable,
        'the delegated DSH session rejected its sandbox policy, so the worker was not started',
        { reason: REASONS.writeRejected, cause: typeof error?.code === 'string' ? error.code : null },
      );
    }
  }

  const resolved = readSandboxPolicy(sandboxPolicy, session);
  const observed = readApprovalPolicy(approval, session);

  if (resolved.mode !== mode) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH sandbox policy does not resolve as installed, so the worker was not started',
      { reason: REASONS.sandboxMismatch, expected: mode, observed: resolved.mode },
    );
  }
  const headerCwd = typeof session.header?.cwd === 'string' ? session.header.cwd : null;
  if (typeof resolved.workspaceRoot !== 'string' || resolved.workspaceRoot === '') {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH sandbox policy reports no workspace root for this session, so the worker was not started',
      { reason: REASONS.sandboxMismatch },
    );
  }
  if (headerCwd !== null && !sameSessionPath(resolved.workspaceRoot, headerCwd)) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH sandbox policy resolves another workspace than this session\'s own, so the worker was not started',
      { reason: REASONS.sandboxMismatch, sessionPath: headerCwd, workspaceRoot: resolved.workspaceRoot },
    );
  }
  if (observed !== stance) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH approval policy does not resolve as installed, so the worker was not started',
      { reason: REASONS.approvalMismatch, expected: stance, observed },
    );
  }
  if (typeof approval.overrideOf === 'function') {
    const override = safeReadOverride(approval, session);
    if (override !== stance) {
      throw new SandboxPolicyError(
        SANDBOX_CODES.unavailable,
        'the DSH session approval override does not resolve as "never", so the worker was not started',
        { reason: REASONS.approvalMismatch, expected: stance, observed: override },
      );
    }
  }

  return {
    mode: resolved.mode,
    preset,
    reviewPolicy: requestedReviewPolicy,
    approvalPolicy: observed,
    workspaceRoot: resolved.workspaceRoot,
    autoReview: preset === AUTO_PRESET,
    bridged: false,
    ...(options.placementMode === 'shared' && mode === FULL_WORKER_SANDBOX_MODE
      ? { sharedDirectEditWarning: true }
      : {}),
  };
}

function isAbortedReviewFailure(reason, category) {
  if (typeof category === 'string' && /abort/iu.test(category)) return true;
  return typeof reason === 'string' && /\bended with aborted\b/iu.test(reason);
}

/**
 * Arm the constant-time runtime policy guard for one delegated worker session
 * (and any child agents spawned under it).
 *
 * Must be armed BEFORE the first prompt is sent and disposed on every exit
 * (normal completion, cancel, partial startup failure, plugin unload).
 */
export function armDelegatedPolicyGuard(params) {
  const {
    agent,
    session = agent?.session ?? null,
    services = {},
    configured = {},
    ctx = services?.ctx ?? agent?.ctx ?? null,
    agents = services?.agents ?? null,
    isAuthStillValid = null,
    onDrift = null,
    onReviewFailure = null,
    maxConsecutiveReviewFailures = AUTO_REVIEW_FAILURE_CONSECUTIVE_LIMIT,
    maxTotalReviewFailures = AUTO_REVIEW_FAILURE_TOTAL_LIMIT,
  } = params ?? {};
  const consecutiveFailureLimit = Number.isInteger(maxConsecutiveReviewFailures) && maxConsecutiveReviewFailures > 0
    ? maxConsecutiveReviewFailures
    : AUTO_REVIEW_FAILURE_CONSECUTIVE_LIMIT;
  const totalFailureLimit = Number.isInteger(maxTotalReviewFailures) && maxTotalReviewFailures > 0
    ? maxTotalReviewFailures
    : AUTO_REVIEW_FAILURE_TOTAL_LIMIT;

  const permissionPresets = services?.permissionPresets ?? null;
  const sandboxPolicy = services?.sandboxPolicy ?? null;
  const approval = services?.approval ?? null;
  const reviewPolicy = configured?.reviewPolicy
    ?? (configured?.autoReview === true ? REVIEW_POLICIES.auto : REVIEW_POLICIES.restricted);
  const expectAuto = reviewPolicy === REVIEW_POLICIES.auto;
  const expectFull = reviewPolicy === REVIEW_POLICIES.full;
  const expectedMode = configured?.mode ?? WORKSPACE_WRITE_SANDBOX_MODE;

  const trackedAgents = new Set();
  if (agent) trackedAgents.add(agent);
  const trackedSessionIds = new Set();
  if (typeof session?.id === 'string') trackedSessionIds.add(session.id);

  let frozen = false;
  let draining = false;
  let disposed = false;
  let autoCatalogLive = !expectAuto || catalogHasAuto(permissionPresets);
  let reusable = true;
  const reviewSteps = new Map();
  const failureStreaks = new Map();
  let totalFailedSteps = 0;
  const stats = {
    mode: expectedMode,
    reviewPolicy,
    preset: expectAuto ? AUTO_PRESET : (expectFull ? FULL_ACCESS_PRESET : null),
    approvalPolicy: DELEGATE_APPROVAL_POLICY,
    autoReview: expectAuto,
    autoReviewDenied: 0,
    autoReviewFailed: 0,
    ptcBlockedCount: 0,
    lateToolBlockedCount: 0,
    drifted: false,
    driftReason: null,
    reusable: true,
  };
  let observedReviewDurationMs = 0;
  let hasObservedReviewDuration = false;
  const recordObservedReviewDuration = (ms) => {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
      observedReviewDurationMs += Math.round(ms);
      hasObservedReviewDuration = true;
    }
  };

  const triggerDrift = (reason) => {
    if (frozen) return;
    frozen = true;
    stats.drifted = true;
    stats.driftReason = reason;
    reusable = false;
    stats.reusable = false;
    try {
      onDrift?.({ code: SANDBOX_CODES.autoReviewDrift, reason });
    } catch {
      // Containment: drift callback errors cannot unblock tool execution.
    }
  };

  const verifySessionConstantTime = (targetSession) => {
    if (frozen || disposed) return { ok: false, reason: stats.driftReason ?? 'session-frozen' };
    if (!targetSession) return { ok: false, reason: 'missing-session' };
    if (expectAuto) {
      if (!autoCatalogLive || !catalogHasAuto(permissionPresets)) {
        return { ok: false, reason: 'auto-preset-unloaded' };
      }
      let currentPreset = null;
      try {
        currentPreset = permissionPresets.current(targetSession);
      } catch {
        return { ok: false, reason: 'preset-unreadable' };
      }
      if (currentPreset !== AUTO_PRESET) {
        return { ok: false, reason: `preset-drifted:${String(currentPreset)}` };
      }
    } else if (expectFull) {
      if (typeof isAuthStillValid === 'function' && isAuthStillValid() !== true) {
        return { ok: false, reason: 'trusted-full-access-revoked' };
      }
      let currentPreset = null;
      try {
        currentPreset = permissionPresets?.current?.(targetSession) ?? null;
      } catch {
        return { ok: false, reason: 'preset-unreadable' };
      }
      if (currentPreset !== FULL_ACCESS_PRESET) {
        return { ok: false, reason: `full-preset-drifted:${String(currentPreset)}` };
      }
    }
    try {
      const resolved = sandboxPolicy?.resolve?.({ session: targetSession });
      if (!resolved || resolved.mode !== expectedMode) {
        return { ok: false, reason: `sandbox-drifted:${String(resolved?.mode)}` };
      }
    } catch {
      return { ok: false, reason: 'sandbox-unreadable' };
    }
    try {
      const pol = readApprovalPolicy(approval, targetSession);
      if (pol !== DELEGATE_APPROVAL_POLICY) {
        return { ok: false, reason: `approval-drifted:${String(pol)}` };
      }
      if (typeof approval?.overrideOf === 'function' && approval.overrideOf(targetSession) !== DELEGATE_APPROVAL_POLICY) {
        return { ok: false, reason: 'approval-override-drifted' };
      }
    } catch {
      return { ok: false, reason: 'approval-unreadable' };
    }
    return { ok: true };
  };

  const disposers = [];
  const register = (targetCtx, event, listener, opts) => {
    if (!targetCtx || typeof targetCtx.on !== 'function') return false;
    try {
      const dispose = targetCtx.on(event, listener, opts);
      if (typeof dispose === 'function') disposers.push(dispose);
      return true;
    } catch {
      return false;
    }
  };

  // 1. Subscribe catalog-changed FIRST, then re-read catalog (per permission-presets contract).
  if (expectAuto) {
    register(ctx, 'permission-presets/catalog-changed', () => {
      if (disposed) return;
      autoCatalogLive = catalogHasAuto(permissionPresets);
      if (!autoCatalogLive) {
        triggerDrift('auto-preset-unloaded');
      }
    });
    autoCatalogLive = catalogHasAuto(permissionPresets);
    if (!autoCatalogLive) {
      triggerDrift('auto-preset-unloaded');
    }
  }

  // 2. Track child agents spawned from this delegated worker (Agent Teams / subagents)
  //    so drift, hot-unload, or stop-drain freezes the entire delegated tree.
  const isTrackedLineage = (candidate, payload = null) => {
    if (!candidate || typeof candidate !== 'object') return false;
    if (trackedAgents.has(candidate)) return true;
    const cid = candidate?.session?.id ?? candidate?.id ?? null;
    if (typeof cid === 'string' && trackedSessionIds.has(cid)) return true;
    const parentAgent = payload?.parent ?? candidate?.parent ?? null;
    if (parentAgent && trackedAgents.has(parentAgent)) return true;
    const parentIds = [
      payload?.parentSessionId,
      candidate?.session?.header?.parentSession,
      candidate?.session?.header?.parentSessionId,
      candidate?.parentSessionId,
      parentAgent?.session?.id,
      parentAgent?.id,
    ];
    for (const pid of parentIds) {
      if (typeof pid === 'string' && trackedSessionIds.has(pid)) return true;
    }
    if (typeof agents?.isOwnedBy === 'function' && typeof cid === 'string' && cid !== '') {
      for (const owner of trackedAgents) {
        try {
          if (agents.isOwnedBy(cid, owner) === true) return true;
        } catch {
          // Best-effort runtime ownership check.
        }
      }
    }
    return false;
  };
  const trackAgentIfOwned = (candidate, payload = null) => {
    if (!candidate || typeof candidate !== 'object') return false;
    if (trackedAgents.has(candidate)) return true;
    if (!isTrackedLineage(candidate, payload)) return false;
    trackedAgents.add(candidate);
    const cid = candidate?.session?.id ?? candidate?.id ?? null;
    if (typeof cid === 'string' && cid !== '') trackedSessionIds.add(cid);
    return true;
  };
  register(ctx, 'agent/created', (payload) => {
    if (disposed) return;
    const child = payload?.agent ?? payload;
    trackAgentIfOwned(child, payload);
  });

  const haltForReviewFailure = (failure) => {
    frozen = true;
    reusable = false;
    stats.reusable = false;
    try {
      onReviewFailure?.({
        code: SANDBOX_CODES.autoReviewFailed,
        toolExecuted: false,
        ...failure,
      });
    } catch {
      // Containment.
    }
  };

  // 3. Each session has one open model step. A later verdict in that same
  // step can still break its streak, so settle only after all tools finish.
  const preExecuteTarget = (ctx && typeof ctx.on === 'function') ? ctx : (agent?.ctx ?? null);
  if (expectAuto) {
    register(preExecuteTarget, 'session/event', (source, event) => {
      if (disposed || frozen || !trackedSessionIds.has(source.id)) return;
      if (event.type === 'step/start') {
        const { turn, step } = event.data;
        reviewSteps.set(source.id, { turn, step, hasVerdict: false, failure: null });
        return;
      }
      if (event.type !== 'step/end') return;
      const current = reviewSteps.get(source.id);
      if (!current || current.turn !== event.data.turn || current.step !== event.data.step) return;
      reviewSteps.delete(source.id);
      if (!current.hasVerdict && !current.failure) return;
      const consecutiveFailedSteps = current.hasVerdict ? 0 : (failureStreaks.get(source.id) ?? 0) + 1;
      failureStreaks.set(source.id, consecutiveFailedSteps);
      if (!current.failure) return;
      totalFailedSteps += 1;
      if (consecutiveFailedSteps >= consecutiveFailureLimit || totalFailedSteps >= totalFailureLimit) {
        haltForReviewFailure({ ...current.failure, consecutiveFailedSteps, totalFailedSteps });
      }
    });
  }

  // 4. Prepend O(1) tools/pre-execute guard ahead of auto-review and tool execution.
  const preExecuteRegistered = register(preExecuteTarget, 'tools/pre-execute', async (exec, next) => {
    const execAgent = exec?.agent ?? null;
    if (!execAgent || (!trackedAgents.has(execAgent) && !trackAgentIfOwned(execAgent))) {
      return await next();
    }
    // P0-01: Once the run enters stop/drain, block every tool call from the root
    // session and any descendant subagent so late messages cannot write to disk.
    if (draining) {
      stats.lateToolBlockedCount += 1;
      return {
        kind: 'deny',
        reason: 'TaskBridge execution is stopping; late tool execution is blocked',
        info: { name: 'TaskStoppingError', code: 'TASK_STOPPING' },
      };
    }
    // Block outer PTC `run_code` (unreviewed direct Node side-effects).
    if (exec?.name === 'run_code') {
      stats.ptcBlockedCount += 1;
      return {
        kind: 'deny',
        reason: 'PTC run_code is disabled for delegated tasks under native DSH review',
        info: { name: 'DelegatePtcUnsupportedError', code: SANDBOX_CODES.ptcUnsupported },
      };
    }
    const targetSession = execAgent.session ?? session;
    const check = verifySessionConstantTime(targetSession);
    if (!check.ok) {
      triggerDrift(check.reason);
      return { kind: 'cancel' };
    }
    const reviewStep = reviewSteps.get(targetSession.id);
    const decision = await next();
    if (expectAuto && decision && typeof decision === 'object') {
      const explicitDuration = decision.reviewDurationMs
        ?? decision.info?.reviewDurationMs
        ?? decision.meta?.reviewDurationMs;
      recordObservedReviewDuration(explicitDuration);
    }
    if (draining) {
      stats.lateToolBlockedCount += 1;
      return {
        kind: 'deny',
        reason: 'TaskBridge execution is stopping; late tool execution is blocked',
        info: { name: 'TaskStoppingError', code: 'TASK_STOPPING' },
      };
    }
    if (frozen || disposed) {
      return { kind: 'cancel' };
    }
    // Post-downstream check: catch hot-unload/drift that occurred while downstream ran.
    const postCheck = verifySessionConstantTime(targetSession);
    if (!postCheck.ok) {
      triggerDrift(postCheck.reason);
      return { kind: 'cancel' };
    }
    if (decision?.kind === 'deny') {
      const code = decision?.info?.code;
      if (code === 'AUTO_REVIEW_DENIED') {
        stats.autoReviewDenied += 1;
        if (reviewStep) reviewStep.hasVerdict = true;
      } else if (code === 'AUTO_REVIEW_FAILED') {
        stats.autoReviewFailed += 1;
        const nativeReason = typeof decision?.reason === 'string' && decision.reason.trim() !== ''
          ? decision.reason.trim().slice(0, 240)
          : (typeof decision?.info?.message === 'string' && decision.info.message.trim() !== ''
            ? decision.info.message.trim().slice(0, 240)
            : null);
        const nativeCategory = typeof decision?.info?.category === 'string' && decision.info.category.trim() !== ''
          ? decision.info.category.trim().slice(0, 80)
          : (typeof decision?.info?.name === 'string' && decision.info.name.trim() !== ''
            ? decision.info.name.trim().slice(0, 80)
            : 'auto-review-failed');
        const failure = { toolName: exec?.name ?? null, category: nativeCategory, reason: nativeReason };
        // Without an open step there is no boundary at which to enforce a retry limit.
        if (!reviewStep || isAbortedReviewFailure(nativeReason, nativeCategory)) {
          haltForReviewFailure(failure);
          return decision;
        }
        reviewStep.failure = failure;
        const retryNote = `DSH Auto Review failed to produce a decision. Tool "${exec?.name ?? 'unknown'}" was NOT executed and was NOT denied by policy. Retry this tool call with the same arguments.`;
        return {
          ...decision,
          reason: nativeReason ? `${nativeReason} (${retryNote})` : retryNote,
        };
      }
      return decision;
    }
    if (decision?.kind === 'ask') {
      // Fail closed: interactive approval must never pop up on Desktop or wake the host.
      stats.autoReviewDenied += 1;
      return {
        kind: 'deny',
        reason: 'interactive approval is disabled for delegated tasks',
        info: { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED' },
      };
    }
    if (reviewStep && decision?.kind === 'allow') reviewStep.hasVerdict = true;
    return decision;
  }, { prepend: true });

  return {
    get frozen() { return frozen; },
    get draining() { return draining; },
    get preExecuteRegistered() { return preExecuteRegistered; },
    freezeForStop() {
      draining = true;
      frozen = true;
    },
    trackChildAgent(child) {
      if (child) trackedAgents.add(child);
      const cid = child?.session?.id ?? child?.id ?? null;
      if (typeof cid === 'string' && cid !== '') trackedSessionIds.add(cid);
    },
    verifyNow() {
      const check = verifySessionConstantTime(session);
      if (!check.ok) triggerDrift(check.reason);
      return check;
    },
    snapshot() {
      return {
        ...stats,
        ...(hasObservedReviewDuration ? { durationMs: observedReviewDurationMs } : {}),
        reusable,
      };
    },
    dispose() {
      if (disposed) {
        return {
          ...stats,
          ...(hasObservedReviewDuration ? { durationMs: observedReviewDurationMs } : {}),
          reusable,
        };
      }
      disposed = true;
      for (const fn of disposers.splice(0)) {
        try { fn(); } catch { /* best effort */ }
      }
      // Restore restricted workspace-write + never on exit so full-access / auto
      // is never left behind on a reusable session. If restore cannot be verified,
      // mark session non-reusable.
      if (session && typeof session.append === 'function') {
        try {
          session.append('sandbox/mode', { mode: WORKSPACE_WRITE_SANDBOX_MODE });
          writeApprovalPolicy(session, approval, DELEGATE_APPROVAL_POLICY);
          const checkSandbox = sandboxPolicy?.resolve?.({ session });
          const checkApproval = readApprovalPolicy(approval, session);
          if (checkSandbox?.mode !== WORKSPACE_WRITE_SANDBOX_MODE || checkApproval !== DELEGATE_APPROVAL_POLICY) {
            reusable = false;
          }
        } catch {
          reusable = false;
        }
      }
      stats.reusable = reusable;
      return {
        ...stats,
        ...(hasObservedReviewDuration ? { durationMs: observedReviewDurationMs } : {}),
        reusable,
      };
    },
  };
}

function writeApprovalPolicy(session, approval, policy) {
  if (typeof approval?.setApprovalPolicy === 'function') {
    approval.setApprovalPolicy(session, policy);
    return;
  }
  session.append('approval/policy', { policy });
}

function readCurrentPreset(permissionPresets, session) {
  try {
    return permissionPresets.current(session);
  } catch (error) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.autoReviewUnavailable,
      'the DSH permission preset could not be read back for this session, so the worker was not started',
      { reason: REASONS.presetUnreadable, cause: typeof error?.code === 'string' ? error.code : null },
    );
  }
}

function assertCapability(service, method, reason, message) {
  if (service === null || typeof service !== 'object' || typeof service[method] !== 'function') {
    throw new SandboxPolicyError(SANDBOX_CODES.unavailable, message, { reason });
  }
}

function readSandboxPolicy(sandboxPolicy, session) {
  let resolved;
  try {
    resolved = sandboxPolicy.resolve({ session });
  } catch (error) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH sandbox policy could not be resolved for this session, so the worker was not started',
      { reason: REASONS.sandboxUnreadable, cause: typeof error?.code === 'string' ? error.code : null },
    );
  }
  if (resolved === null || typeof resolved !== 'object') {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH sandbox policy service answered without a policy, so the worker was not started',
      { reason: REASONS.sandboxUnreadable },
    );
  }
  return { mode: resolved.mode, workspaceRoot: resolved.workspaceRoot };
}

function readApprovalPolicy(approval, session) {
  try {
    if (typeof approval.effectivePolicy === 'function') {
      return approval.effectivePolicy(session);
    }
    return approval.overrideOf(session);
  } catch (error) {
    throw new SandboxPolicyError(
      SANDBOX_CODES.unavailable,
      'the DSH approval policy could not be read for this session, so the worker was not started',
      { reason: REASONS.approvalUnreadable, cause: typeof error?.code === 'string' ? error.code : null },
    );
  }
}

function safeReadOverride(approval, session) {
  try {
    return approval.overrideOf(session);
  } catch {
    return undefined;
  }
}
