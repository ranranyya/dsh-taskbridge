// Pure, zero-side-effect protocol rules and shared constants (X4 / X5 / X6).
//
// Imported by L3 protocol clients (MCP, wait, control, HTTP) AND L4 runtime/storage
// modules without creating cycles, reverse dependencies, or pulling heavy execution,
// Git, or storage implementations into CLI clients.

// ---- Decision protocol validation ------------------------------------------

export const OFFLINE_RESOLVE_ACTIONS = Object.freeze([
  'record_decision',
  'stop_for_redispatch',
  'terminate',
  'mark_non_blocking',
  'link_followup',
]);

export const DECISION_NOTE_MAX_CHARS = 4_000;
export const DECISION_RESIDUAL_RISK_MAX_CHARS = 1_000;

const DECISION_ACTION_ALLOWED = Object.freeze({
  list: Object.freeze(['action', 'taskId', 'includeClosed']),
  get: Object.freeze(['action', 'taskId', 'decisionId']),
  resolve: Object.freeze([
    'action', 'taskId', 'decisionId', 'revision', 'resolution',
    'note', 'nonBlockingReason', 'residualRisk', 'idempotencyKey', 'followUpTaskId', 'keepOffline',
  ]),
});

const DECISION_ALL_FIELDS = Object.freeze([
  'action', 'taskId', 'decisionId', 'revision', 'resolution',
  'note', 'nonBlockingReason', 'residualRisk', 'idempotencyKey', 'followUpTaskId', 'includeClosed', 'keepOffline',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Single pure protocol validator shared by MCP `delegate_decision`, HTTP `POST /decisions`,
 * and `DecisionStore`.
 */
export function validateDecisionProtocolInput(input) {
  const fail = (kind, field, message) => ({ ok: false, kind, ...(field ? { field } : {}), message });
  const checkStr = (val, field, { required = false, max = 128, nonEmpty = true, msg = null } = {}) => {
    if (val === undefined) return required ? fail('required', field, msg ?? `${field} is required`) : null;
    if (typeof val !== 'string' || (nonEmpty && val.trim() === '')) {
      return fail(required ? 'required' : 'invalid_value', field, msg ?? `${field} must be a non-empty string`);
    }
    if (val.length > max) return fail('range', field, `${field} must be at most ${max} characters`);
    return null;
  };
  if (!isPlainObject(input)) return fail('invalid_value', null, 'decision payload must be an object');
  for (const key of Object.keys(input)) {
    if (!DECISION_ALL_FIELDS.includes(key)) return fail('unknown_field', key, `unknown decision field ${JSON.stringify(key)}`);
  }
  const action = typeof input.action === 'string' ? input.action.trim() : '';
  const allowed = DECISION_ACTION_ALLOWED[action];
  if (!allowed) return fail('invalid_action', 'action', 'action must be one of "list", "get", or "resolve"');
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      return fail('disallowed_field', key, `decision action "${action}" does not accept field ${JSON.stringify(key)}`);
    }
  }
  if (action === 'list') {
    const err = checkStr(input.taskId, 'taskId');
    if (err) return err;
    if (input.includeClosed !== undefined && typeof input.includeClosed !== 'boolean') {
      return fail('invalid_value', 'includeClosed', 'includeClosed must be a boolean');
    }
    return {
      ok: true,
      normalized: {
        action: 'list',
        ...(typeof input.taskId === 'string' ? { taskId: input.taskId.trim() } : {}),
        includeClosed: input.includeClosed === true,
      },
    };
  }
  if (action === 'get') {
    const err = checkStr(input.taskId, 'taskId', {
      required: true,
      msg: 'taskId is required for decision get (decisionId alone cannot locate a task)',
    }) ?? checkStr(input.decisionId, 'decisionId');
    if (err) return err;
    return {
      ok: true,
      normalized: {
        action: 'get',
        taskId: input.taskId.trim(),
        ...(typeof input.decisionId === 'string' ? { decisionId: input.decisionId.trim() } : {}),
      },
    };
  }

  const resolution = typeof input.resolution === 'string' ? input.resolution.trim() : '';
  const baseErr = checkStr(input.taskId, 'taskId', { required: true, msg: 'taskId is required for decision resolve' })
    ?? checkStr(input.decisionId, 'decisionId', { required: true, msg: 'decisionId is required for decision resolve' });
  if (baseErr) return baseErr;
  if (!OFFLINE_RESOLVE_ACTIONS.includes(resolution)) {
    return fail(resolution === '' ? 'required' : 'invalid_value', 'resolution',
      `resolution must be one of ${OFFLINE_RESOLVE_ACTIONS.join(', ')} for decision resolve`);
  }
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1)) {
    return fail('invalid_value', 'revision', 'revision must be a positive integer');
  }
  const fieldErr = checkStr(input.note, 'note', { max: DECISION_NOTE_MAX_CHARS, nonEmpty: false })
    ?? checkStr(input.nonBlockingReason, 'nonBlockingReason', { max: DECISION_NOTE_MAX_CHARS, nonEmpty: false })
    ?? checkStr(input.idempotencyKey, 'idempotencyKey')
    ?? checkStr(input.followUpTaskId, 'followUpTaskId', {
      required: resolution === 'link_followup',
      msg: 'link_followup requires followUpTaskId',
    });
  if (fieldErr) return fieldErr;
  if (input.residualRisk !== undefined) {
    if (resolution !== 'mark_non_blocking') {
      return fail('disallowed_field', 'residualRisk',
        `residualRisk is only accepted when resolution is "mark_non_blocking" (got "${resolution}")`);
    }
    const riskErr = checkStr(input.residualRisk, 'residualRisk', { max: DECISION_RESIDUAL_RISK_MAX_CHARS });
    if (riskErr) return riskErr;
  }
  if (resolution === 'mark_non_blocking') {
    const hasReason = (typeof input.nonBlockingReason === 'string' && input.nonBlockingReason.trim() !== '')
      || (typeof input.note === 'string' && input.note.trim() !== '');
    if (!hasReason) return fail('required', 'nonBlockingReason', 'mark_non_blocking requires note or nonBlockingReason');
  }
  if (input.keepOffline !== undefined && typeof input.keepOffline !== 'boolean') {
    return fail('invalid_value', 'keepOffline', 'keepOffline must be a boolean');
  }
  return {
    ok: true,
    normalized: {
      action: 'resolve',
      taskId: input.taskId.trim(),
      decisionId: input.decisionId.trim(),
      resolution,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.nonBlockingReason !== undefined ? { nonBlockingReason: input.nonBlockingReason } : {}),
      ...(input.residualRisk !== undefined ? { residualRisk: input.residualRisk.trim() } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey.trim() } : {}),
      ...(input.followUpTaskId !== undefined ? { followUpTaskId: input.followUpTaskId.trim() } : {}),
      keepOffline: input.keepOffline === true,
    },
  };
}

