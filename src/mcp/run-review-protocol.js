import { redactText } from '../config/redact.js';
import { normalizeVerificationPlan } from '../runtime/verification.js';

export const LEGACY_POLICY_VERSION = 1;
export const REVIEW_POLICY_VERSION = 2;
export const FINAL_MODES = Object.freeze(['off', 'advisory']);
export const ACCEPTANCE_CRITERIA_MAX = 8;
export const ACCEPTANCE_CRITERION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u;
export const ACCEPTANCE_CRITERION_TEXT_MAX_CP = 240;
export const FINDING_MAX_ITEMS = 6;
export const SUGGESTION_MAX_ITEMS = 6;
export const LOCATION_MAX_CP = 160;
export const CONDITION_MAX_CP = 300;
export const CHECK_MAX_CP = 220;
export const SUGGESTION_TEXT_MAX_CP = 240;
export const EXECUTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;

export const VERIFICATION_CHECK_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    argv: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
    cwd: Object.freeze({ type: 'string' }),
    minPassed: Object.freeze({ type: 'integer' }),
    maxSkipped: Object.freeze({ type: 'integer' }),
    timeoutSeconds: Object.freeze({ type: 'integer' }),
    inputs: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
    unrelatedPaths: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
  }),
  required: Object.freeze(['argv']),
  additionalProperties: false,
});

export const ACCEPTANCE_CRITERION_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    id: Object.freeze({ type: 'string' }),
    text: Object.freeze({ type: 'string' }),
  }),
  required: Object.freeze(['id', 'text']),
  additionalProperties: false,
});

export const REVIEW_POLICY_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    final: Object.freeze({ type: 'string', enum: FINAL_MODES }),
    reviewerReadyId: Object.freeze({ type: 'string' }),
  }),
  additionalProperties: false,
});

export const START_RUN_SCHEMA = Object.freeze({
  type: 'object',
  description: 'Managed run for start-run.',
  properties: Object.freeze({
    runId: Object.freeze({ type: 'string' }),
    planId: Object.freeze({ type: 'string' }),
    workspacePath: Object.freeze({ type: 'string' }),
    checkoutConfirmation: Object.freeze({ type: 'string' }),
    flash: Object.freeze({ type: 'boolean' }),
    reviewPolicy: REVIEW_POLICY_SCHEMA,
    stages: Object.freeze({
      type: 'array',
      minItems: 2,
      maxItems: 12,
      items: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          nodeId: Object.freeze({ type: 'string' }),
          prompt: Object.freeze({ type: 'string' }),
          verificationPlan: Object.freeze({ type: 'array', minItems: 1, maxItems: 5, items: VERIFICATION_CHECK_SCHEMA }),
          prereview: Object.freeze({ type: 'boolean' }),
          acceptanceCriteria: Object.freeze({ type: 'array', minItems: 1, maxItems: ACCEPTANCE_CRITERIA_MAX, items: ACCEPTANCE_CRITERION_SCHEMA }),
        }),
        required: Object.freeze(['nodeId', 'prompt', 'verificationPlan']),
        additionalProperties: false,
      }),
    }),
    integrationChecks: Object.freeze({ type: 'array', minItems: 1, maxItems: 5, items: VERIFICATION_CHECK_SCHEMA }),
  }),
  required: Object.freeze(['runId', 'planId', 'workspacePath', 'stages', 'integrationChecks']),
  additionalProperties: false,
});

export function codePointLength(text) {
  return Array.from(text).length;
}

