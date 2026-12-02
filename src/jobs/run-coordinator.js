import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { diagnostic, redactText } from '../config/redact.js';
import { normalizeVerificationPlan } from '../runtime/verification.js';
import { resolveWorkspacePath } from '../workspace/locks.js';
import { recordedDirectoryIs } from './continuation-identity.js';
import { executionIdentity, validExecutionId } from './execution-control.js';
import { JobError } from './engine.js';

const ACTIONABLE = new Set(['ready', 'blocked', 'paused', 'needs-prereview', 'needs-verification']);
const TASK_EVENTS = new Set(['permission', 'question', 'attention']);
const error = (code, message) => new JobError(`JOB_RUN_${code}`, message);
const nodeMatches = (node, workspace) => node && recordedDirectoryIs(
  { path: node.sourcePath, digest: node.sourcePathDigest }, workspace,
);

function boundedText(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw error('INVALID', 'run text is missing or exceeds the allowed length');
  }
  return redactText(value.trim());
}

function receiptOf(run) {
  return {
    runId: run.runId, reason: run.status, taskId: run.taskId, stage: run.index + 1,
    actionable: ACTIONABLE.has(run.status), terminal: run.status === 'ready' || run.status === 'blocked',
    stageCount: run.stages.length, ...(run.candidate ? { candidate: run.candidate } : {}),
    ...(run.block ? { block: run.block } : {}),
    ...(run.review ? { prereview: { eventId: run.review.eventId, nodeId: run.stages[run.index].nodeId,
      kind: run.review.kind, candidate: run.candidate, taskId: run.taskId } } : {}),
    ...(run.findings ? { findings: run.findings } : {}),
  };
}

export class RunCoordinator {
  constructor({ engine, plans, executionControl, logger }) {
    this.engine = engine;
    this.plans = plans;
    this.control = executionControl;
    this.logger = logger;
    this.operations = new Map();
    this.changes = new EventEmitter();
    this.changes.setMaxListeners(0);
    this.shutdown = new AbortController();
  }

  async start(owner, input) {
    const { runId, planId, stages, integrationChecks, flash = false } = input ?? {};
    if (!validExecutionId(runId) || !validExecutionId(planId) || typeof flash !== 'boolean'
      || !Array.isArray(stages) || stages.length < 2 || stages.length > 12
      || !Array.isArray(integrationChecks) || this.engine.authorizationMode !== 'switch') {
      throw error('INVALID', 'a run needs a run id, one local plan, two to twelve stages and integration checks');
    }
    if (!this.engine.posture().authorized) throw error('UNAUTHORIZED', 'local delegation is disabled');
    const workspace = await resolveWorkspacePath(input.workspacePath);
    const plan = await this.plans.get(planId, owner);
    if (!nodeMatches(plan, workspace)) throw error('PLAN_INVALID', 'the plan does not belong to this SOURCE');
    const seen = new Set();
    const packets = [];
    for (const [index, stage] of stages.entries()) {
      const node = await this.plans.get(stage?.nodeId, owner);
      if (!nodeMatches(node, workspace) || node.parentNodeId !== planId || seen.has(node.nodeId)
        || !Array.isArray(stage.verificationPlan) || !stage.verificationPlan.length
        || (stage.prereview !== undefined && (stage.prereview !== true || !flash || index === stages.length - 1))) {
        throw error('PLAN_INVALID', 'each stage must be a distinct child of the one SOURCE plan with checks');
      }
      seen.add(node.nodeId);
      let checks;
      try {
        normalizeVerificationPlan(integrationChecks);
        checks = normalizeVerificationPlan([...stage.verificationPlan, ...(index === stages.length - 1 ? integrationChecks : [])]);
      } catch (cause) {
        throw error('INVALID', cause.message);
      }
      packets.push({ nodeId: node.nodeId, title: node.title, prompt: boundedText(stage.prompt, 12_000),
        checks, prereview: stage.prereview === true });
    }
    await this.engine.assertRunActive(owner, runId);
    const key = executionIdentity(owner, runId);
    const identity = executionIdentity(planId, workspace, packets, flash);
    const run = await this.control.update((state) => {
      const previous = state.runs[key];
      if (previous && previous.identity !== identity) throw error('CONFLICT', 'runId already belongs to different work');
      return previous ?? (state.runs[key] = { owner, runId, planId, identity, workspace, stages: packets, flash,
        status: 'running', index: 0, taskId: null, candidate: null, parentTaskId: null, attempt: 0, completed: [] });
    });
    this.kick(key);
    return receiptOf(run);
  }