// ---- Question protocol bounds & answerability ------------------------------

export const QUESTION_BOUNDS = Object.freeze({
  questions: 24,
  options: 24,
  questionChars: 2_000,
  detailChars: 8_000,
  headerChars: 200,
  optionLabelChars: 400,
  optionDescriptionChars: 1_000,
  customChars: 4_000,
  idChars: 200,
  wireChars: 12_000,
});

export function isQuestionAnswerable(question) {
  if (question === null || typeof question !== 'object') return false;
  if (!Array.isArray(question.questions) && question.pending !== undefined) return isQuestionAnswerable(question.pending);
  if (question.questionsOmitted === true) return false;
  if (question.state !== undefined && question.state !== 'pending') return false;
  return Array.isArray(question.questions) && question.questions.length > 0;
}

// ---- Patch path normalization ----------------------------------------------

export const MAX_PATCH_PATHS = 20;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

export function normalizePatchPaths(rawPaths, createError = null) {
  const fail = (message) => {
    if (typeof createError === 'function') return createError('PATCH_PATHS_INVALID', message);
    return Object.assign(new Error(message), { code: 'PATCH_PATHS_INVALID' });
  };
  if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_PATCH_PATHS) {
    throw fail(`patchPaths must be a non-empty array of at most ${MAX_PATCH_PATHS} repo-relative file paths`);
  }
  const normalized = new Set();
  for (const item of rawPaths) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 512 || CONTROL_CHAR_RE.test(item)) {
      throw fail('patchPaths entries must be non-empty repo-relative strings');
    }
    const slashed = item.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
    if (slashed === '' || slashed.startsWith('/') || /^[A-Za-z]:/u.test(slashed)) {
      throw fail('patchPaths entries must be relative to the repository root');
    }
    const segments = slashed.split('/');
    if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
      throw fail('patchPaths entries must not contain empty, ".", or ".." segments');
    }
    normalized.add(slashed);
  }
  return [...normalized].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ---- Wait & observation shared constants -----------------------------------

export const OBSERVE_WAIT_MS = 25_000;
export const DEFAULT_WAIT_SECONDS = 3_600;
export const DEFAULT_WAIT_SECONDS_ENV_VAR = 'DSH_DELEGATE_DEFAULT_WAIT_SECONDS';
export const MAX_WAIT_SECONDS = 3_600;
export const MIN_WAIT_SECONDS = 1;

export const ACTIONABLE_REASONS = Object.freeze([
  'attention', 'question', 'needs-verification', 'ready', 'failed', 'cancelled', 'interrupted',
]);

export const WAIT_LIMIT_REASON = 'wait-limit';

export const CHECKPOINTS = Object.freeze({
  progress: 'progress',
  stall: 'stall',
  failure: 'failure',
});

// ---- Unified delivery/lifecycle minimal-fact projection (S5 / V08) ---------

