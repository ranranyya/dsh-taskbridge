import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { diagnostic, redactText } from '../config/redact.js';
import { normalizeVerificationPlan, validateVerificationPlanPolicy } from '../runtime/verification.js';
import { checkoutConfirmation } from '../workspace/preflight.js';
import { resolveWorkspacePath } from '../workspace/locks.js';
import { recordedDirectoryIs } from './continuation-identity.js';
import {
  executionIdentity, managedLeaseOwner, VERIFIED_OWNER,
  isLegacyNeedsHostRun,
  migrateLegacyNeedsHostRun,
  validExecutionId,
} from './execution-control.js';
import {
  LEGACY_POLICY_VERSION,
  REVIEW_POLICY_VERSION,
  normalizeStartRunInput,
  parseStructuredFindings,
  parseStructuredSuggestions,
} from '../mcp/run-review-protocol.js';
import {
  JOB_CODES,
  JobError,
  MANAGED_RUN_MARKER,
  MANAGED_RUN_PLACEMENT,
  MANAGED_RUN_SANDBOX_CEILING,
} from './engine.js';
import { resolveWorkerIsolation, resolveWorkerSandboxMode } from '../config/settings.js';
import { FULL_WORKER_SANDBOX_MODE, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';

const ACTIONABLE = new Set([
  'ready',
  'blocked',
  'paused',
  'needs-prereview',
  'needs-host-prereview',
  'needs-verification',
]);
const GATE_STATUSES = new Set([
  'needs-prereview',
  'needs-host-prereview',
  'needs-verification',
  'ready',
]);
const TASK_EVENTS = new Set(['permission', 'question', 'attention']);
const PREREVIEW_INPUT_MAX_BYTES = 32 * 1024;
const error = (code, message, details = undefined) => new JobError(`JOB_RUN_${code}`, message, details);
const nodeMatches = (node, workspace) => node && recordedDirectoryIs(
  { path: node.sourcePath, digest: node.sourcePathDigest }, workspace,
);

function codePointLength(text) {
  return Array.from(text).length;
}

function boundedText(value, limit) {
  if (typeof value !== 'string') {
    throw error('INVALID', 'run text is missing or not a string');
  }
  const trimmed = value.trim();
  if (!trimmed || codePointLength(trimmed) > limit) {
    throw error('INVALID', 'run text is missing or exceeds the allowed length');
  }
  const redacted = redactText(trimmed);
  if (codePointLength(redacted) > limit) {
    throw error('INVALID', 'run text exceeds the allowed length after redaction');
  }
  return redacted;
}

function optionalBoundedText(value, limit) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const redacted = redactText(trimmed);
  const points = Array.from(redacted);
  return points.length > limit ? points.slice(0, limit).join('') : redacted;
}

function sanitizeTrace(trace) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return null;
  const traceId = optionalBoundedText(trace.traceId, 160);
  const reviewCount = Number.isInteger(trace.reviewCount) && trace.reviewCount >= 0 && trace.reviewCount <= 100
    ? trace.reviewCount
    : null;
  if (traceId === null && reviewCount === null) return null;
  return {
    ...(traceId === null ? {} : { traceId }),
    ...(reviewCount === null ? {} : { reviewCount }),
  };
}

function parseFindings(raw, { required = false } = {}) {
  if (raw === undefined) return required ? null : [];
  if (!Array.isArray(raw) || raw.length > 6) return null;
  if (required && raw.length === 0) return null;
  try {
    return raw.map((finding) => ({
      location: boundedText(finding?.location, 160),
      condition: boundedText(finding?.condition, 300),
      check: boundedText(finding?.check, 220),
    }));
  } catch {
    return null;
  }
}

function protocolErrorFactory(kind, message, details = undefined) {
  if (kind === 'PLAN_INVALID') return error('PLAN_INVALID', message, details);
  if (kind === 'PREREVIEW_INVALID') return error('PREREVIEW_INVALID', message, details);
  return error('INVALID', message, details);
}

function finalModeOf(run) {
  if ((run?.policyVersion ?? LEGACY_POLICY_VERSION) === REVIEW_POLICY_VERSION) {
    return run?.reviewPolicy?.final === 'advisory' ? 'advisory' : 'off';
  }
  return run?.flash === true ? 'advisory' : 'off';
}

function reworksUsedForStage(run, nodeId) {
  if (!run || !nodeId) return 0;
  if (run.stageReworksUsed && typeof run.stageReworksUsed[nodeId] === 'number') {
    return run.stageReworksUsed[nodeId];
  }
  const currentNodeId = run.stages?.[run.index]?.nodeId;
  if (nodeId === currentNodeId && (run.attempt ?? 0) >= 1) return 1;
  return 0;
}

function legacyFlashFromFinalPrereview(fp) {
  if (!fp || typeof fp !== 'object') return undefined;
  const out = { ...fp };
  delete out.mode;
  return out;
}

function projectFinalReviews(run) {
  if (run.finalPrereview && typeof run.finalPrereview === 'object') {
    return {
      finalPrereview: run.finalPrereview,
      ...(run.flash === true ? { finalFlashReview: legacyFlashFromFinalPrereview(run.finalPrereview) } : {}),
    };
  }
  if (run.finalFlashReview && typeof run.finalFlashReview === 'object') {
    return {
      finalFlashReview: run.finalFlashReview,
      finalPrereview: { mode: 'advisory', ...run.finalFlashReview },
    };
  }
  return {};
}

function receiptOf(run) {
  const stageNodeId = run.stages?.[run.index]?.nodeId ?? null;
  return {
    runId: run.runId,
    reason: run.status,
    taskId: run.taskId,
    stage: run.index + 1,
    actionable: ACTIONABLE.has(run.status),
    terminal: run.status === 'ready' || run.status === 'blocked',
    ...(run.finalReviewDecision ? {
      finalReviewTaskId: run.finalReviewTaskId ?? run.taskId,
      finalReviewDecision: run.finalReviewDecision,
      finalReviewRecordedAt: run.finalReviewRecordedAt ?? null,
    } : {}),
    stageCount: run.stages.length,
    ...(run.policyVersion === REVIEW_POLICY_VERSION ? { policyVersion: REVIEW_POLICY_VERSION, reviewPolicy: run.reviewPolicy } : {}),
    ...(run.candidate ? { candidate: run.candidate } : {}),
    ...(run.pauseId && run.status === 'paused' ? { pauseId: run.pauseId } : {}),
    ...(run.block ? { block: run.block } : {}),
    ...(run.review ? {
      prereview: {
        eventId: run.review.eventId,
        nodeId: stageNodeId,
        kind: run.review.kind,
        candidate: run.candidate,
        taskId: run.taskId,
        ...(run.review.reason ? { reason: run.review.reason } : {}),
      },
    } : {}),
    ...(run.findings ? { findings: run.findings } : {}),
    ...(Array.isArray(run.suggestions) && run.suggestions.length > 0 ? { suggestions: run.suggestions } : {}),
    ...projectFinalReviews(run),
  };
}

function legacyNeedsHostMigration(run, now) {
  return migrateLegacyNeedsHostRun(run, now);
}

function belongsToManagedRun(run, record) {
  if (!run || !record) return false;
  if (run.taskId === record.taskId) return true;
  if (Array.isArray(run.completed) && run.completed.some((entry) => entry?.taskId === record.taskId)) return true;
  if (Array.isArray(run.previousTasks) && run.previousTasks.includes(record.taskId)) return true;
  if (typeof record.planNodeId === 'string' && Array.isArray(run.stages)
    && run.stages.some((stage) => stage?.nodeId === record.planNodeId)) {
    return true;
  }
  return false;
}

function belongsToRetiredGuard(guard, record) {
  if (!guard || !record) return false;
  if (Array.isArray(guard.taskIds) && guard.taskIds.includes(record.taskId)) return true;
  if (typeof record.planNodeId === 'string' && Array.isArray(guard.planNodeIds)
    && guard.planNodeIds.includes(record.planNodeId)) {
    return true;
  }
  return false;
}