  async recover() {
    const keys = await this.control.read((state) => Object.keys(state.runs));
    for (const key of keys) this.kick(key);
  }

  dispose() {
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
      try {
        await this.engine.assertRunActive(run.owner, run.runId);
        const stage = run.stages[run.index];
        if (!run.taskId) {
          const submitted = await this.engine.start({
            runId: run.runId, requestId: executionIdentity(run.runId, stage.nodeId, run.attempt),
            workspacePath: run.workspace, title: stage.title, prompt: stage.prompt + (run.repairPrompt ?? ''),
            planNodeId: stage.nodeId, verificationPlan: stage.checks, overrides: { isolation: 'worktree' },
            ...(run.repairFrom ? { continueFromTaskId: run.repairFrom }
              : run.parentTaskId ? { reuseWorktreeFromTaskId: run.parentTaskId, verifiedParent: true } : {}),
          });
          run = await this.save(key, { taskId: submitted.taskId });
        }
        const stored = await this.engine.runTaskResult(run.taskId, run.owner);
        await this.engine.assertRunActive(run.owner, run.runId);
        if (this.shutdown.signal.aborted) return;
        const candidate = stored?.diff?.candidate?.digest;
        const checks = stored?.execution?.verification;
        if (stored?.state === 'awaiting-host-verification' && checks?.hostVerification
          && candidate && checks.snapshot === candidate) {
          if (run.status !== 'needs-verification') await this.save(key, { status: 'needs-verification', candidate });
          return;
        }
        if (stored?.state !== 'awaiting-host-review' || checks?.status !== 'passed' || !candidate || checks.snapshot !== candidate) {
          throw error('VERIFICATION_UNCONFIRMED', stored?.error?.code ?? stored?.phase ?? 'verified delivery missing');
        }
        const last = run.index === run.stages.length - 1;
        if (stage.prereview || (last && run.flash)) {
          await this.save(key, { status: 'needs-prereview', candidate, block: null,
            review: { eventId: randomUUID(), key: randomUUID(), kind: last ? 'final' : 'pre' } });
          return;
        }
        run = await this.save(key, this.afterPass(run, candidate));
      } catch (cause) {
        if (this.shutdown.signal.aborted) return;
        await this.save(key, { status: cause?.code === 'JOB_RUN_PAUSED' ? 'paused' : 'blocked',
          block: { code: cause?.code ?? 'JOB_RUN_FAILED', message: diagnostic(cause?.message, 220) } });
        return;
      }
    }
  }

  afterPass(run, candidate) {
    const completed = [...run.completed, { nodeId: run.stages[run.index].nodeId, taskId: run.taskId, candidate }];
    if (run.index === run.stages.length - 1) return { status: 'ready', candidate, completed, review: null, block: null };
    return { status: 'running', index: run.index + 1, parentTaskId: run.taskId, taskId: null, candidate: null, review: null,
      attempt: 0, repairFrom: null, repairPrompt: null, block: null, completed };
  }

  async save(key, patch) {
    const result = await this.control.update((state) => {
      const run = state.runs[key];
      if (['ready', 'running', 'needs-prereview', 'needs-verification'].includes(patch.status)) {
        this.engine.assertKnownRunActive(run.owner, run.runId);
      }
      return Object.assign(run, patch);
    });
    this.changes.emit(key);
    return result;
  }

  async read(owner, runId) {
    if (!validExecutionId(runId)) throw error('INVALID', 'valid runId is required');
    const key = executionIdentity(owner, runId);
    const run = await this.control.read((state) => state.runs[key]);
    if (!run) throw error('NOT_FOUND', 'no such run');
    return { key, run };
  }

  async observe(owner, { runId, ackFailureEventId }, waitMs, signal) {
    const deadline = Date.now() + waitMs;
    const { key } = await this.read(owner, runId);
    while (!signal?.aborted && !this.shutdown.signal.aborted) {
      const { run } = await this.read(owner, runId);
      try {
        await this.engine.assertRunActive(owner, runId);
      } catch (cause) {
        if (cause?.code === 'JOB_RUN_PAUSED') return { ...receiptOf(run), reason: 'paused' };
        throw cause;
      }
      if (ACTIONABLE.has(run.status)) return receiptOf(run);
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      this.kick(key);
      if (run.taskId) {
        try {
          const observation = await this.engine.observeTask(run.taskId, { connectionId: owner,
            waitMs: remaining, signal, progressAware: true, ackFailureEventId });
          if (TASK_EVENTS.has(observation.reason)) {
            const { task, reason, permission, question, failure, failureAck, checkpoint, progress } = observation;
            return { ...receiptOf(run), reason, actionable: true, task, permission, question, failure, failureAck, checkpoint, progress };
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
    return { runId, reason: signal?.aborted ? 'interrupted' : 'heartbeat', taskId: null };
  }

  async material(owner, runId, eventId) {
    const { run } = await this.read(owner, runId);
    await this.engine.assertRunActive(owner, runId);
    if (run.status !== 'needs-prereview' || run.review.eventId !== eventId) throw error('PREREVIEW_STALE', 'review event expired');
    const material = await this.engine.runReviewMaterial(run.taskId, owner, run.candidate);
    return { ...material, ...receiptOf(run).prereview, key: run.review.key };
  }

  async prereview(owner, input) {
    const { runId, eventId, candidate, nodeId, taskId, key: reviewKey, verdict } = input ?? {};
    const { key, run } = await this.read(owner, runId);
    const findings = Array.isArray(input.findings) && input.findings.length <= 6
      ? input.findings.map((finding) => ({ location: boundedText(finding?.location, 160),
        condition: boundedText(finding?.condition, 300), check: boundedText(finding?.check, 220) })) : null;
    if (!findings || !['pass', 'changes-requested', 'needs-host'].includes(verdict)
      || (verdict === 'changes-requested' && !findings.length)) throw error('PREREVIEW_INVALID', 'invalid structured review');
    const signature = executionIdentity(eventId, candidate, nodeId, taskId, reviewKey, verdict, findings);
    if ((run.reviewReceipts ?? []).includes(signature)) return { saved: true, duplicate: true };
    if (run.status !== 'needs-prereview' || run.review.eventId !== eventId || run.review.key !== reviewKey
      || run.stages[run.index].nodeId !== nodeId || run.taskId !== taskId || run.candidate !== candidate) {
      throw error('PREREVIEW_STALE', 'review does not match the active stage and candidate');
    }
    await this.engine.assertRunActive(owner, runId);
    const material = await this.engine.runReviewMaterial(taskId, owner, candidate);
    if (verdict === 'pass' && (material.withheld || material.truncated) && run.review.kind === 'pre') {
      throw error('PREREVIEW_INCOMPLETE', 'required prereview material is incomplete');
    }
    await this.control.update((state) => {
      const current = state.runs[key];
      if ((current.reviewReceipts ?? []).includes(signature)) return;
      this.engine.assertKnownRunActive(owner, runId);
      if (current.review?.eventId !== eventId) throw error('PREREVIEW_STALE', 'review event changed');
      current.reviewReceipts = [...(current.reviewReceipts ?? []), signature];
      current.findings = findings;
      if (run.review.kind === 'final' || verdict === 'pass') {
        Object.assign(current, this.afterPass(run, candidate));
      } else if (verdict === 'changes-requested' && run.attempt === 0) {
        Object.assign(current, { status: 'running', review: null, attempt: 1, repairFrom: taskId,
          repairPrompt: '\nIn-scope prereview findings. Verify each and fix confirmed defects within the original scope.\n'
            + JSON.stringify(findings), taskId: null, candidate: null });
      } else {
        Object.assign(current, { status: 'blocked', block: { code: 'JOB_RUN_PREREVIEW_NEEDS_HOST' } });
      }
    });
    this.changes.emit(key);
    await this.operations.get(key);
    this.kick(key);
    return { saved: true };
  }

  async assertReviewAllowed(record) {
    if (!record.runId) return;
    const key = executionIdentity(record.connectionId, record.runId);
    const run = await this.control.read((state) => state.runs[key]);
    if (run) await this.engine.assertRunActive(record.connectionId, record.runId);
    if (run && (run.status !== 'ready' || run.taskId !== record.taskId || run.candidate !== record.diff?.candidate?.digest)) {
      throw error('FINAL_REVIEW_REQUIRED', 'this run has not reached final review for this candidate');
    }
  }

  async hostVerificationFinished(record, status) {
    if (!record.runId || (status !== 'passed' && status !== 'failed')) return;
    const key = executionIdentity(record.connectionId, record.runId);
    await this.operations.get(key);
    const run = await this.control.read((state) => state.runs[key]);
    if (run?.status !== 'needs-verification' || run.taskId !== record.taskId) return;
    await this.control.update((state) => {
      const current = state.runs[key];
      if (current?.status === 'needs-verification' && current.taskId === record.taskId) current.status = 'running';
    });
    this.changes.emit(key);
    this.kick(key);
  }
}