function pickDefined(obj, keys) {
  if (!isPlainObject(obj)) return undefined;
  const out = {};
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Compact `hostAcceptance` for budget-constrained channels (`wait`, compact/fallback `result`).
 * Always keeps decision identity, acceptance time, length metadata, and verification exception.
 */
export function compactHostAcceptance(acceptance) {
  if (!isPlainObject(acceptance)) return undefined;
  const noteChars = Number.isFinite(acceptance.noteChars)
    ? acceptance.noteChars
    : (typeof acceptance.note === 'string' ? Array.from(acceptance.note).length : 0);
  const summaryChars = Number.isFinite(acceptance.completionSummaryChars)
    ? acceptance.completionSummaryChars
    : (typeof acceptance.completionSummary === 'string' ? Array.from(acceptance.completionSummary).length : 0);
  return {
    accepted: acceptance.accepted === true,
    state: acceptance.state ?? null,
    acceptedAt: acceptance.acceptedAt ?? null,
    by: acceptance.by ?? null,
    noteChars,
    noteOmitted: true,
    ...(summaryChars > 0 ? { completionSummaryChars: summaryChars, completionSummaryOmitted: true } : {}),
    ...(acceptance.boundaryViolationAcknowledged === true ? { boundaryViolationAcknowledged: true } : {}),
    ...(isPlainObject(acceptance.verificationException) ? { verificationException: acceptance.verificationException } : {}),
  };
}

/**
 * Compact `placement` promotion and candidate binding facts that must survive budget fallback.
 */
export function compactPlacementEssential(placement) {
  if (!isPlainObject(placement)) return undefined;
  const out = {};
  for (const key of ['mode', 'candidateCommit', 'candidateDigest', 'slotId', 'slotGeneration']) {
    if (placement[key] !== undefined && placement[key] !== null) out[key] = placement[key];
  }
  if (isPlainObject(placement.promotion)) {
    const p = placement.promotion;
    const promo = pickDefined(p, [
      'state', 'intent', 'applied', 'mode', 'baseHead', 'mergedCommit', 'errorCode', 'conflictCount',
    ]) ?? {};
    if (Array.isArray(p.conflictFiles) && p.conflictFiles.length > 0) {
      promo.conflictFilesCount = p.conflictFiles.length;
    }
    if (Object.keys(promo).length > 0) out.promotion = promo;
  }
  if (Array.isArray(placement.boundaryViolations) && placement.boundaryViolations.length > 0) {
    out.boundaryViolationsCount = placement.boundaryViolations.length;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Shared inviolable lifecycle & delivery facts across `result` (full/compact/fallback) and `wait`.
 * Guarantees stop-proof, cleanupSettled (both true and false), recovery, verificationConclusion,
 * promotion state, and decision-blocking facts are never dropped under prose budget pressure.
 */
export function pickEssentialDeliveryFacts(task, { includeDelivery = true } = {}) {
  if (!isPlainObject(task)) return {};
  const out = {};
  if (typeof task.nativeStopped === 'boolean') out.nativeStopped = task.nativeStopped;
  if (typeof task.cleanupSettled === 'boolean') out.cleanupSettled = task.cleanupSettled;
  if (typeof task.stopConfirmedAt === 'number') out.stopConfirmedAt = task.stopConfirmedAt;
  if (task.stopUnconfirmed === true) out.stopUnconfirmed = true;
  if (task.cleanupPersistenceFailed === true) out.cleanupPersistenceFailed = true;
  if (isPlainObject(task.cleanupError)) {
    out.cleanupError = {
      code: typeof task.cleanupError.code === 'string' ? task.cleanupError.code : null,
      ...(typeof task.cleanupError.message === 'string' ? { message: task.cleanupError.message.slice(0, 240) } : {}),
    };
  }
  if (isPlainObject(task.recovery) && typeof task.recovery.recoveryAction === 'string') {
    out.recovery = {
      recoveryAction: task.recovery.recoveryAction,
      ...(typeof task.recovery.resumable === 'boolean' ? { resumable: task.recovery.resumable } : {}),
      ...(typeof task.recovery.reason === 'string' ? { reason: task.recovery.reason } : {}),
    };
  }
  if (!includeDelivery) return out;

  if (typeof task.verificationConclusion === 'string' && task.verificationConclusion !== '') {
    out.verificationConclusion = task.verificationConclusion;
  }
  const placement = compactPlacementEssential(task.placement);
  if (placement) out.placement = placement;
  if (isPlainObject(task.decisions)) {
    const d = pickDefined(task.decisions, ['blocked', 'corrupted', 'openCount', 'unknownCount', 'totalCount']) ?? {};
    const active = pickDefined(task.decisions.active, ['decisionId', 'revision', 'status']);
    if (active) d.active = active;
    if (Object.keys(d).length > 0) out.decisions = d;
  }
  return out;
}
