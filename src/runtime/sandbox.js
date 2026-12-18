// Per-task DSH native approval and sandbox policy for delegated worker sessions.
//
// TaskBridge 2.0 delegates routine per-tool risk decisions to DSH's native
// `permissionPresets` (`auto`) + `approval` (`never`) pipeline instead of
// running a host-mediated approval bridge:
//
//  1. `danger-full-access` (isolated or shared):
//     - Subscribe `permission-presets/catalog-changed`, then verify `auto` is live
//       in `permissionPresets.catalog()`.
//     - Select `auto` via `permissionPresets.set(session, 'auto')`, then pin
//       `approval/policy` to `'never'` so reviewer denials stay final without
//       interactive prompts or Desktop popups.
//     - Read back ALL FOUR facts: `permissionPresets.current(session) === 'auto'`,
//       `sandboxPolicy.resolve({ session }).mode === 'danger-full-access'`,
//       matching `workspaceRoot`, and `approval` policy === `'never'`.
//     - Bare `danger-full-access + never` WITHOUT verified `auto` is REFUSED.
//
//  2. `workspace-write` (restricted legacy project in shared mode):
//     - Install `sandbox/mode: 'workspace-write'` and `approval/policy: 'never'`,
//       then read back both facts. Escalations reject deterministically.
//
//  3. Runtime constant-time guard (`armDelegatedPolicyGuard`):
//     - Subscribes to `permission-presets/catalog-changed` and prepends a
//       `tools/pre-execute` guard scoped strictly to tracked delegated agents
//       (and their child subagents).
//     - Blocks unreviewed outer PTC `run_code` calls, freezes and cancels on
//       hot-unload or policy drift before any unprotected tool can execute,
//       counts `AUTO_REVIEW_DENIED` vs aborts on `AUTO_REVIEW_FAILED`, and
//       fails closed if any downstream gate emits `ask`.