export function boundedTextStrict(value, limit, errorFactory, fieldName = 'text') {
  if (typeof value !== 'string') {
    throw errorFactory('TYPE', `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw errorFactory('REQUIRED', `${fieldName} must not be empty`);
  }
  if (codePointLength(trimmed) > limit) {
    throw errorFactory('RANGE', `${fieldName} must be at most ${limit} Unicode code points`);
  }
  const redacted = redactText(trimmed);
  if (codePointLength(redacted) > limit) {
    throw errorFactory('RANGE', `${fieldName} exceeds ${limit} Unicode code points after redaction`);
  }
  return redacted;
}

const RUN_ALLOWED_KEYS = new Set([
  'runId', 'planId', 'workspacePath', 'stages', 'integrationChecks', 'flash', 'reviewPolicy', 'checkoutConfirmation',
]);
const REVIEW_POLICY_ALLOWED_KEYS = new Set(['final', 'reviewerReadyId']);
const STAGE_ALLOWED_KEYS = new Set(['nodeId', 'prompt', 'verificationPlan', 'prereview', 'acceptanceCriteria']);
const CRITERION_ALLOWED_KEYS = new Set(['id', 'text']);

export function normalizeAcceptanceCriteria(raw, { required = false, errorFactory, fieldPrefix = 'acceptanceCriteria' }) {
  if (raw === undefined) {
    if (required) {
      throw errorFactory('INVALID', `${fieldPrefix} is required with 1..${ACCEPTANCE_CRITERIA_MAX} items`);
    }
    return [];
  }
  if (!Array.isArray(raw)) {
    throw errorFactory('TYPE', `${fieldPrefix} must be an array`);
  }
  if (raw.length === 0 || raw.length > ACCEPTANCE_CRITERIA_MAX) {
    throw errorFactory('RANGE', `${fieldPrefix} must contain 1..${ACCEPTANCE_CRITERIA_MAX} items`);
  }
  const seenIds = new Set();
  return raw.map((item, idx) => {
    const where = `${fieldPrefix}[${idx}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw errorFactory('TYPE', `${where} must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (!CRITERION_ALLOWED_KEYS.has(key)) {
        throw errorFactory('UNKNOWN', `${where} does not accept field ${JSON.stringify(key)}`);
      }
    }
    if (typeof item.id !== 'string' || !ACCEPTANCE_CRITERION_ID_RE.test(item.id)) {
      throw errorFactory('INVALID', `${where}.id must match [A-Za-z0-9][A-Za-z0-9._-]{0,31}`);
    }
    if (seenIds.has(item.id)) {
      throw errorFactory('INVALID', `${where}.id ${JSON.stringify(item.id)} is duplicated within the stage`);
    }
    seenIds.add(item.id);
    const text = boundedTextStrict(item.text, ACCEPTANCE_CRITERION_TEXT_MAX_CP, errorFactory, `${where}.text`);
    return { id: item.id, text };
  });
}

/**
 * Validate and normalize a `start-run` input object.
 * Used identically by L3 MCP validation and L4 RunCoordinator admission.
 * @param {unknown} input - raw `run` payload.
 * @param {{ errorFactory: (kind: string, message: string, details?: object) => Error }} options - error adapter.
 */
export function normalizeStartRunInput(input, { errorFactory }) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw errorFactory('TYPE', 'run must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!RUN_ALLOWED_KEYS.has(key)) {
      throw errorFactory('UNKNOWN', `run does not accept argument ${JSON.stringify(key)}`);
    }
  }
  const { runId, planId, workspacePath, stages, integrationChecks } = input;
  if (input.checkoutConfirmation !== undefined && (typeof input.checkoutConfirmation !== 'string'
    || !/^[a-f0-9]{64}$/u.test(input.checkoutConfirmation))) throw errorFactory('INVALID', 'Invalid checkout confirmation');
  if (typeof runId !== 'string' || !EXECUTION_ID_RE.test(runId)) {
    throw errorFactory('INVALID', 'runId must be a valid bounded execution identifier');
  }
  if (typeof planId !== 'string' || !EXECUTION_ID_RE.test(planId)) {
    throw errorFactory('INVALID', 'planId must be a valid bounded execution identifier');
  }
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '' || workspacePath.length > 4096) {
    throw errorFactory('REQUIRED', 'workspacePath must be a non-empty bounded path');
  }

  const hasFlash = Object.hasOwn(input, 'flash') && input.flash !== undefined;
  const hasReviewPolicy = Object.hasOwn(input, 'reviewPolicy') && input.reviewPolicy !== undefined;
  if (hasFlash && hasReviewPolicy) {
    throw errorFactory('INVALID', 'cannot mix legacy flash flag with reviewPolicy; choose one configuration mode', {
      reason: 'mixed-policy-config',
    });
  }

  let policyVersion;
  let flash;
  let reviewPolicy = null;
  let finalMode;
  let reviewerReadyId = null;

  if (hasReviewPolicy) {
    if (input.reviewPolicy === null || typeof input.reviewPolicy !== 'object' || Array.isArray(input.reviewPolicy)) {
      throw errorFactory('TYPE', 'reviewPolicy must be an object');
    }
    for (const key of Object.keys(input.reviewPolicy)) {
      if (!REVIEW_POLICY_ALLOWED_KEYS.has(key)) {
        throw errorFactory('UNKNOWN', `reviewPolicy does not accept field ${JSON.stringify(key)}`);
      }
    }
    const rawFinal = input.reviewPolicy.final;
    if (rawFinal !== undefined && !FINAL_MODES.includes(rawFinal)) {
      throw errorFactory('INVALID', 'reviewPolicy.final must be "off" or "advisory"');
    }
    const rawReadyId = input.reviewPolicy.reviewerReadyId;
    if (rawReadyId !== undefined) {
      if (typeof rawReadyId !== 'string' || !EXECUTION_ID_RE.test(rawReadyId)) {
        throw errorFactory('INVALID', 'reviewPolicy.reviewerReadyId must be a valid identifier');
      }
      reviewerReadyId = rawReadyId;
    }
    policyVersion = REVIEW_POLICY_VERSION;
    finalMode = rawFinal ?? 'off';
    flash = false;
    reviewPolicy = { final: finalMode };
  } else {
    if (hasFlash && typeof input.flash !== 'boolean') {
      throw errorFactory('TYPE', 'flash must be a boolean');
    }
    policyVersion = LEGACY_POLICY_VERSION;
    flash = input.flash === true;
    finalMode = flash ? 'advisory' : 'off';
  }

  if (!Array.isArray(stages) || stages.length < 2 || stages.length > 12) {
    throw errorFactory('RANGE', 'stages must contain 2..12 stages');
  }
  if (!Array.isArray(integrationChecks) || integrationChecks.length < 1 || integrationChecks.length > 5) {
    throw errorFactory('RANGE', 'integrationChecks must contain 1..5 checks');
  }

  let normalizedIntegration;
  try {
    normalizedIntegration = normalizeVerificationPlan(integrationChecks);
  } catch (cause) {
    throw errorFactory('INVALID', cause.message);
  }

  const normalizedStages = [];
  let hasMiddlePrereview = false;

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i];
    const where = `stages[${i}]`;
    if (stage === null || typeof stage !== 'object' || Array.isArray(stage)) {
      throw errorFactory('TYPE', `${where} must be an object`);
    }
    for (const key of Object.keys(stage)) {
      if (!STAGE_ALLOWED_KEYS.has(key)) {
        throw errorFactory('UNKNOWN', `${where} does not accept ${JSON.stringify(key)}`);
      }
    }
    if (typeof stage.nodeId !== 'string' || stage.nodeId.trim() === '' || stage.nodeId.length > 256) {
      throw errorFactory('REQUIRED', `${where}.nodeId is required`);
    }
    const prompt = boundedTextStrict(stage.prompt, 12_000, errorFactory, `${where}.prompt`);
    if (!Array.isArray(stage.verificationPlan) || stage.verificationPlan.length < 1 || stage.verificationPlan.length > 5) {
      throw errorFactory('RANGE', `${where}.verificationPlan must contain 1..5 checks`);
    }
    if (stage.prereview !== undefined && typeof stage.prereview !== 'boolean') {
      throw errorFactory('TYPE', `${where}.prereview must be a boolean`);
    }
    const prereview = stage.prereview === true;
    const isLast = i === stages.length - 1;
    if (prereview && isLast) {
      throw errorFactory('PLAN_INVALID', `${where}.prereview cannot be true on the final stage; configure reviewPolicy.final instead`);
    }
    if (prereview && policyVersion === LEGACY_POLICY_VERSION && !flash) {
      throw errorFactory('PLAN_INVALID', `${where}.prereview requires flash: true in legacy mode or reviewPolicy`);
    }
    if (prereview) hasMiddlePrereview = true;

    const requireCriteria = policyVersion === REVIEW_POLICY_VERSION && prereview;
    const acceptanceCriteria = normalizeAcceptanceCriteria(stage.acceptanceCriteria, {
      required: requireCriteria,
      errorFactory,
      fieldPrefix: `${where}.acceptanceCriteria`,
    });

    let checks;
    try {
      checks = normalizeVerificationPlan([
        ...stage.verificationPlan,
        ...(isLast ? normalizedIntegration : []),
      ]);
    } catch (cause) {
      throw errorFactory('INVALID', cause.message);
    }

    normalizedStages.push({
      nodeId: stage.nodeId.trim(),
      prompt,
      checks,
      prereview,
      acceptanceCriteria,
    });
  }

  return {
    runId,
    planId,
    workspacePath: workspacePath.trim(),
    ...(input.checkoutConfirmation ? { checkoutConfirmation: input.checkoutConfirmation } : {}),
    policyVersion,
    flash,
    reviewPolicy,
    finalMode,
    reviewerReadyId,
    hasMiddlePrereview,
    stages: normalizedStages,
    integrationChecks: normalizedIntegration,
  };
}

/**
 * Parse structured prereview findings.
 * In v2 intermediate `changes-requested`, every finding MUST carry a `criterionId`
 * matching one of the stage's registered `acceptanceCriteria` IDs.
 */
export function parseStructuredFindings(
  raw,
  { required = false, requireCriterionId = false, allowedCriterionIds = null, errorFactory },
) {
  if (raw === undefined) {
    if (required) {
      throw errorFactory('PREREVIEW_INVALID', 'findings are required for changes-requested', { reason: 'findings-required' });
    }
    return [];
  }
  if (!Array.isArray(raw) || raw.length > FINDING_MAX_ITEMS) {
    throw errorFactory('PREREVIEW_INVALID', `findings must be an array of at most ${FINDING_MAX_ITEMS} items`);
  }
  if (required && raw.length === 0) {
    throw errorFactory('PREREVIEW_INVALID', 'changes-requested requires at least one finding', { reason: 'findings-required' });
  }
  return raw.map((finding, idx) => {
    if (finding === null || typeof finding !== 'object' || Array.isArray(finding)) {
      throw errorFactory('PREREVIEW_INVALID', `findings[${idx}] must be an object`);
    }
    const location = boundedTextStrict(finding.location, LOCATION_MAX_CP, errorFactory, `findings[${idx}].location`);
    const condition = boundedTextStrict(finding.condition, CONDITION_MAX_CP, errorFactory, `findings[${idx}].condition`);
    const check = boundedTextStrict(finding.check, CHECK_MAX_CP, errorFactory, `findings[${idx}].check`);
    let criterionId;
    if (finding.criterionId !== undefined && finding.criterionId !== null) {
      if (typeof finding.criterionId !== 'string' || !ACCEPTANCE_CRITERION_ID_RE.test(finding.criterionId)) {
        throw errorFactory('PREREVIEW_INVALID', `findings[${idx}].criterionId is invalid`, {
          reason: 'invalid-criterion-id',
          findingIndex: idx,
        });
      }
      criterionId = finding.criterionId;
    }
    if (requireCriterionId) {
      if (!criterionId) {
        throw errorFactory('PREREVIEW_INVALID', `findings[${idx}] requires criterionId referencing a registered stage acceptance criterion`, {
          reason: 'missing-criterion-id',
          findingIndex: idx,
        });
      }
      if (allowedCriterionIds && !allowedCriterionIds.has(criterionId)) {
        throw errorFactory('PREREVIEW_INVALID', `findings[${idx}].criterionId ${JSON.stringify(criterionId)} does not match any registered criterion for this stage`, {
          reason: 'unknown-criterion-id',
          findingIndex: idx,
          criterionId,
        });
      }
    }
    return {
      ...(criterionId ? { criterionId } : {}),
      location,
      condition,
      check,
    };
  });
}

/**
 * Parse optional non-blocking style/preference suggestions (never fed into DSH rework prompt).
 */
export function parseStructuredSuggestions(raw, { errorFactory }) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > SUGGESTION_MAX_ITEMS) {
    throw errorFactory('PREREVIEW_INVALID', `suggestions must be an array of at most ${SUGGESTION_MAX_ITEMS} items`);
  }
  return raw.map((entry, idx) => {
    if (typeof entry === 'string') {
      return { text: boundedTextStrict(entry, SUGGESTION_TEXT_MAX_CP, errorFactory, `suggestions[${idx}]`) };
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw errorFactory('PREREVIEW_INVALID', `suggestions[${idx}] must be a string or object`);
    }
    const text = boundedTextStrict(
      entry.text ?? entry.note ?? entry.suggestion,
      SUGGESTION_TEXT_MAX_CP,
      errorFactory,
      `suggestions[${idx}].text`,
    );
    const location = entry.location !== undefined && entry.location !== null
      ? boundedTextStrict(entry.location, LOCATION_MAX_CP, errorFactory, `suggestions[${idx}].location`)
      : undefined;
    return {
      ...(location ? { location } : {}),
      text,
    };
  });
}