function taskIdsOfRun(run) {
  const ids = new Set();
  if (!run || typeof run !== 'object') return ids;
  if (typeof run.taskId === 'string' && run.taskId) ids.add(run.taskId);
  if (Array.isArray(run.completed)) {
    for (const entry of run.completed) {
      if (typeof entry?.taskId === 'string' && entry.taskId) ids.add(entry.taskId);
    }
  }
  if (Array.isArray(run.previousTasks)) {
    for (const id of run.previousTasks) {
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return ids;
}

export class RunCoordinator {
  constructor({ engine, plans, executionControl, reviewerCapabilities = null, gateTimeoutMs = 180_000, logger }) {
    this.engine = engine;
    this.plans = plans;
    this.control = executionControl;
    this.reviewerCapabilities = reviewerCapabilities;
    this.gateTimeoutMs = Number.isSafeInteger(gateTimeoutMs) && gateTimeoutMs >= 100 ? gateTimeoutMs : 180_000;
    this.logger = logger;
    this.operations = new Map();
    this.gateTimers = new Map();
    this.changes = new EventEmitter();
    this.changes.setMaxListeners(0);
    this.shutdown = new AbortController();
    if (this.reviewerCapabilities && typeof this.reviewerCapabilities.setOnRevoked === 'function') {
      this.reviewerCapabilities.setOnRevoked((owner, runId, reason) => this.handleReviewerLost(owner, runId, reason));
    }
  }

  now() {
    return typeof this.engine?.clock === 'function' ? this.engine.clock() : Date.now();
  }

  notifyChange(key) {
    this.changes.emit(key);
  }

  clearGateTimer(key) {
    const existing = this.gateTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.gateTimers.delete(key);
    }
  }

  armGateTimer(key, owner, runId, deadlineAt) {
    this.clearGateTimer(key);
    if (this.shutdown.signal.aborted || !this.reviewerCapabilities) return;
    if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) return;
    const delay = Math.max(10, Math.min(deadlineAt - this.now(), 600_000));
    const timer = setTimeout(() => {
      this.gateTimers.delete(key);
      this.reconcileGateLiveness(key, owner, runId).catch(() => {});
    }, delay);
    timer.unref?.();
    this.gateTimers.set(key, timer);
  }

  async handleReviewerLost(owner, runId, reason = 'reviewer-revoked') {
    if (this.shutdown.signal.aborted) return;
    const key = executionIdentity(owner, runId);
    await this.reconcileGateLiveness(key, owner, runId, { forcedReason: reason });
  }

  async reconcileGateLiveness(key, owner, runId, { forcedReason = null } = {}) {
    if (this.shutdown.signal.aborted) return false;
    const run = await this.control.read((state) => state.runs[key]);
    if (!run || run.status !== 'needs-prereview' || !run.review) return false;
    const now = this.now();
    const liveness = this.reviewerCapabilities?.livenessForRun?.(owner, runId, now) ?? null;
    const gateExpired = typeof run.review.gateDeadlineAt === 'number' && run.review.gateDeadlineAt <= now;
    const lostReason = forcedReason
      ?? (liveness && !liveness.active ? (liveness.reason ?? 'reviewer-unavailable') : null)
      ?? (gateExpired ? 'reviewer-gate-expired' : null);
    if (!lostReason) {
      // Re-arm timer if lease was renewed and is still active.
      const nextDeadline = liveness?.leaseExpiresAt
        ? Math.min(liveness.leaseExpiresAt, run.review.gateDeadlineAt ?? liveness.leaseExpiresAt)
        : run.review.gateDeadlineAt;
      if (typeof nextDeadline === 'number' && nextDeadline > now) {
        this.armGateTimer(key, owner, runId, nextDeadline);
      }
      return false;
    }
    this.clearGateTimer(key);
    const expectedVersion = run.version ?? 1;
    const expectedEventId = run.review.eventId;
    const updated = await this.control.update((state) => {
      const current = state.runs[key];
      if (!current || current.status !== 'needs-prereview'
        || current.review?.eventId !== expectedEventId
        || (current.version ?? 1) !== expectedVersion) {
        return null;
      }
      const stage = current.stages[current.index];
      if (current.review.kind === 'final') {
        current.finalPrereview = {
          mode: 'advisory',
          candidate: current.candidate,
          taskId: current.taskId,
          nodeId: stage?.nodeId ?? null,
          eventId: expectedEventId,
          invoked: false,
          skipReason: lostReason,
          findings: [],
          recordedAt: now,
        };
        delete current.finalFlashReview;
        Object.assign(current, this.afterPass(current, current.candidate));
        current.version = expectedVersion + 1;
        current.updatedAt = now;
        current.endedAt = now;
        return current;
      }
      Object.assign(current, {
        status: 'needs-host-prereview',
        block: null,
        review: {
          eventId: randomUUID(),
          key: randomUUID(),
          kind: 'host-pre',
          stageKind: 'pre',
          reason: lostReason,
          previousEventId: expectedEventId,
          createdAt: now,
        },
        version: expectedVersion + 1,
        updatedAt: now,
      });
      return current;
    }, now, { lifecycle: true });
    if (updated) {
      if (updated.status === 'ready' || updated.status === 'blocked') {
        await this.releaseRunPlacement(updated);
      }
      this.changes.emit(key);
      return true;
    }
    return false;
  }

  async start(owner, input) {
    const normalized = normalizeStartRunInput(input, { errorFactory: protocolErrorFactory });
    const {
      runId,
      planId,
      policyVersion,
      flash,
      reviewPolicy,
      finalMode,
      reviewerReadyId,
      hasMiddlePrereview,
      stages,
    } = normalized;
    if (!this.engine.posture().authorized) throw error('UNAUTHORIZED', 'local delegation is disabled');
    const workspace = await resolveWorkspacePath(normalized.workspacePath);
    const plan = await this.plans.get(planId, owner);
    if (!nodeMatches(plan, workspace)) throw error('PLAN_INVALID', 'the plan does not belong to this SOURCE');
    const seen = new Set();
    const packets = [];
    for (const stage of stages) {
      const node = await this.plans.get(stage.nodeId, owner);
      if (!nodeMatches(node, workspace) || node.parentNodeId !== planId || seen.has(node.nodeId)) {
        throw error('PLAN_INVALID', 'each stage must be a distinct child of the one SOURCE plan with checks');
      }
      seen.add(node.nodeId);
      packets.push({
        nodeId: node.nodeId,
        title: node.title,
        ...(node.goalDescription ? { goalDescription: optionalBoundedText(node.goalDescription, 2000) } : {}),
        prompt: stage.prompt,
        checks: stage.checks,
        prereview: stage.prereview,
        ...(stage.acceptanceCriteria.length > 0 ? { acceptanceCriteria: stage.acceptanceCriteria } : {}),
      });
    }
    const key = executionIdentity(owner, runId);
    const identity = policyVersion === REVIEW_POLICY_VERSION
      ? executionIdentity(
        'run-policy-v2',
        planId,
        workspace,
        reviewPolicy,
        packets.map(({ nodeId, title, prompt, checks, prereview, acceptanceCriteria }) => ({
          nodeId,
          title,
          prompt,
          checks,
          prereview,
          acceptanceCriteria: acceptanceCriteria ?? [],
        })),
      )
      : executionIdentity(
        planId,
        workspace,
        packets.map(({ nodeId, title, prompt, checks, prereview }) => ({ nodeId, title, prompt, checks, prereview })),
        flash,
      );
    // Reconcile existing run identity BEFORE live workspace/policy checks and readiness consumption
    // so an idempotent retry of an already-registered run returns its receipt even if workspace files
    // changed or the original readiness TTL expired.
    const existing = await this.control.read((state) => state.runs[key]);
    if (existing) {
      if (existing.identity !== identity) throw error('CONFLICT', 'runId already belongs to different work');
      if (existing.status === 'running') this.kick(key);
      return receiptOf(existing);
    }
    if (await checkoutConfirmation(workspace, owner) !== (normalized.checkoutConfirmation ?? null)) {
      throw error('INVALID', 'Confirm the linked SOURCE via delegate_preflight before starting a run');
    }
    // Preflight check structure and workspace boundaries before persisting a new registration.
    for (const [index, packet] of packets.entries()) {
      const policyCheck = await validateVerificationPlanPolicy(packet.checks, { workspacePath: workspace });
      if (!policyCheck.ok) {
        throw error(
          'VERIFICATION_POLICY_REJECTED',
          `stage ${packet.nodeId} check[${policyCheck.checkIndex}] was rejected (${policyCheck.policyCode}): ${policyCheck.reason}`,
          {
            nodeId: packet.nodeId,
            stageIndex: index,
            checkIndex: policyCheck.checkIndex,
            policyCode: policyCheck.policyCode,
            command: policyCheck.command,
            cwd: policyCheck.cwd,
            reason: policyCheck.reason,
          },
        );
      }
    }
    await this.engine.assertRunActive(owner, runId);

    // Trusted reviewer readiness admission: refuse BEFORE persisting run or starting any Worker.
    let finalAdvisorySkipReason = null;
    if (hasMiddlePrereview) {
      if (!this.reviewerCapabilities) {
        if (policyVersion === REVIEW_POLICY_VERSION) {
          throw error(
            'REVIEWER_UNAVAILABLE',
            'host reviewer readiness service is unavailable for intermediate prereview; use packet-by-packet dispatch or disable prereview',
            { reason: 'service-unavailable', runId, fallback: 'packet-by-packet' },
          );
        }
      } else {
        const admitted = this.reviewerCapabilities.admitRun(owner, {
          runId,
          planId,
          planDigest: identity,
          reviewerReadyId,
          requireMiddle: true,
          requireFinal: false,
        });
        if (!admitted.ok) {
          throw error('REVIEWER_UNAVAILABLE', admitted.message, {
            reason: admitted.reason,
            runId,
            fallback: 'register-host-reviewer-or-use-packet-dispatch',
          });
        }
      }
    } else if (finalMode === 'advisory' && policyVersion === REVIEW_POLICY_VERSION) {
      if (!this.reviewerCapabilities) {
        if (reviewerReadyId) {
          throw error(
            'REVIEWER_UNAVAILABLE',
            'host reviewer readiness service is unavailable for the supplied reviewerReadyId',
            { reason: 'service-unavailable', runId },
          );
        }
        finalAdvisorySkipReason = 'reviewer-unavailable';
      } else {
        const admitted = this.reviewerCapabilities.admitRun(owner, {
          runId,
          planId,
          planDigest: identity,
          reviewerReadyId,
          requireMiddle: false,
          requireFinal: true,
        });
        if (!admitted.ok) {
          if (reviewerReadyId) {
            throw error('REVIEWER_UNAVAILABLE', admitted.message, {
              reason: admitted.reason,
              runId,
            });
          }
          finalAdvisorySkipReason = admitted.reason ?? 'reviewer-unavailable';
        }
      }
    } else if (reviewerReadyId) {
      // A caller explicitly supplied reviewerReadyId even when no prereview is configured: verify it is not spoofed/invalid if service exists.
      if (this.reviewerCapabilities) {
        const admitted = this.reviewerCapabilities.admitRun(owner, {
          runId,
          planId,
          planDigest: identity,
          reviewerReadyId,
          requireMiddle: false,
          requireFinal: false,
        });
        if (!admitted.ok) {
          throw error('REVIEWER_UNAVAILABLE', admitted.message, {
            reason: admitted.reason,
            runId,
          });
        }
      }
    }

    const now = this.now();
    const settingsSnapshot = this.engine.settings?.read
      ? await this.engine.settings.read()
      : null;
    const sandboxCeiling = settingsSnapshot
      ? resolveWorkerSandboxMode(settingsSnapshot, workspace)
      : WORKSPACE_WRITE_SANDBOX_MODE;
    const isolation = settingsSnapshot
      ? resolveWorkerIsolation(settingsSnapshot, workspace)
      : 'shared';
    if (isolation === 'isolated' && sandboxCeiling !== FULL_WORKER_SANDBOX_MODE) {
      throw new JobError(
        JOB_CODES.isolationRequiresFullAccess,
        'isolated workspace mode requires danger-full-access; update sandbox settings or use shared mode for this repository',
        { isolation: 'isolated', sandboxMode: sandboxCeiling, sourcePath: workspace },
      );
    }
    const initialSnapshot = typeof this.engine.captureWorkspaceSnapshot === 'function'
      ? await this.engine.captureWorkspaceSnapshot(workspace).catch(() => null)
      : null;
    const run = await this.control.update((state) => {
      const previous = state.runs[key];
      if (previous && previous.identity !== identity) throw error('CONFLICT', 'runId already belongs to different work');
      if (previous) return previous;
      return (state.runs[key] = {
        owner,
        runId,
        planId,
        planTitle: optionalBoundedText(plan.title, 200),
        planGoal: optionalBoundedText(plan.goalDescription, 2000),
        identity,
        workspace,
        ...(normalized.checkoutConfirmation ? { checkoutConfirmation: normalized.checkoutConfirmation } : {}),
        isolation,
        placement: null,
        sandboxCeiling,
        stages: packets,
        policyVersion,
        flash,
        ...(reviewPolicy ? { reviewPolicy } : {}),
        ...(finalAdvisorySkipReason ? { finalAdvisorySkipReason } : {}),
        status: 'running',
        index: 0,
        taskId: null,
        candidate: null,
        attempt: 0,
        stageReworksUsed: {},
        dispatchGeneration: 0,
        pendingDispatch: null,
        version: 1,
        completed: [],
        previousTasks: [],
        ...(initialSnapshot?.digest ? { stageBaselineDigest: initialSnapshot.digest } : {}),
        createdAt: now,
        updatedAt: now,
      });
    }, now);
    if (run.status === 'running') this.kick(key);
    return receiptOf(run);
  }

  async recover() {
    const now = this.now();
    const toKick = [];
    const snapshot = await this.control.read((state) => ({
      runs: structuredClone(state.runs),
      pauses: structuredClone(state.pauses),
      requests: structuredClone(state.requests),
      retiredRunGuards: structuredClone(state.retiredRunGuards ?? {}),
    }));
    // Backfill `managedRun: true` onto legacy stored task records belonging to managed runs
    // (or retired run guards) so pruning never weakens the final-review guardrail.
    if (typeof this.engine.markHistoryManagedRun === 'function') {
      for (const run of Object.values(snapshot.runs)) {
        for (const taskId of taskIdsOfRun(run)) {
          await this.engine.markHistoryManagedRun(taskId, run.owner).catch(() => {});
        }
      }
      for (const guard of Object.values(snapshot.retiredRunGuards)) {
        for (const taskId of Array.isArray(guard?.taskIds) ? guard.taskIds : []) {
          await this.engine.markHistoryManagedRun(taskId, guard.owner ?? 'local-mcp').catch(() => {});
        }
      }
    }
    const patches = new Map();
    for (const [key, run] of Object.entries(snapshot.runs)) {
      if (isLegacyNeedsHostRun(run)) {
        patches.set(key, { migrateLegacyNeedsHost: true });
        continue;
      }
      // Reconcile persisted final host review from history if control-plane bookkeeping
      // failed after history.json recorded the final decision.
      if (run.status === 'ready' && run.taskId && !run.finalReviewRecordedAt
        && typeof this.engine.storedTaskRow === 'function') {
        const stored = await this.engine.storedTaskRow(run.finalReviewTaskId ?? run.taskId, run.owner).catch(() => null);
        const acceptance = stored?.hostAcceptance;
        const candidateMatches = !run.candidate || !stored?.diff?.candidate?.digest
          || stored.diff.candidate.digest === (run.finalReviewCandidate ?? run.candidate);
        if (acceptance && typeof acceptance.state === 'string' && candidateMatches) {
          const accepted = acceptance.state === 'accepted' || acceptance.accepted === true;
          patches.set(key, {
            finalReviewPending: false,
            finalReviewDecision: acceptance.state,
            ...(accepted ? { finalReviewRecordedAt: typeof acceptance.acceptedAt === 'number' ? acceptance.acceptedAt : now } : {}),
          });
        }
        continue;
      }
      if (run.status !== 'running' && run.status !== 'needs-verification') continue;
      const pause = snapshot.pauses[key];
      const activePause = typeof pause === 'number' || (pause && pause.resumedAt === undefined);
      if (activePause) {
        patches.set(key, {
          status: 'paused',
          pausedFrom: run.pausedFrom ?? run.status,
          ...(typeof pause === 'object' && pause?.pauseId ? { pauseId: pause.pauseId } : {}),
        });
        continue;
      }
      if (run.status === 'needs-verification' && run.taskId && typeof this.engine.storedTaskRow === 'function') {
        const stored = await this.engine.storedTaskRow(run.taskId, run.owner).catch(() => null);
        const candMatch = !run.candidate
          || (stored?.diff?.candidate?.digest === run.candidate && stored?.execution?.verification?.snapshot === run.candidate);
        if (stored?.state === 'awaiting-host-verification' && candMatch) {
          continue;
        }
        if (stored?.state === 'awaiting-host-review' && stored.execution?.verification?.status === 'passed' && candMatch) {
          patches.set(key, { status: 'running', block: null });
          toKick.push(key);
          continue;
        }
        patches.set(key, {
          status: 'blocked',
          block: {
            code: stored?.error?.code ?? 'JOB_RUN_VERIFICATION_UNCONFIRMED',
            message: `pending verification ended as ${stored?.state ?? 'missing'} before restart; host inspection required`,
            taskId: run.taskId,
          },
        });
        continue;
      }
      if (run.status === 'running' && !run.taskId && run.pendingDispatch) {
        const reqKey = executionIdentity(run.owner, run.pendingDispatch.requestId);
        const reservation = snapshot.requests[reqKey];
        if (reservation) {
          if (reservation.refusal) {
            patches.set(key, {
              pendingDispatch: null,
              status: 'blocked',
              block: {
                code: reservation.refusal.code ?? 'JOB_RUN_RECOVER_UNCONFIRMED',
                message: diagnostic(reservation.refusal.message ?? 'previous stage submission was refused before restart', 220),
                taskId: reservation.taskId,
              },
            });
            continue;
          }
          const stored = typeof this.engine.storedTaskRow === 'function'
            ? await this.engine.storedTaskRow(reservation.taskId, run.owner).catch(() => null)
            : null;
          if (stored?.state === 'awaiting-host-review' || stored?.state === 'awaiting-host-verification') {
            patches.set(key, { taskId: reservation.taskId, pendingDispatch: null });
            toKick.push(key);
            continue;
          }
          patches.set(key, {
            taskId: reservation.taskId,
            pendingDispatch: null,
            status: 'blocked',
            block: {
              code: stored ? (stored.error?.code ?? 'JOB_RUN_RECOVER_UNCONFIRMED') : 'JOB_SUBMISSION_UNCONFIRMED',
              message: stored
                ? `previous stage ended as ${stored.state} before restart; host inspection required`
                : 'stage submission is unconfirmed after restart; reconcile before continuing',
              taskId: reservation.taskId,
            },
          });
          continue;
        }
        // Crash happened before any request reservation existed; advance generation before kicking.
        patches.set(key, {
          pendingDispatch: null,
          dispatchGeneration: Math.max(run.dispatchGeneration ?? 0, run.pendingDispatch.generation ?? 0) + 1,
        });
        toKick.push(key);
        continue;
      }
      if (run.status === 'running' && run.taskId && typeof this.engine.storedTaskRow === 'function') {
        const stored = await this.engine.storedTaskRow(run.taskId, run.owner).catch(() => null);
        if (!stored) {
          patches.set(key, {
            status: 'blocked',
            block: {
              code: 'JOB_RUN_RECOVER_UNCONFIRMED',
              message: 'previous stage record is unavailable after restart; reconcile before continuing',
              taskId: run.taskId,
            },
          });
          continue;
        }
        if (stored.state === 'interrupted' && stored.nativeStopped !== true) {
          patches.set(key, {
            status: 'blocked',
            block: {
              code: 'JOB_RUN_RECOVER_UNCONFIRMED',
              message: 'previous stage did not confirm native stop before restart; reconcile before continuing',
              taskId: run.taskId,
            },
          });
          continue;
        }
        if (stored.state === 'cancelled' || stored.state === 'failed' || stored.state === 'interrupted') {
          patches.set(key, {
            status: 'blocked',
            block: {
              code: stored.error?.code ?? 'JOB_RUN_RECOVER_UNCONFIRMED',
              message: `previous stage ended as ${stored.state} before restart; host inspection required`,
              taskId: run.taskId,
            },
          });
          continue;
        }
      }
      if (run.status === 'running') toKick.push(key);
    }
    if (patches.size > 0) {
      await this.control.update((state) => {
        for (const [key, patch] of patches.entries()) {
          const current = state.runs[key];
          if (!current) continue;
          if (patch.migrateLegacyNeedsHost) {
            legacyNeedsHostMigration(current, now);
            continue;
          }
          Object.assign(current, patch);
          current.version = (current.version ?? 1) + 1;
          current.updatedAt = now;
          if (patch.status === 'blocked') current.endedAt ??= now;
        }
      }, now, { lifecycle: true });
    }
    // Reconcile persisted isolated slot leases against active runs and awaitingHostVerification tasks (Spec §7.3, §9.2).
    const postRecoverRuns = await this.control.read((state) => Object.values(state.runs ?? {}));
    const activeRunIds = new Set();
    const extraRepoDirs = [];
    for (const run of postRecoverRuns) {
      if (run?.placement?.mode === 'isolated' && typeof run.placement.storePath === 'string') {
        const repoDir = run.placement.storePath.replace(/[\\/]+store\.git$/u, '');
        if (repoDir) extraRepoDirs.push(repoDir);
      }
      if (['running', 'paused', 'needs-prereview', 'needs-host-prereview', 'needs-verification'].includes(run?.status)) {
        activeRunIds.add(managedLeaseOwner(run.owner, run.runId));
      } else if (run?.placement?.mode === 'isolated') {
        await this.releaseRunPlacement(run);
      }
    }
    if (typeof this.engine.reconcileIsolatedSlots === 'function') {
      await this.engine.reconcileIsolatedSlots({ activeRunIds, extraRepoDirs }).catch(() => {});
    }
    for (const key of toKick) this.kick(key);
    // For any run restored into `needs-prereview` after restart, arm a bounded gate timer so
    // a same-authority adapter can re-attach, or converge cleanly if liveness is never restored.
    if (this.reviewerCapabilities) {
      for (const [key, run] of Object.entries(snapshot.runs)) {
        if (run.status === 'needs-prereview' && run.review) {
          const deadline = typeof run.review.gateDeadlineAt === 'number'
            ? run.review.gateDeadlineAt
            : now + this.gateTimeoutMs;
          this.armGateTimer(key, run.owner, run.runId, deadline);
        }
      }
    }
  }

  async releaseRunPlacement(run) {
    if (!run || run.placement?.mode !== 'isolated') return;
    if (typeof this.engine.releaseManagedRunSlot === 'function') {
      await this.engine.releaseManagedRunSlot(run.placement, managedLeaseOwner(run.owner, run.runId), run.workspace).catch(() => {});
    }
  }

  dispose() {
    for (const timer of this.gateTimers.values()) clearTimeout(timer);
    this.gateTimers.clear();
    this.shutdown.abort();
  }

  kick(key) {
    if (this.shutdown.signal.aborted || this.operations.has(key)) return;
    const promise = this.drive(key).catch((cause) => {
      this.logger?.warn?.('TaskBridge run scheduler could not persist an outcome', diagnostic(cause?.message, 220));
    }).finally(() => {
      this.operations.delete(key);
      this.changes.emit(key);
    });
    this.operations.set(key, promise);
  }

  async drive(key) {
    let run = await this.control.read((state) => state.runs[key]);
    while ((run?.status === 'running' || run?.status === 'needs-verification') && !this.shutdown.signal.aborted) {
      const expectedVersion = run.version ?? 1;
      try {
        await this.engine.assertRunActive(run.owner, run.runId);
        const stage = run.stages[run.index];
        if (!run.taskId) {
          const generation = run.dispatchGeneration ?? 0;
          const requestId = generation === 0
            ? executionIdentity(run.runId, stage.nodeId, run.attempt)
            : executionIdentity(run.runId, stage.nodeId, run.attempt, generation);
          // Persist the stage/generation-bound dispatch intent BEFORE calling engine.start so a
          // pause racing with an in-flight start receipt can always reconcile the exact requestId.
          run = await this.save(key, {
            pendingDispatch: {
              nodeId: stage.nodeId,
              stageIndex: run.index,
              attempt: run.attempt,
              generation,
              requestId,
              createdAt: this.now(),
            },
          }, { expectedVersion });
          if (!run) return;
          const dispatchVersion = run.version ?? 1;
          const isIsolatedRun = run.isolation === 'isolated' || run.placement?.mode === 'isolated';
          const managedPlacementHint = isIsolatedRun
            ? (run.placement?.mode === 'isolated'
              ? { ...run.placement, leaseOwner: managedLeaseOwner(run.owner, run.runId), isFirstStage: false }
              : {
                leaseOwner: managedLeaseOwner(run.owner, run.runId), isFirstStage: true,
                takeLease: async (taskId, placement) => {
                  await this.control.update((state) => {
                    const current = state.runs[key];
                    if (!current || current.status !== 'running' || (current.version ?? 1) !== dispatchVersion
                      || current.pendingDispatch?.requestId !== requestId) {
                      throw error('ADMISSION_CHANGED', 'run changed before slot handoff');
                    }
                    current.placement = structuredClone(placement);
                    current.taskId = taskId;
                  }, this.now(), { lifecycle: true });
                },
              })
            : undefined;
          const submitted = await this.engine.start({
            [VERIFIED_OWNER]: run.owner,
            [MANAGED_RUN_MARKER]: true,
            [MANAGED_RUN_SANDBOX_CEILING]: run.sandboxCeiling,
            ...(managedPlacementHint ? { [MANAGED_RUN_PLACEMENT]: managedPlacementHint } : {}),
            runId: run.runId,
            requestId,
            workspacePath: run.workspace,
            ...(run.checkoutConfirmation ? { checkoutConfirmation: run.checkoutConfirmation } : {}),
            title: stage.title,
            prompt: stage.prompt + (run.repairPrompt ?? ''),
            ...(stage.acceptanceCriteria?.length ? { stageAcceptanceCriteria: stage.acceptanceCriteria } : {}),
            planNodeId: stage.nodeId,
            verificationPlan: stage.checks,
            ...(run.index === 0 && !run.repairCandidate && run.stageBaselineDigest
              ? { expectedBaselineDigest: run.stageBaselineDigest }
              : {}),
            ...(run.repairFrom ? {
              continueFromTaskId: run.repairFrom,
              previousStage: { taskId: run.repairFrom, candidate: run.repairCandidate },
            } : run.index > 0 ? { previousStage: run.completed.at(-1) ?? {} } : {}),
          });
          if (submitted?.phase === 'submission-unconfirmed') {
            await this.save(key, {
              taskId: submitted.taskId,
              pendingDispatch: null,
              status: 'blocked',
              block: {
                code: 'JOB_SUBMISSION_UNCONFIRMED',
                message: 'stage submission is unconfirmed; reconcile or retire before continuing',
              },
            }, { expectedVersion: dispatchVersion });
            return;
          }
          const baselineDigest = run.index === 0 && !run.repairCandidate
            ? (submitted?.baseline?.contentDigest ?? run.stageBaselineDigest ?? null)
            : null;
          const capturedPlacement = !run.placement && submitted?.placement?.mode === 'isolated'
            ? {
              mode: 'isolated',
              repoKey: submitted.placement.repoKey ?? null,
              storePath: submitted.placement.storePath ?? null,
              slotId: submitted.placement.slotId ?? null,
              slotPath: submitted.placement.slotPath ?? null,
              slotGeneration: submitted.placement.slotGeneration ?? null,
              base: submitted.placement.base ?? null,
              sourceHead: submitted.placement.sourceHead ?? null,
              sourceBaselineDigest: submitted.placement.sourceBaselineDigest ?? null,
              carryPaths: submitted.placement.carryPaths ?? [],
              reverifyOnSourceDrift: submitted.placement.reverifyOnSourceDrift,
              boundaryViolations: submitted.placement.boundaryViolations ?? [],
              carriedDigests: submitted.placement.carriedDigests ?? {},
            }
            : null;
          run = await this.save(key, {
            taskId: submitted.taskId,
            pendingDispatch: null,
            ...(baselineDigest ? { stageBaselineDigest: baselineDigest } : {}),
            ...(capturedPlacement ? { placement: capturedPlacement } : {}),
          }, { expectedVersion: dispatchVersion });
          if (!run) return;
        }
        let stageVersion = run.version ?? 1;
        const stored = await this.engine.runTaskResult(run.taskId, run.owner);
        await this.engine.assertRunActive(run.owner, run.runId);
        if (this.shutdown.signal.aborted) return;
        if (run.placement && stored?.placement?.boundaryViolations?.length) {
          run = await this.save(key, {
            placement: { ...run.placement, boundaryViolations: stored.placement.boundaryViolations },
          }, { expectedVersion: stageVersion });
          if (!run) return;
          stageVersion = run.version;
        }
        const latestBeforeSave = await this.control.read((state) => state.runs[key]);
        if (!latestBeforeSave || (latestBeforeSave.version ?? 1) !== stageVersion || latestBeforeSave.taskId !== run.taskId) {
          return;
        }
        const candidate = stored?.diff?.candidate?.digest;
        const checks = stored?.execution?.verification;
        if (stored?.state === 'awaiting-host-verification' && checks?.hostVerification
          && candidate && checks.snapshot === candidate) {
          if (run.status !== 'needs-verification') {
            await this.save(key, { status: 'needs-verification', candidate }, { expectedVersion: stageVersion });
          }
          return;
        }
        if (stored?.state !== 'awaiting-host-review' || checks?.status !== 'passed' || !candidate || checks.snapshot !== candidate) {
          throw error('VERIFICATION_UNCONFIRMED', stored?.error?.code ?? stored?.phase ?? 'verified delivery missing');
        }
        // TaskBridge 2.0: block stage advancement and final review while any open/unknown/corrupted
        // host decision remains or declared taskScope failed/requires manual verification.
        const decisionBlocking = this.engine.decisions?.blockingStatusForTask?.(run.taskId) ?? null;
        if (decisionBlocking?.blocked === true) {
          const topDecision = decisionBlocking.openDecisions[0] ?? null;
          await this.save(key, {
            status: 'blocked',
            candidate,
            block: {
              code: 'JOB_DECISION_BLOCKING',
              message: `stage blocked by unresolved host decision(s): ${decisionBlocking.reasons.join('; ')}`,
              taskId: run.taskId,
              decisionRequired: true,
              ...(topDecision ? { decisionId: topDecision.decisionId, decisionRevision: topDecision.revision } : {}),
              corrupted: decisionBlocking.corrupted === true,
            },
          }, { expectedVersion: stageVersion });
          return;
        }
        if (stored?.scopeEvaluation?.blocking === true) {
          await this.save(key, {
            status: 'blocked',
            candidate,
            block: {
              code: 'TASK_SCOPE_VIOLATION',
              message: `stage blocked by taskScope check (${stored.scopeEvaluation.status})`,
              taskId: run.taskId,
              scopeEvaluation: stored.scopeEvaluation,
            },
          }, { expectedVersion: stageVersion });
          return;
        }
        const last = run.index === run.stages.length - 1;
        const finalMode = finalModeOf(run);
        const now = this.now();
        if (!last && stage.prereview) {
          const liveness = this.reviewerCapabilities?.livenessForRun?.(run.owner, run.runId, now) ?? null;
          if (liveness && !liveness.active) {
            await this.save(key, {
              status: 'needs-host-prereview',
              candidate,
              block: null,
              review: {
                eventId: randomUUID(),
                key: randomUUID(),
                kind: 'host-pre',
                stageKind: 'pre',
                reason: liveness.reason ?? 'reviewer-unavailable',
                createdAt: now,
              },
            }, { expectedVersion: stageVersion });
            return;
          }
          const gateDeadlineAt = liveness?.leaseExpiresAt
            ? Math.min(liveness.leaseExpiresAt, now + this.gateTimeoutMs)
            : now + this.gateTimeoutMs;
          const savedGate = await this.save(key, {
            status: 'needs-prereview',
            candidate,
            block: null,
            review: {
              eventId: randomUUID(),
              key: randomUUID(),
              kind: 'pre',
              createdAt: now,
              ...(this.reviewerCapabilities ? { gateDeadlineAt } : {}),
            },
          }, { expectedVersion: stageVersion });
          if (savedGate && this.reviewerCapabilities) {
            this.armGateTimer(key, run.owner, run.runId, gateDeadlineAt);
          }
          return;
        }
        if (last && finalMode === 'advisory') {
          const liveness = this.reviewerCapabilities?.livenessForRun?.(run.owner, run.runId, now) ?? null;
          const skipReason = run.finalAdvisorySkipReason ?? (liveness && !liveness.active ? (liveness.reason ?? 'reviewer-unavailable') : null);
          if (skipReason) {
            const finalPrereview = {
              mode: 'advisory',
              candidate,
              taskId: run.taskId,
              nodeId: stage.nodeId,
              invoked: false,
              skipReason,
              findings: [],
              recordedAt: now,
            };
            run = await this.save(key, {
              ...this.afterPass(run, candidate),
              finalPrereview,
              finalFlashReview: undefined,
            }, { expectedVersion: stageVersion });
            if (!run) return;
            continue;
          }
          const gateDeadlineAt = liveness?.leaseExpiresAt
            ? Math.min(liveness.leaseExpiresAt, now + this.gateTimeoutMs)
            : now + this.gateTimeoutMs;
          const savedGate = await this.save(key, {
            status: 'needs-prereview',
            candidate,
            block: null,
            review: {
              eventId: randomUUID(),
              key: randomUUID(),
              kind: 'final',
              createdAt: now,
              ...(this.reviewerCapabilities ? { gateDeadlineAt } : {}),
            },
          }, { expectedVersion: stageVersion });
          if (savedGate && this.reviewerCapabilities) {
            this.armGateTimer(key, run.owner, run.runId, gateDeadlineAt);
          }
          return;
        }
        const finalOffPatch = last && (run.policyVersion ?? LEGACY_POLICY_VERSION) === REVIEW_POLICY_VERSION
          ? {
            finalPrereview: {
              mode: 'off',
              invoked: false,
              candidate,
              taskId: run.taskId,
              nodeId: stage.nodeId,
              recordedAt: now,
            },
          }
          : {};
        run = await this.save(key, { ...this.afterPass(run, candidate), ...finalOffPatch }, { expectedVersion: stageVersion });
        if (!run) return;
      } catch (cause) {
        if (this.shutdown.signal.aborted) return;
        const current = await this.control.read((state) => state.runs[key]);
        if (!current) return;
        // A late driver failure must never overwrite a state already moved by pause/resume/review.
        if (cause?.code === 'JOB_RUN_PAUSED') {
          if (current.status !== 'paused') {
            await this.save(key, {
              status: 'paused',
              pausedFrom: current.pausedFrom ?? current.status,
              block: { code: cause.code, message: diagnostic(cause?.message, 220) },
            }, { expectedVersion: current.version ?? 1 });
          }
          return;
        }
        if ((current.version ?? 1) !== (run?.version ?? expectedVersion) || current.status === 'paused') {
          return;
        }
        await this.save(key, {
          status: 'blocked',
          block: { code: cause?.code ?? 'JOB_RUN_FAILED', message: diagnostic(cause?.message, 220) },
        }, { expectedVersion: current.version ?? 1 });
        return;
      }
    }
  }

  afterPass(run, candidate) {
    const completed = [...run.completed, { nodeId: run.stages[run.index].nodeId, taskId: run.taskId, candidate }];
    if (run.index === run.stages.length - 1) {
      return {
        status: 'ready',
        candidate,
        completed,
        review: null,
        block: null,
        pausedFrom: null,
        pauseId: null,
      };
    }
    return {
      status: 'running',
      index: run.index + 1,
      taskId: null,
      candidate: null,
      review: null,
      attempt: 0,
      dispatchGeneration: 0,
      pendingDispatch: null,
      repairFrom: null,
      repairCandidate: null,
      repairPrompt: null,
      block: null,
      pausedFrom: null,
      pauseId: null,
      completed,
    };
  }

  async save(key, patch, { expectedVersion } = {}) {
    const now = this.now();
    const result = await this.control.update((state) => {
      const run = state.runs[key];
      if (!run) return null;
      if (expectedVersion !== undefined && (run.version ?? 1) !== expectedVersion) {
        return null;
      }
      if (['ready', 'running', 'needs-prereview', 'needs-host-prereview', 'needs-verification'].includes(patch.status)) {
        this.engine.assertKnownRunActive(run.owner, run.runId);
      }
      Object.assign(run, patch);
      run.version = (run.version ?? 1) + 1;
      run.updatedAt = now;
      if (run.status === 'ready' || run.status === 'blocked') {
        run.endedAt ??= now;
      } else {
        delete run.endedAt;
      }
      return run;
    }, now, { lifecycle: true });
    if (result !== null) {
      if (result.status === 'ready' || result.status === 'blocked') {
        await this.releaseRunPlacement(result);
      }
      this.changes.emit(key);
    }
    return result;
  }

  async read(owner, runId) {
    if (!validExecutionId(runId)) throw error('INVALID', 'valid runId is required');
    const key = executionIdentity(owner, runId);
    let run = await this.control.read((state) => state.runs[key]);
    if (!run) throw error('NOT_FOUND', 'no such run');
    if (isLegacyNeedsHostRun(run)) {
      const now = this.now();
      run = await this.control.update((state) => {
        const current = state.runs[key];
        if (current) legacyNeedsHostMigration(current, now);
        return current;
      }, now, { lifecycle: true });
    }
    return { key, run };
  }

  async resume(owner, runId, pauseId) {
    if (!validExecutionId(runId) || !validExecutionId(pauseId)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'runId and pauseId are required');
    }
    const key = executionIdentity(owner, runId);
    const snapshot = await this.control.read((state) => ({
      pause: state.pauses[key] ? structuredClone(state.pauses[key]) : null,
      run: state.runs[key] ? structuredClone(state.runs[key]) : null,
    }));
    const { pause, run } = snapshot;
    if (this.engine.isRunPausing?.(key) || !pause || typeof pause !== 'object'
      || pause.pauseId !== pauseId || pause.receipt?.stopped !== true) {
      throw new JobError('JOB_RUN_STOP_UNCONFIRMED', 'this pause has no confirmed native stop', { runId });
    }
    if (!run) {
      return await this.control.update((state) => {
        const currentPause = state.pauses[key];
        if (this.engine.isRunPausing?.(key) || currentPause?.pauseId !== pauseId || currentPause.receipt?.stopped !== true) {
          throw new JobError('JOB_RUN_STOP_UNCONFIRMED', 'this pause has no confirmed native stop', { runId });
        }
        const repeated = currentPause.resumedAt !== undefined;
        currentPause.resumedAt ??= this.now();
        return { runId, pauseId, resumed: true, ...(repeated ? { repeated: true } : {}) };
      }, this.now(), { lifecycle: true });
    }
    if (pause.resumedAt !== undefined && run.lastResumedPauseId === pauseId) {
      return { runId, pauseId, resumed: true, repeated: true, ...receiptOf(run) };
    }

    // Wait for any exiting drive loop to settle before evaluating workspace/task evidence.
    await this.operations.get(key)?.catch(() => {});

    const latest = await this.control.read((state) => ({
      pause: state.pauses[key] ? structuredClone(state.pauses[key]) : null,
      run: state.runs[key] ? structuredClone(state.runs[key]) : null,
      requests: structuredClone(state.requests),
    }));
    if (this.engine.isRunPausing?.(key) || latest.pause?.pauseId !== pauseId || latest.pause.receipt?.stopped !== true) {
      throw new JobError('JOB_RUN_STOP_UNCONFIRMED', 'this pause has no confirmed native stop', { runId });
    }
    const currentRun = latest.run;
    if (latest.pause.resumedAt !== undefined && currentRun.lastResumedPauseId === pauseId) {
      return { runId, pauseId, resumed: true, repeated: true, ...receiptOf(currentRun) };
    }

    const expectedVersion = currentRun.version ?? 1;
    const stored = currentRun.taskId && typeof this.engine.storedTaskRow === 'function'
      ? await this.engine.storedTaskRow(currentRun.taskId, owner).catch(() => null)
      : null;

    let targetFrom = currentRun.pausedFrom ?? (currentRun.status !== 'paused' ? currentRun.status : null);
    if (!targetFrom) {
      // Legacy paused record recovery: only infer when durable evidence is sufficient.
      if (currentRun.review?.kind === 'host-pre' && currentRun.candidate && currentRun.taskId) {
        targetFrom = 'needs-host-prereview';
      } else if (currentRun.review && currentRun.candidate && currentRun.taskId) {
        targetFrom = 'needs-prereview';
      } else if (currentRun.completed.length === currentRun.stages.length && currentRun.candidate && currentRun.taskId) {
        targetFrom = 'ready';
      } else if (stored?.state === 'awaiting-host-verification' && currentRun.candidate) {
        targetFrom = 'needs-verification';
      } else if (stored?.state === 'awaiting-host-review' && currentRun.candidate) {
        targetFrom = (currentRun.index === currentRun.stages.length - 1 && !currentRun.flash) ? 'ready' : 'running';
      } else if (stored?.state === 'cancelled' || (!currentRun.taskId && currentRun.index === 0)) {
        targetFrom = 'running';
      } else {
        targetFrom = 'unprovable';
      }
    }

    const transition = await this.planResumeTransition(owner, currentRun, targetFrom, stored, latest.pause, latest.requests);
    if (transition?.status === 'running'
      && typeof currentRun?.workspace === 'string'
      && typeof this.engine?.assertNoConflictingWorkspaceSession === 'function') {
      await this.engine.assertNoConflictingWorkspaceSession(currentRun.workspace);
    }
    const now = this.now();
    const outcome = await this.control.update((state) => {
      const p = state.pauses[key];
      const r = state.runs[key];
      if (this.engine.isRunPausing?.(key) || p?.pauseId !== pauseId || p.receipt?.stopped !== true) {
        throw new JobError('JOB_RUN_STOP_UNCONFIRMED', 'this pause has no confirmed native stop', { runId });
      }
      if (p.resumedAt !== undefined && r?.lastResumedPauseId === pauseId) {
        return { repeated: true, run: r };
      }
      if (!r || (r.version ?? 1) !== expectedVersion) {
        throw error('CONFLICT', 'run state changed concurrently during resume');
      }
      p.resumedAt = now;
      Object.assign(r, transition);
      r.pausedFrom = null;
      r.pauseId = null;
      r.lastResumedPauseId = pauseId;
      r.version = expectedVersion + 1;
      r.updatedAt = now;
      if (r.status === 'blocked' || r.status === 'ready') {
        r.endedAt = now;
      } else {
        delete r.endedAt;
      }
      return { repeated: false, run: r };
    }, now, { lifecycle: true });

    this.changes.emit(key);
    if (!outcome.repeated && (outcome.run.status === 'ready' || outcome.run.status === 'blocked')) {
      await this.releaseRunPlacement(outcome.run);
    }
    if (!outcome.repeated && outcome.run.status === 'running') {
      this.kick(key);
    }
    return {
      runId,
      pauseId,
      resumed: true,
      ...(outcome.repeated ? { repeated: true } : {}),
      ...receiptOf(outcome.run),
    };
  }

  async planResumeTransition(owner, run, targetFrom, stored, pause, requests = {}) {
    if (targetFrom === 'unprovable') {
      return {
        status: 'blocked',
        block: {
          code: 'JOB_RUN_RESUME_UNPROVABLE',
          message: 'paused run lacks durable evidence to restore automatically; host inspection required',
        },
      };
    }

    if (GATE_STATUSES.has(targetFrom)) {
      if (!run.taskId || !run.candidate) {
        return {
          status: 'blocked',
          block: {
            code: 'JOB_CANDIDATE_DRIFT',
            message: 'gate candidate binding is missing; cannot restore gate safely',
          },
        };
      }
      if (targetFrom === 'needs-verification' && stored) {
        if (stored.state === 'failed' || stored.state === 'cancelled' || stored.state === 'interrupted') {
          return {
            status: 'blocked',
            block: {
              code: stored.error?.code ?? 'JOB_RUN_VERIFICATION_UNCONFIRMED',
              message: `pending verification ended as ${stored.state} while paused; host inspection required`,
              taskId: run.taskId,
            },
          };
        }
        if (stored.state === 'awaiting-host-review'
          && stored.execution?.verification?.status === 'passed'
          && stored.execution?.verification?.snapshot === run.candidate
          && stored.diff?.candidate?.digest === run.candidate) {
          try {
            if (typeof this.engine.verifyStageCandidate === 'function') {
              await this.engine.verifyStageCandidate(run.taskId, owner, run.candidate, { allowPendingVerification: false });
            } else if (typeof this.engine.runReviewMaterial === 'function') {
              await this.engine.runReviewMaterial(run.taskId, owner, run.candidate);
            }
            return { status: 'running', block: null };
          } catch (cause) {
            return {
              status: 'blocked',
              block: {
                code: cause?.code ?? 'JOB_CANDIDATE_DRIFT',
                message: diagnostic(cause?.message ?? 'verified candidate drifted while paused', 220),
              },
            };
          }
        }
      }
      try {
        if (typeof this.engine.verifyStageCandidate === 'function') {
          await this.engine.verifyStageCandidate(run.taskId, owner, run.candidate, {
            allowPendingVerification: targetFrom === 'needs-verification',
          });
        } else if (targetFrom !== 'needs-verification' && typeof this.engine.runReviewMaterial === 'function') {
          await this.engine.runReviewMaterial(run.taskId, owner, run.candidate);
        }
        return { status: targetFrom, block: null };
      } catch (cause) {
        return {
          status: 'blocked',
          block: {
            code: cause?.code ?? 'JOB_CANDIDATE_DRIFT',
            message: diagnostic(cause?.message ?? 'candidate or verification evidence drifted while paused', 220),
          },
        };
      }
    }

    if (targetFrom === 'running') {
      const activeWorkspace = run.placement?.mode === 'isolated' && run.placement.slotPath
        ? run.placement.slotPath
        : run.workspace;
      const trustedBaseline = run.repairCandidate
        ?? (run.index > 0 ? run.completed.at(-1)?.candidate ?? null : null)
        ?? run.stageBaselineDigest
        ?? stored?.baseline?.contentDigest
        ?? stored?.diff?.incremental?.before
        ?? null;

      if (!run.taskId) {
        const pendingDispatch = run.pendingDispatch ?? null;
        const stage = run.stages[run.index];
        const fallbackGen = run.dispatchGeneration ?? 0;
        const candidateRequestId = pendingDispatch?.requestId ?? (
          stage
            ? (fallbackGen === 0
              ? executionIdentity(run.runId, stage.nodeId, run.attempt)
              : executionIdentity(run.runId, stage.nodeId, run.attempt, fallbackGen))
            : null
        );
        if (candidateRequestId && this.engine.hasPendingSubmission?.(owner, candidateRequestId)) {
          return {
            status: 'blocked',
            block: {
              code: 'JOB_RUN_RESUME_UNPROVABLE',
              message: 'an earlier stage submission is still in flight; reconcile before continuing',
            },
          };
        }
        const liveRunTasks = typeof this.engine.liveTasksForRun === 'function'
          ? this.engine.liveTasksForRun(owner, run.runId)
          : [];
        if (liveRunTasks.some((entry) => !entry.stopped)) {
          return {
            status: 'blocked',
            block: {
              code: 'JOB_RUN_RESUME_UNPROVABLE',
              message: 'a live stage task for this run has not confirmed native stop',
            },
          };
        }
        const reservation = candidateRequestId
          ? requests?.[executionIdentity(owner, candidateRequestId)] ?? null
          : null;
        const knownTaskIds = taskIdsOfRun(run);
        const receiptTasks = Array.isArray(pause?.receipt?.tasks) ? pause.receipt.tasks : [];
        const unrecordedReceiptTasks = receiptTasks.filter((entry) => entry?.taskId && !knownTaskIds.has(entry.taskId));
        const nextGen = Math.max(run.dispatchGeneration ?? 0, pendingDispatch?.generation ?? 0) + 1;

        if (reservation) {
          if (reservation.refusal) {
            if (reservation.refusal.code === 'JOB_RUN_PAUSED') {
              if (trustedBaseline && typeof this.engine.captureWorkspaceSnapshot === 'function') {
                const currentSnapshot = await this.engine.captureWorkspaceSnapshot(activeWorkspace).catch(() => null);
                if (!currentSnapshot || currentSnapshot.digest !== trustedBaseline) {
                  return {
                    status: 'blocked',
                    block: {
                      code: 'JOB_CANDIDATE_DRIFT',
                      message: 'workspace content drifted from the trusted stage baseline while paused',
                      expectedBaseline: trustedBaseline,
                      currentSnapshot: currentSnapshot?.digest ?? null,
                    },
                  };
                }
              }
              return {
                status: 'running',
                block: null,
                pendingDispatch: null,
                dispatchGeneration: nextGen,
              };
            }
            return {
              status: 'blocked',
              block: {
                code: reservation.refusal.code ?? 'JOB_RUN_RESUME_UNPROVABLE',
                message: diagnostic(reservation.refusal.message ?? 'reserved stage submission was refused before pause', 220),
                taskId: reservation.taskId,
              },
            };
          }
          const resStored = typeof this.engine.storedTaskRow === 'function'
            ? await this.engine.storedTaskRow(reservation.taskId, owner).catch(() => null)
            : null;
          const liveRes = typeof this.engine.liveTask === 'function'
            ? this.engine.liveTask(reservation.taskId)
            : null;
          const pauseEntry = receiptTasks.find((entry) => entry?.taskId === reservation.taskId);
          if (resStored?.state === 'awaiting-host-review' || resStored?.state === 'awaiting-host-verification') {
            const candidate = resStored.diff?.candidate?.digest ?? null;
            if (candidate && typeof this.engine.verifyStageCandidate === 'function') {
              try {
                await this.engine.verifyStageCandidate(reservation.taskId, owner, candidate, {
                  allowPendingVerification: resStored.state === 'awaiting-host-verification',
                });
              } catch (cause) {
                return {
                  status: 'blocked',
                  block: {
                    code: cause?.code ?? 'JOB_CANDIDATE_DRIFT',
                    message: diagnostic(cause?.message ?? 'completed stage candidate drifted while paused', 220),
                  },
                };
              }
            }
            return {
              status: 'running',
              block: null,
              taskId: reservation.taskId,
              pendingDispatch: null,
            };
          }
          const liveStopped = liveRes
            ? (liveRes.cleanupSettled === true && (!liveRes.native?.started || liveRes.native?.settled === true))
            : false;
          const confirmedCancelled = (
            resStored?.state === 'cancelled'
            && (resStored.nativeStopped === true || pauseEntry?.stopped === true || liveStopped)
          ) || (
            resStored === null
            && pauseEntry?.stopped === true
            && pauseEntry?.state === 'cancelled'
          );
          if (confirmedCancelled) {
            const effectiveBaseline = trustedBaseline
              ?? resStored?.baseline?.contentDigest
              ?? resStored?.diff?.incremental?.before
              ?? null;
            const currentSnapshot = typeof this.engine.captureWorkspaceSnapshot === 'function'
              ? await this.engine.captureWorkspaceSnapshot(activeWorkspace).catch(() => null)
              : null;
            if (effectiveBaseline && currentSnapshot?.digest === effectiveBaseline) {
              const previousTasks = Array.isArray(run.previousTasks) ? [...run.previousTasks] : [];
              if (!previousTasks.includes(reservation.taskId)) previousTasks.push(reservation.taskId);
              return {
                status: 'running',
                block: null,
                taskId: null,
                candidate: null,
                review: null,
                pendingDispatch: null,
                dispatchGeneration: nextGen,
                previousTasks,
              };
            }
            return {
              status: 'blocked',
              block: {
                code: 'JOB_RUN_DIRTY_AFTER_PAUSE',
                message: 'cancelled stage left partial or unverified workspace changes; preserve workspace for host inspection or start from a verified baseline',
                cancelledTaskId: reservation.taskId,
                expectedBaseline: effectiveBaseline,
                currentSnapshot: currentSnapshot?.digest ?? null,
              },
            };
          }
          return {
            status: 'blocked',
            block: {
              code: resStored ? 'JOB_RUN_RESUME_UNPROVABLE' : 'JOB_SUBMISSION_UNCONFIRMED',
              message: resStored
                ? `cannot safely resume reserved stage task in state ${resStored.state}; host inspection required`
                : 'reserved stage submission has no confirmed cancellation or durable record; reconcile before continuing',
              taskId: reservation.taskId,
            },
          };
        }

        if (unrecordedReceiptTasks.length > 0) {
          const allConfirmedCancelled = unrecordedReceiptTasks.every(
            (entry) => entry.stopped === true && entry.state === 'cancelled',
          );
          if (!allConfirmedCancelled) {
            return {
              status: 'blocked',
              block: {
                code: 'JOB_RUN_RESUME_UNPROVABLE',
                message: 'paused run contains stage task(s) without confirmed cancellation; host inspection required',
              },
            };
          }
          const currentSnapshot = typeof this.engine.captureWorkspaceSnapshot === 'function'
            ? await this.engine.captureWorkspaceSnapshot(activeWorkspace).catch(() => null)
            : null;
          if (trustedBaseline && currentSnapshot?.digest === trustedBaseline) {
            const previousTasks = Array.isArray(run.previousTasks) ? [...run.previousTasks] : [];
            for (const entry of unrecordedReceiptTasks) {
              if (!previousTasks.includes(entry.taskId)) previousTasks.push(entry.taskId);
            }
            return {
              status: 'running',
              block: null,
              taskId: null,
              candidate: null,
              review: null,
              pendingDispatch: null,
              dispatchGeneration: nextGen,
              previousTasks,
            };
          }
          return {
            status: 'blocked',
            block: {
              code: 'JOB_RUN_DIRTY_AFTER_PAUSE',
              message: 'cancelled stage left partial or unverified workspace changes; preserve workspace for host inspection or start from a verified baseline',
              cancelledTaskId: unrecordedReceiptTasks[0].taskId,
              expectedBaseline: trustedBaseline,
              currentSnapshot: currentSnapshot?.digest ?? null,
            },
          };
        }

        if (trustedBaseline && typeof this.engine.captureWorkspaceSnapshot === 'function') {
          const currentSnapshot = await this.engine.captureWorkspaceSnapshot(activeWorkspace).catch(() => null);
          if (!currentSnapshot || currentSnapshot.digest !== trustedBaseline) {
            return {
              status: 'blocked',
              block: {
                code: 'JOB_CANDIDATE_DRIFT',
                message: 'workspace content drifted from the trusted stage baseline while paused',
                expectedBaseline: trustedBaseline,
                currentSnapshot: currentSnapshot?.digest ?? null,
              },
            };
          }
        }
        return {
          status: 'running',
          block: null,
          pendingDispatch: null,
          ...(pendingDispatch ? { dispatchGeneration: nextGen } : {}),
        };
      }

      if (stored?.state === 'awaiting-host-review' || stored?.state === 'awaiting-host-verification') {
        const candidate = stored.diff?.candidate?.digest ?? run.candidate;
        if (candidate && typeof this.engine.verifyStageCandidate === 'function') {
          try {
            await this.engine.verifyStageCandidate(run.taskId, owner, candidate, {
              allowPendingVerification: stored.state === 'awaiting-host-verification',
            });
          } catch (cause) {
            return {
              status: 'blocked',
              block: {
                code: cause?.code ?? 'JOB_CANDIDATE_DRIFT',
                message: diagnostic(cause?.message ?? 'completed stage candidate drifted while paused', 220),
              },
            };
          }
        }
        return { status: 'running', block: null, pendingDispatch: null };
      }

      const taskStoppedInReceipt = Array.isArray(pause?.receipt?.tasks)
        && pause.receipt.tasks.some((entry) => entry.taskId === run.taskId && entry.stopped === true);
      const isCancelledStage = stored?.state === 'cancelled'
        || (stored === null && taskStoppedInReceipt);

      if (isCancelledStage) {
        const currentSnapshot = typeof this.engine.captureWorkspaceSnapshot === 'function'
          ? await this.engine.captureWorkspaceSnapshot(activeWorkspace).catch(() => null)
          : null;
        if (trustedBaseline && currentSnapshot?.digest === trustedBaseline) {
          const previousTasks = Array.isArray(run.previousTasks) ? [...run.previousTasks] : [];
          if (!previousTasks.includes(run.taskId)) previousTasks.push(run.taskId);
          return {
            status: 'running',
            block: null,
            taskId: null,
            candidate: null,
            review: null,
            pendingDispatch: null,
            dispatchGeneration: (run.dispatchGeneration ?? 0) + 1,
            previousTasks,
          };
        }
        return {
          status: 'blocked',
          block: {
            code: 'JOB_RUN_DIRTY_AFTER_PAUSE',
            message: 'cancelled stage left partial or unverified workspace changes; preserve workspace for host inspection or start from a verified baseline',
            cancelledTaskId: run.taskId,
            expectedBaseline: trustedBaseline,
            currentSnapshot: currentSnapshot?.digest ?? null,
          },
        };
      }

      return {
        status: 'blocked',
        block: {
          code: 'JOB_RUN_RESUME_UNPROVABLE',
          message: `cannot safely resume stage task in state ${stored?.state ?? 'unknown'}; host inspection required`,
          taskId: run.taskId,
        },
      };
    }

    return { status: targetFrom, block: run.block ?? null };
  }

  async observe(owner, { runId, ackFailureEventId }, waitMs, signal) {
    const deadline = Date.now() + waitMs;
    const { key } = await this.read(owner, runId);
    let pendingAck = typeof ackFailureEventId === 'string' && ackFailureEventId.trim() !== ''
      ? ackFailureEventId.trim()
      : null;
    let firstFailureAck = undefined;
    let lastKnownTaskId = null;

    const attachAck = (payload, fallbackTaskId = null) => {
      if (firstFailureAck !== undefined) {
        return { ...payload, failureAck: firstFailureAck };
      }
      if (pendingAck !== null) {
        const taskId = fallbackTaskId ?? payload.taskId ?? lastKnownTaskId ?? null;
        return {
          ...payload,
          failureAck: {
            acknowledged: false,
            eventId: pendingAck,
            reason: 'no-pending',
            ...(taskId ? { taskId } : {}),
          },
        };
      }
      return payload;
    };

    try {
      while (!signal?.aborted && !this.shutdown.signal.aborted) {
        const { run } = await this.read(owner, runId);
        if (run.taskId) lastKnownTaskId = run.taskId;
        else if (run.completed?.length) lastKnownTaskId = run.completed.at(-1)?.taskId ?? lastKnownTaskId;

        try {
          await this.engine.assertRunActive(owner, runId);
        } catch (cause) {
          if (cause?.code === 'JOB_RUN_PAUSED') {
            return attachAck({ ...receiptOf(run), reason: 'paused', actionable: true, terminal: false });
          }
          throw cause;
        }
        if (ACTIONABLE.has(run.status)) {
          if (run.status === 'needs-prereview' && this.reviewerCapabilities) {
            const converged = await this.reconcileGateLiveness(key, owner, runId);
            if (converged) continue;
          }
          if (run.status === 'needs-verification' && run.taskId && typeof this.engine.storedTaskRow === 'function') {
            const stored = await this.engine.storedTaskRow(run.taskId, owner).catch(() => null);
            const candMatch = !run.candidate
              || (stored?.diff?.candidate?.digest === run.candidate && stored?.execution?.verification?.snapshot === run.candidate);
            if (stored?.state === 'awaiting-host-review' && stored.execution?.verification?.status === 'passed' && candMatch) {
              const advanced = await this.save(key, { status: 'running', block: null }, { expectedVersion: run.version ?? 1 });
              if (advanced) {
                this.kick(key);
                continue;
              }
            } else if (stored?.state === 'failed' || stored?.state === 'cancelled' || stored?.state === 'interrupted') {
              const blocked = await this.save(key, {
                status: 'blocked',
                block: {
                  code: stored.error?.code ?? 'JOB_RUN_VERIFICATION_UNCONFIRMED',
                  message: `pending verification ended as ${stored.state}; host inspection required`,
                  taskId: run.taskId,
                },
              }, { expectedVersion: run.version ?? 1 });
              if (blocked) continue;
            }
          }
          return attachAck(receiptOf(run));
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        this.kick(key);
        if (run.taskId) {
          try {
            const observation = await this.engine.observeTask(run.taskId, {
              connectionId: owner,
              waitMs: remaining,
              signal,
              progressAware: true,
              ...(pendingAck !== null && firstFailureAck === undefined ? { ackFailureEventId: pendingAck } : {}),
            });
            if (firstFailureAck === undefined && observation?.failureAck !== undefined && observation?.failureAck !== null) {
              firstFailureAck = observation.failureAck;
              pendingAck = null;
            }
            if (TASK_EVENTS.has(observation.reason)) {
              const { task, reason, permission, question, failure, checkpoint, progress,
                decisionRequired, decisionId, decisionRevision, answerable } = observation;
              return attachAck({
                ...receiptOf(run),
                reason,
                actionable: true,
                terminal: false,
                task,
                permission,
                question,
                failure,
                checkpoint,
                progress,
                ...(decisionRequired === true ? {
                  decisionRequired: true,
                  ...(decisionId ? { decisionId } : {}),
                  ...(Number.isInteger(decisionRevision) ? { decisionRevision } : {}),
                  ...(typeof answerable === 'boolean' ? { answerable } : {}),
                } : {}),
              });
            }
            if (observation.reason === 'heartbeat') break;
          } catch (cause) {
            if (cause?.code !== 'JOB_TASK_NOT_FOUND') throw cause;
          }
        }
        const controller = new AbortController();
        const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
        const interrupt = AbortSignal.any([controller.signal, timeout, this.shutdown.signal, ...(signal ? [signal] : [])]);
        const change = once(this.changes, key, { signal: interrupt }).catch(() => {});
        try {
          if ((await this.read(owner, runId)).run === run) await change;
        } finally {
          controller.abort();
        }
      }
      const fallback = {
        runId,
        reason: signal?.aborted ? 'interrupted' : 'heartbeat',
        taskId: lastKnownTaskId,
        actionable: false,
        terminal: false,
      };
      return firstFailureAck !== undefined ? { ...fallback, failureAck: firstFailureAck } : fallback;
    } catch (cause) {
      if (firstFailureAck !== undefined && cause && typeof cause === 'object') {
        cause.failureAck = firstFailureAck;
        if (cause.details === undefined || cause.details === null || typeof cause.details !== 'object' || Array.isArray(cause.details)) {
          cause.details = { failureAck: firstFailureAck };
        } else if (cause.details.failureAck === undefined) {
          cause.details = { ...cause.details, failureAck: firstFailureAck };
        }
      }
      throw cause;
    }
  }

  async material(owner, runId, eventId) {
    const { run } = await this.read(owner, runId);
    await this.engine.assertRunActive(owner, runId);
    if ((run.status !== 'needs-prereview' && run.status !== 'needs-host-prereview')
      || run.review?.eventId !== eventId) {
      throw error('PREREVIEW_STALE', 'review event expired');
    }
    const material = await this.engine.runReviewMaterial(run.taskId, owner, run.candidate);
    const stage = run.stages[run.index];
    const reworksUsed = reworksUsedForStage(run, stage.nodeId);
    const acceptanceCriteria = Array.isArray(stage.acceptanceCriteria) ? stage.acceptanceCriteria : [];
    const stageContext = {
      planTitle: run.planTitle ?? null,
      planGoal: run.planGoal ?? null,
      stage: run.index + 1,
      stageCount: run.stages.length,
      nodeId: stage.nodeId,
      stageTitle: stage.title ?? null,
      stageGoal: stage.goalDescription ?? null,
      stagePrompt: optionalBoundedText(stage.prompt, 4000),
      policyVersion: run.policyVersion ?? LEGACY_POLICY_VERSION,
      finalMode: finalModeOf(run),
      autoPrereviewReworksUsed: reworksUsed,
      reworkBudgetRemaining: Math.max(0, 1 - reworksUsed),
      acceptanceCriteria,
      acceptanceChecks: Array.isArray(stage.checks)
        ? stage.checks.map((check) => ({
          command: Array.isArray(check.argv) ? check.argv.join(' ') : '',
          cwd: check.cwd ?? '.',
          ...(check.minPassed === undefined ? {} : { minPassed: check.minPassed }),
          ...(check.maxSkipped === undefined ? {} : { maxSkipped: check.maxSkipped }),
        }))
        : [],
    };
    return {
      ...material,
      ...receiptOf(run).prereview,
      key: run.review.key,
      hostTakeoverSupported: true,
      prereviewInputMaxBytes: PREREVIEW_INPUT_MAX_BYTES,
      stageContext,
    };
  }

  async prereview(owner, input) {
    const {
      runId, eventId, candidate, nodeId, taskId, key: reviewKey, verdict,
      invoked, skipReason, escalationReason, trace,
    } = input ?? {};
    const { key, run } = await this.read(owner, runId);
    if (!['pass', 'changes-requested', 'needs-host'].includes(verdict)) {
      throw error('PREREVIEW_INVALID', 'invalid structured review verdict');
    }
    if (invoked !== undefined && typeof invoked !== 'boolean') {
      throw error('PREREVIEW_INVALID', 'invoked must be a boolean when present');
    }
    const isV2 = (run.policyVersion ?? LEGACY_POLICY_VERSION) === REVIEW_POLICY_VERSION;
    const stage = run.stages?.[run.index];
    const isMiddlePre = run.review?.kind === 'pre';
    const allowedCriterionIds = new Set(
      (Array.isArray(stage?.acceptanceCriteria) ? stage.acceptanceCriteria : []).map((c) => c.id),
    );
    const findings = parseStructuredFindings(input?.findings, {
      required: verdict === 'changes-requested',
      requireCriterionId: isV2 && isMiddlePre && verdict === 'changes-requested',
      allowedCriterionIds,
      errorFactory: protocolErrorFactory,
    });
    const suggestions = parseStructuredSuggestions(input?.suggestions, {
      errorFactory: protocolErrorFactory,
    });
    const cleanSkipReason = optionalBoundedText(skipReason, 120);
    const cleanEscalationReason = optionalBoundedText(escalationReason, 120);
    const cleanTrace = sanitizeTrace(trace);
    const signature = executionIdentity(
      'prereview', eventId, candidate, nodeId, taskId, reviewKey, verdict, findings,
      suggestions, invoked ?? null, cleanSkipReason, cleanEscalationReason,
    );
    if ((run.reviewReceipts ?? []).includes(signature)) return { saved: true, duplicate: true };
    if (run.status !== 'needs-prereview' || run.review?.eventId !== eventId || run.review.key !== reviewKey
      || run.stages[run.index].nodeId !== nodeId || run.taskId !== taskId || run.candidate !== candidate) {
      throw error('PREREVIEW_STALE', 'review does not match the active stage and candidate');
    }
    await this.engine.assertRunActive(owner, runId);
    const material = await this.engine.runReviewMaterial(taskId, owner, candidate);
    const incomplete = Boolean(material.withheld || material.truncated || material.incomplete);
    if (verdict === 'pass' && incomplete && run.review.kind === 'pre') {
      throw error('PREREVIEW_INCOMPLETE', 'required prereview material is incomplete');
    }
    const now = this.now();
    const expectedVersion = run.version ?? 1;
    const isInvoked = invoked !== undefined
      ? invoked
      : !(verdict === 'needs-host' && (incomplete || cleanSkipReason !== null));
    const effectiveSkipReason = cleanSkipReason
      ?? (isInvoked ? null : (material.withheld ? 'material-withheld' : material.truncated ? 'material-truncated' : 'host-takeover'));

    const updated = await this.control.update((state) => {
      const current = state.runs[key];
      if (!current) throw error('NOT_FOUND', 'no such run');
      if ((current.reviewReceipts ?? []).includes(signature)) return { duplicate: true, run: current };
      this.engine.assertKnownRunActive(owner, runId);
      if (current.status !== 'needs-prereview' || current.review?.eventId !== eventId
        || (current.version ?? 1) !== expectedVersion) {
        throw error('PREREVIEW_STALE', 'review event changed');
      }
      current.reviewReceipts = [...(current.reviewReceipts ?? []), signature];
      current.findings = findings;
      if (suggestions.length > 0) current.suggestions = suggestions;
      else delete current.suggestions;
      current.version = expectedVersion + 1;
      current.updatedAt = now;
      if (current.review.kind === 'final') {
        current.finalPrereview = {
          mode: 'advisory',
          candidate,
          taskId,
          nodeId,
          eventId,
          verdict,
          invoked: isInvoked,
          skipReason: effectiveSkipReason,
          findings,
          ...(suggestions.length > 0 ? { suggestions } : {}),
          ...(cleanTrace ? { trace: cleanTrace } : {}),
          recordedAt: now,
        };
        delete current.finalFlashReview;
        Object.assign(current, this.afterPass(current, candidate));
        current.endedAt = now;
      } else if (verdict === 'pass') {
        Object.assign(current, this.afterPass(current, candidate));
      } else if (verdict === 'changes-requested' && reworksUsedForStage(current, nodeId) < 1) {
        current.stageReworksUsed = { ...(current.stageReworksUsed ?? {}), [nodeId]: 1 };
        Object.assign(current, {
          status: 'running',
          review: null,
          attempt: 1,
          dispatchGeneration: 0,
          pendingDispatch: null,
          repairFrom: taskId,
          repairCandidate: candidate,
          repairPrompt: '\nIn-scope prereview findings. Verify each and fix confirmed defects within the original scope.\n'
            + JSON.stringify(findings),
          taskId: null,
          candidate: null,
          block: null,
        });
      } else {
        const reasonOut = verdict === 'changes-requested'
          ? 'rework-limit-reached'
          : (cleanEscalationReason ?? effectiveSkipReason ?? 'needs-host');
        Object.assign(current, {
          status: 'needs-host-prereview',
          block: null,
          review: {
            eventId: randomUUID(),
            key: randomUUID(),
            kind: 'host-pre',
            stageKind: 'pre',
            reason: reasonOut,
            previousEventId: eventId,
            previousVerdict: verdict,
            createdAt: now,
          },
        });
      }
      return { duplicate: false, run: current };
    }, now, { lifecycle: true });

    if (updated.duplicate) return { saved: true, duplicate: true };
    this.clearGateTimer(key);
    if (updated.run.status === 'ready' || updated.run.status === 'blocked') {
      await this.releaseRunPlacement(updated.run);
    }
    this.changes.emit(key);
    await this.operations.get(key)?.catch(() => {});
    if (updated.run.status === 'running') this.kick(key);
    return { saved: true, ...receiptOf(updated.run) };
  }

  async hostPrereview(owner, input) {
    const {
      runId, eventId, candidate, nodeId, taskId, key: reviewKey,
      decision, note, operatorSource = 'local-mcp', auditLabel = null,
    } = input ?? {};
    const { key, run } = await this.read(owner, runId);
    if (!['pass', 'changes-requested', 'block'].includes(decision)) {
      throw error('PREREVIEW_INVALID', 'host prereview decision must be pass, changes-requested, or block');
    }
    let cleanNote;
    try {
      cleanNote = boundedText(note, 2000);
    } catch {
      throw error('PREREVIEW_INVALID', 'host prereview requires a bounded non-empty note stating the decision basis');
    }
    const findings = parseFindings(input?.findings, { required: decision === 'changes-requested' });
    if (!findings) {
      throw error('PREREVIEW_INVALID', 'invalid structured findings for host prereview');
    }
    const cleanAuditLabel = optionalBoundedText(auditLabel ?? input?.source ?? operatorSource, 64) ?? operatorSource;
    const signature = executionIdentity(
      'host-pre', eventId, candidate, nodeId, taskId, reviewKey, decision, cleanNote, findings,
    );
    if ((run.reviewReceipts ?? []).includes(signature)) return { saved: true, duplicate: true };
    if (run.status !== 'needs-host-prereview' || run.review?.eventId !== eventId || run.review.key !== reviewKey
      || run.stages[run.index].nodeId !== nodeId || run.taskId !== taskId || run.candidate !== candidate) {
      throw error('PREREVIEW_STALE', 'host prereview does not match the active stage and candidate');
    }
    if (decision === 'changes-requested' && reworksUsedForStage(run, nodeId) >= 1) {
      throw error('REWORK_LIMIT_REACHED', 'automatic rework limit already reached for this stage; choose pass or block');
    }
    await this.engine.assertRunActive(owner, runId);
    // Verify the exact same candidate and registered passing checks are still intact on disk.
    if (typeof this.engine.verifyStageCandidate === 'function') {
      await this.engine.verifyStageCandidate(taskId, owner, candidate);
    } else {
      await this.engine.runReviewMaterial(taskId, owner, candidate);
    }
    const now = this.now();
    const expectedVersion = run.version ?? 1;
    const updated = await this.control.update((state) => {
      const current = state.runs[key];
      if (!current) throw error('NOT_FOUND', 'no such run');
      if ((current.reviewReceipts ?? []).includes(signature)) return { duplicate: true, run: current };
      this.engine.assertKnownRunActive(owner, runId);
      if (current.status !== 'needs-host-prereview' || current.review?.eventId !== eventId
        || (current.version ?? 1) !== expectedVersion) {
        throw error('PREREVIEW_STALE', 'host prereview event changed');
      }
      current.reviewReceipts = [...(current.reviewReceipts ?? []), signature];
      current.hostTakeoverReceipts = [
        ...(current.hostTakeoverReceipts ?? []),
        {
          eventId,
          nodeId,
          taskId,
          candidate,
          decision,
          note: cleanNote,
          operatorSource,
          auditLabel: cleanAuditLabel,
          decidedAt: now,
        },
      ];
      if (findings.length > 0) current.findings = findings;
      current.version = expectedVersion + 1;
      current.updatedAt = now;
      if (decision === 'pass') {
        Object.assign(current, this.afterPass(current, candidate));
      } else if (decision === 'changes-requested') {
        current.stageReworksUsed = { ...(current.stageReworksUsed ?? {}), [nodeId]: 1 };
        Object.assign(current, {
          status: 'running',
          review: null,
          attempt: 1,
          dispatchGeneration: 0,
          pendingDispatch: null,
          repairFrom: taskId,
          repairCandidate: candidate,
          repairPrompt: '\nIn-scope host prereview findings. Verify each and fix confirmed defects within the original scope.\n'
            + JSON.stringify(findings),
          taskId: null,
          candidate: null,
          block: null,
        });
      } else {
        Object.assign(current, {
          status: 'blocked',
          review: null,
          block: {
            code: 'JOB_RUN_HOST_BLOCKED',
            message: cleanNote,
            operatorSource,
            auditLabel: cleanAuditLabel,
          },
          endedAt: now,
        });
      }
      return { duplicate: false, run: current };
    }, now, { lifecycle: true });

    if (updated.duplicate) return { saved: true, duplicate: true };
    if (updated.run.status === 'ready' || updated.run.status === 'blocked') {
      await this.releaseRunPlacement(updated.run);
    }
    this.changes.emit(key);
    await this.operations.get(key)?.catch(() => {});
    if (updated.run.status === 'running') this.kick(key);
    return { saved: true, ...receiptOf(updated.run) };
  }

  isFinalConflictChild(run, record) {
    const context = record.placement?.conflictContext;
    return !!context?.parentTaskId && record.managedRun === true && run.status === 'ready'
      && (context.rootFinalTaskId ?? context.parentTaskId) === run.taskId;
  }

  async assertReviewAllowed(record) {
    if (!record?.runId) {
      if (record?.managedRun === true) {
        throw error('FINAL_REVIEW_REQUIRED', 'managed stage is missing run identity');
      }
      return;
    }
    const key = executionIdentity(record.connectionId, record.runId);
    const { run, retiredGuard } = await this.control.read((state) => ({
      run: state.runs[key] ?? null,
      retiredGuard: state.retiredRunGuards?.[key] ?? null,
    }));
    if (!run) {
      // Managed stage tasks fail closed when their run guardrail is missing or retired;
      // ordinary single tasks that merely carry a runId without belonging to a managed run remain unaffected.
      if (record.managedRun === true || belongsToRetiredGuard(retiredGuard, record)) {
        throw error('FINAL_REVIEW_REQUIRED', 'managed run guardrail is missing; cannot accept this stage');
      }
      return;
    }
    const isManagedTask = record.managedRun === true || belongsToManagedRun(run, record);
    if (!isManagedTask) return;
    await this.engine.assertRunActive(record.connectionId, record.runId);
    const isFinalConflictResume = this.isFinalConflictChild(run, record);
    if ((run.finalReviewRecordedAt || run.finalReviewPending) && (run.finalReviewTaskId ?? run.taskId) !== record.taskId) {
      throw error('FINAL_REVIEW_REQUIRED', 'another final candidate has already been accepted');
    }
    if (isFinalConflictResume) {
      const checks = normalizeVerificationPlan(run.stages[run.index].checks);
      if (run.index !== run.stages.length - 1 || !checks || record.managedRun !== true
        || record.placement.registeredPlanDigest !== executionIdentity(checks)
        || record.execution?.verification?.status !== 'passed'
        || record.execution.verification.snapshot !== record.diff?.candidate?.digest) {
        throw error('FINAL_REVIEW_REQUIRED', 'final conflict candidate must pass the registered final checks');
      }
      return checks;
    }
    if (run.status !== 'ready' || run.taskId !== record.taskId || run.candidate !== record.diff?.candidate?.digest) {
      throw error('FINAL_REVIEW_REQUIRED', 'this run has not reached final review for this candidate');
    }
    const decisionBlocking = this.engine.decisions?.blockingStatusForTask?.(record.taskId) ?? null;
    if (decisionBlocking?.blocked === true) {
      throw error('DECISION_BLOCKING', `cannot accept managed run while unresolved host decisions remain: ${decisionBlocking.reasons.join('; ')}`);
    }
    if (record?.scopeEvaluation?.blocking === true) {
      throw error('TASK_SCOPE_VIOLATION', `cannot accept managed run with taskScope violation (${record.scopeEvaluation.status})`);
    }
    return run?.stages?.[run.index]?.checks;
  }

  async noteFinalReviewTarget(record) {
    const key = executionIdentity(record.connectionId, record.runId);
    await this.control.update((state) => {
      const run = state.runs[key];
      if (!run || !this.isFinalConflictChild(run, record)) return;
      run.finalReviewTaskId = record.taskId;
      run.finalReviewCandidate = record.diff.candidate.digest;
      run.finalReviewPending = true;
    }, this.now(), { lifecycle: true });
  }

  async finalReviewRecorded(record, decision) {
    if (!record?.runId || !record?.connectionId) return;
    const key = executionIdentity(record.connectionId, record.runId);
    const now = this.now();
    await this.control.update((state) => {
      const run = state.runs[key];
      const matchesFinal = run && run.status === 'ready'
        && (run.taskId === record.taskId || this.isFinalConflictChild(run, record));
      if (!matchesFinal) return;
      run.finalReviewTaskId = record.taskId;
      run.finalReviewCandidate = record.diff?.candidate?.digest ?? run.candidate;
      delete run.finalReviewPending;
      run.finalReviewDecision = decision;
      if (decision === 'accepted') {
        run.finalReviewRecordedAt ??= now;
      }
      run.updatedAt = now;
    }, now, { lifecycle: true });
  }

  async hostVerificationFinished(record, status) {
    if (!record.runId || (status !== 'passed' && status !== 'failed')) return;
    const key = executionIdentity(record.connectionId, record.runId);
    await this.operations.get(key)?.catch(() => {});
    const run = await this.control.read((state) => state.runs[key]);
    if (run?.status !== 'needs-verification' || run.taskId !== record.taskId) return;
    if (record.diff?.candidate?.digest && run.candidate && record.diff.candidate.digest !== run.candidate) return;
    const now = this.now();
    const updated = await this.control.update((state) => {
      const current = state.runs[key];
      if (current?.status !== 'needs-verification' || current.taskId !== record.taskId) return null;
      try {
        this.engine.assertKnownRunActive(current.owner, current.runId);
      } catch (cause) {
        if (cause?.code === 'JOB_RUN_PAUSED') return null;
        throw cause;
      }
      current.status = 'running';
      current.version = (current.version ?? 1) + 1;
      current.updatedAt = now;
      return current;
    }, now, { lifecycle: true });
    if (!updated) return;
    this.changes.emit(key);
    this.kick(key);
  }
}