import { sameSessionPath } from './session-placement.js';
import { FULL_WORKER_SANDBOX_MODE, WORKER_SANDBOX_MODES, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';

export const AUTO_PRESET = 'auto';
export const DELEGATE_SANDBOX_MODE = WORKSPACE_WRITE_SANDBOX_MODE;
export const DELEGATE_APPROVAL_POLICY = 'never';

export const SANDBOX_CODES = Object.freeze({
  unavailable: 'RUN_SANDBOX_POLICY_UNAVAILABLE',
  autoReviewUnavailable: 'RUN_AUTO_REVIEW_UNAVAILABLE',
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
  writeRejected: 'policy event rejected',
  sandboxUnreadable: 'sandbox policy could not be read back',
  approvalUnreadable: 'approval policy could not be read back',
  presetUnreadable: 'permission preset could not be read back',
  sandboxMismatch: 'sandbox policy read back disagrees',
  approvalMismatch: 'approval policy read back disagrees',
  presetMismatch: 'permission preset did not resolve as auto',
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

function catalogHasAuto(permissionPresets) {
  if (!permissionPresets || typeof permissionPresets.catalog !== 'function') return false;
  try {
    const cat = permissionPresets.catalog();
    return Array.isArray(cat?.options) && cat.options.some((opt) => opt?.value === AUTO_PRESET);
  } catch {
    return false;
  }
}

/**
 * Read-only capability inspection for preflight/status.
 * Never mutates settings, never creates a session, never invokes any model.
 * Before a session is initialized, Auto can only be reported as "configurable",
 * never "active".
 */
export function inspectNativeApprovalCapabilities(ctx) {
  const services = policyServicesOf(ctx);
  const sandboxPolicyAvailable = typeof services.sandboxPolicy?.resolve === 'function';
  const approvalAvailable = services.approval !== null
    && (typeof services.approval.effectivePolicy === 'function' || typeof services.approval.overrideOf === 'function');
  const permissionPresetsAvailable = services.permissionPresets !== null
    && typeof services.permissionPresets.catalog === 'function'
    && typeof services.permissionPresets.set === 'function'
    && typeof services.permissionPresets.current === 'function';
  const autoPresetAvailable = permissionPresetsAvailable && catalogHasAuto(services.permissionPresets);
  const userQuestionsAvailable = typeof services.userQuestions?.ask === 'function';
  const agentTeamsAvailable = services.agentTeams !== null;
  return {
    sandboxPolicyAvailable,
    approvalAvailable,
    permissionPresetsAvailable,
    autoPresetAvailable,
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
  let preset = null;

  if (mode === FULL_WORKER_SANDBOX_MODE) {
    if (permissionPresets === null || typeof permissionPresets !== 'object'
      || typeof permissionPresets.catalog !== 'function'
      || typeof permissionPresets.set !== 'function'
      || typeof permissionPresets.current !== 'function') {
      throw new SandboxPolicyError(
        SANDBOX_CODES.autoReviewUnavailable,
        'DSH permissionPresets service is unavailable; Auto Review cannot be verified, so the worker was not started',
        { reason: REASONS.noPermissionPresets },
      );
    }
    if (!catalogHasAuto(permissionPresets)) {
      throw new SandboxPolicyError(
        SANDBOX_CODES.autoReviewUnavailable,
        'DSH Auto Review ("auto") is not available in the permission presets catalog; check the Auto Review component or DSH version',
        { reason: REASONS.autoPresetUnavailable },
      );
    }

    try {
      permissionPresets.set(session, AUTO_PRESET);
      writeApprovalPolicy(session, approval, stance);
    } catch (error) {
      if (error instanceof SandboxPolicyError) throw error;
      throw new SandboxPolicyError(
        SANDBOX_CODES.autoReviewUnavailable,
        'the delegated DSH session rejected Auto Review / never approval configuration, so the worker was not started',
        { reason: REASONS.writeRejected, cause: typeof error?.code === 'string' ? error.code : null },
      );
    }

    preset = readCurrentPreset(permissionPresets, session);
    if (preset !== AUTO_PRESET) {
      throw new SandboxPolicyError(
        SANDBOX_CODES.autoReviewUnavailable,
        `the delegated session did not resolve to preset "auto" (observed "${String(preset)}"); bare full access without Auto Review is refused`,
        { reason: REASONS.presetMismatch, expected: AUTO_PRESET, observed: preset },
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
    approvalPolicy: observed,
    workspaceRoot: resolved.workspaceRoot,
    autoReview: preset === AUTO_PRESET,
    bridged: false,
    ...(options.placementMode === 'shared' && mode === FULL_WORKER_SANDBOX_MODE
      ? { sharedDirectEditWarning: true }
      : {}),
  };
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
    onDrift = null,
    onReviewFailure = null,
  } = params ?? {};

  const permissionPresets = services?.permissionPresets ?? null;
  const sandboxPolicy = services?.sandboxPolicy ?? null;
  const approval = services?.approval ?? null;
  const expectAuto = configured?.autoReview === true;
  const expectedMode = configured?.mode ?? WORKSPACE_WRITE_SANDBOX_MODE;

  const trackedAgents = new Set();
  if (agent) trackedAgents.add(agent);
  const trackedSessionIds = new Set();
  if (typeof session?.id === 'string') trackedSessionIds.add(session.id);

  let frozen = false;
  let disposed = false;
  let autoCatalogLive = !expectAuto || catalogHasAuto(permissionPresets);
  let reusable = true;
  const stats = {
    mode: expectedMode,
    preset: expectAuto ? AUTO_PRESET : null,
    approvalPolicy: DELEGATE_APPROVAL_POLICY,
    autoReview: expectAuto,
    autoReviewDenied: 0,
    autoReviewFailed: 0,
    ptcBlockedCount: 0,
    drifted: false,
    driftReason: null,
    reusable: true,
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
  //    so drift or hot-unload freezes the entire delegated tree.
  register(ctx, 'agent/created', (payload) => {
    if (disposed) return;
    const child = payload?.agent ?? payload;
    if (!child || trackedAgents.has(child)) return;
    const parentAgent = payload?.parent ?? child?.parent ?? null;
    const parentSessionId = payload?.parentSessionId ?? child?.session?.header?.parentSessionId ?? null;
    if ((parentAgent && trackedAgents.has(parentAgent))
      || (typeof parentSessionId === 'string' && trackedSessionIds.has(parentSessionId))) {
      trackedAgents.add(child);
      if (typeof child?.session?.id === 'string') trackedSessionIds.add(child.session.id);
    }
  });

  // 3. Prepend O(1) tools/pre-execute guard ahead of auto-review and tool execution.
  const preExecuteTarget = (ctx && typeof ctx.on === 'function') ? ctx : (agent?.ctx ?? null);
  const preExecuteRegistered = register(preExecuteTarget, 'tools/pre-execute', async (exec, next) => {
    const execAgent = exec?.agent ?? null;
    if (!execAgent || !trackedAgents.has(execAgent)) {
      return await next();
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
    const decision = await next();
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
      } else if (code === 'AUTO_REVIEW_FAILED') {
        stats.autoReviewFailed += 1;
        frozen = true;
        reusable = false;
        stats.reusable = false;
        try {
          onReviewFailure?.({ code: SANDBOX_CODES.autoReviewFailed, toolName: exec?.name ?? null });
        } catch {
          // Containment.
        }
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
    return decision;
  }, { prepend: true });

  return {
    get frozen() { return frozen; },
    get preExecuteRegistered() { return preExecuteRegistered; },
    trackChildAgent(child) {
      if (child) trackedAgents.add(child);
      if (typeof child?.session?.id === 'string') trackedSessionIds.add(child.session.id);
    },
    verifyNow() {
      const check = verifySessionConstantTime(session);
      if (!check.ok) triggerDrift(check.reason);
      return check;
    },
    snapshot() {
      return { ...stats, reusable };
    },
    dispose() {
      if (disposed) return { ...stats, reusable };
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
      return { ...stats, reusable };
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
