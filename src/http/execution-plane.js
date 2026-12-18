// The local execution plane applies the transport fence to each MCP request.
// Operations that start or resume delegated work also check the DSH settings switch.

import { VERIFIED_OWNER } from '../jobs/execution-control.js';
import { fenceExternalConnection } from '../auth/fence.js';
import { classifyError, HttpError, readJsonBody, sendJson } from '../http/respond.js';
import { canAutoSubmit, preflightWorkspace } from '../workspace/preflight.js';
import { redactText } from '../config/redact.js';
import { REVIEW_NOTE_MAX_CHARS, normalizeReviewNote, reviewNoteOverflow } from '../jobs/review-note.js';
import {
  TASK_DESCRIPTION_FIELDS,
  canonicalTaskDescription,
} from '../jobs/task-descriptions.js';
import { PLAN_CODES } from '../jobs/plan-store.js';
import { buildTaskTree } from '../jobs/task-tree.js';
import { recordedDirectoryIs } from '../jobs/continuation-identity.js';
import { normalizePatchPaths } from '../workspace/placement/review-diff.js';

/** Route prefix owned by this plane. Deliberately not under `/api`. */
export const EXECUTION_PREFIX = '/dsh-delegate/x';

/**
 * Upper bound on one observation request, in milliseconds.
 *
 * A caller may ask for less, never for more. The bound exists so one HTTP request
 * is always answerable: a connection that has gone away cannot pin a handler open
 * for an unbounded time, and a long host-side wait is composed out of these
 * bounded observations rather than being one unbounded request.
 */
export const MAX_OBSERVE_WAIT_MS = 25_000;

/**
 * Body fields `POST /tasks/observe` accepts. Everything else is refused.
 *
 * `ackFailureEventId` acknowledges one delivered repeated-failure reminder by its
 * exact `eventId`; the acknowledgment result is echoed back as `failureAck`. It is
 * OPTIONAL and was added after 1.5.0: a caller that does not send it gets exactly
 * the old body shape and the old answer shape (no `failureAck` field), and its
 * absence never acknowledges anything.
 */
const OBSERVE_FIELDS = Object.freeze(['taskId', 'waitMs', 'ackFailureEventId', 'progressAware']);

/**
 * Build a node-style handler for the execution plane.
 *
 * Routing is exact-match on method plus path, so an unmatched path is a 404 and
 * never falls through to something more permissive.
 * @param {object} deps - `engine`, `runGit`, `logger`, `getBindHost`.
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} handler.
 */
export function createExecutionHandler(deps) {
  const routes = new Map([
    ['GET /status', status],
    ['POST /tasks', submitTask],
    ['GET /tasks', listTasks],
    ['POST /tasks/get', getTask],
    ['POST /tasks/cancel', cancelTask],
    ['POST /runs/pause', pauseRun],
    ['POST /runs/resume', resumeRun],
    ['POST /runs/observe', observeRun],
    ['POST /runs/material', runMaterial],
    ['POST /runs/prereview', runPrereview],
    ['POST /runs/host-prereview', runHostPrereview],
    ['POST /runs/reviewer/ready', runReviewerReady],
    ['POST /runs/reviewer/heartbeat', runReviewerHeartbeat],
    ['POST /runs/reviewer/revoke', runReviewerRevoke],
    // A bounded long-poll read. It creates, settles and authorizes nothing: it
    // reports what a task looks like now, or returns when something about it that a
    // host must act on changes. Read availability follows `/tasks/get` exactly, so
    // it stays answerable while the switch is off.
    ['POST /tasks/observe', observeTask],
    // The one per-call permission decision a commander may take. It is NOT a
    // control-plane write: it consumes an already pending native approval request
    // raised by this task's own worker and authorizes only that request.
    // The switch gate below applies to it exactly as it does to a submission,
    // because a decision is an authorization exercise like any other.
    ['POST /tasks/permission', decidePermission],
    // The ordinary-question answer. Registered beside the permission route because it is
    // the other way a paused native tool call resumes.
    ['POST /tasks/question', answerQuestion],
    // Low-frequency durable decision discovery and offline resolution (`list` / `get` / `resolve`).
    ['POST /decisions', manageDecisions],
    // The commander's DELIVERY REVIEW of one finished task. It is the only write that
    // records `hostAcceptance`, and it is narrow on purpose: it decides no permission,
    // changes no execution settings and creates no task. Review remains available
    // with the switch off.
    ['POST /tasks/review', recordHostReview],
    ['POST /tasks/reverify', reverifyDelivery],
    ['POST /tasks/reconcile', reconcileSubmission],
    ['POST /plans', managePlans],
    // Read-only workspace inspection for a dispatcher: the facts and the isolation
    // recommendation that used to be discovered only when a job admitted. It is a
    // separate route — not a field on `/tasks` — because it neither authorizes nor
    // creates anything, so it must remain answerable when `submit` is refused.
    ['POST /workspace/preflight', preflight],
  ]);

  return async function handleExecution(req, res, { connection: authenticatedHost } = {}) {
    try {
      const fence = fenceExternalConnection(req);
      if (fence.ok !== true) {
        sendJson(res, fence.status, { ok: false, error: { code: fence.code, message: 'request refused by the transport fence' } });
        return;
      }
      const bind = deps.getBindHost?.();
      if (bind !== undefined && bind !== '127.0.0.1') {
        // A non-loopback bind invalidates the only locality evidence this plane
        // has. Refuse outright rather than trust a Host header.
        sendJson(res, 403, {
          ok: false,
          error: {
            code: 'EXECUTION_BIND_NOT_LOOPBACK',
            message: 'the execution plane requires the harness webserver to listen on 127.0.0.1',
          },
        });
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname.startsWith(EXECUTION_PREFIX)
        ? url.pathname.slice(EXECUTION_PREFIX.length) || '/'
        : null;
      if (path === null) {
        sendJson(res, 404, { ok: false, error: { code: 'EXECUTION_PATH_UNKNOWN', message: 'unknown path' } });
        return;
      }
      const key = `${String(req.method ?? 'GET').toUpperCase()} ${path}`;
      const handler = routes.get(key);
      if (handler === undefined) {
        sendJson(res, 404, { ok: false, error: { code: 'EXECUTION_ROUTE_UNKNOWN', message: `no route for ${key}` } });
        return;
      }

      // Only the AUTHORIZING verbs need the switch: a submission creates work, and a
      // decision (a permission decision or a question answer) releases a paused call
      // whose work already exists. A delivery REVIEW is not one of them: it records a
      // conclusion about an already-finished result, so it stays answerable with the
      // switch off, exactly like reading or cancelling a task. Reads, cancel and
      // preflight are equally unaffected.
      const gated = key === 'POST /tasks' || key === 'POST /tasks/permission' || key === 'POST /tasks/question'
        || key === 'POST /runs/resume' || key === 'POST /runs/prereview' || key === 'POST /runs/host-prereview'
        || key === 'POST /runs/reviewer/ready' || key === 'POST /runs/reviewer/heartbeat'
        || key === 'POST /tasks/reverify';
      if (gated && deps.engine.posture().authorized !== true) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'DELEGATION_DISABLED', message: 'delegation is disabled in DSH settings' },
        });
        return;
      }
      const connection = authenticatedHost ?? { connectionId: 'local-mcp', label: 'Local MCP' };

      await handler({ req, res, url, connection, deps });
    } catch (error) {
      const mapped = classifyError(error);
      deps.logger?.warn?.('dsh-delegate: execution plane refusal', mapped.code);
      if (res.headersSent !== true && isWritable(res)) {
        sendJson(res, mapped.status, {
          ok: false,
          error: { code: mapped.code, message: mapped.message, details: mapped.details },
        });
      }
    }
  };
}

/**
 * Whether a response can still be written to.
 *
 * A long observation can outlive its own connection: a poller that gave up closes
 * the socket, and this plane only finds out when it tries to answer. `sendJson` on
 * a destroyed response throws from `writeHead` with an opaque socket error, which
 * the refusal path would then report as an internal failure of a request nobody is
 * listening to. The check is deliberately narrow — `writableEnded`,
 * `writableFinished` (or its property form) and a destroyed socket — and it treats
 * an unknown response shape as writable, so it never suppresses an answer.
 * @param {import('node:http').ServerResponse} res - response object.
 * @returns {boolean} true when writing is still meaningful.
 */
function isWritable(res) {
  if (res === null || typeof res !== 'object') return false;
  if (res.writableEnded === true || res.writableFinished === true) return false;
  if (res.destroyed === true || res.socket?.destroyed === true) return false;
  return true;
}

async function status({ res, connection, deps }) {
  const workerRoute = typeof deps.engine.knownWorkerRoute === 'function'
    ? await deps.engine.knownWorkerRoute().catch(() => null) : null;
  const openDecisionCount = typeof deps.engine.openDecisionCount === 'function'
    ? deps.engine.openDecisionCount(connection.connectionId) : 0;
  sendJson(res, 200, {
    ok: true,
    connection: { connectionId: connection.connectionId, label: connection.label },
    ...(deps.describeRuntime && { runtime: deps.describeRuntime() }),
    grants: [], // Compatibility with older status consumers.
    delegation: deps.engine.posture(),
    openDecisionCount,
    ...(workerRoute ? { workerRoute } : {}),
  });
}

async function submitTask({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  for (const field of ['allowShared', 'reuseWorktreeFromTaskId', 'intermediateStage', 'verifiedParent', 'managedRun', 'managedStage']) {
    if (Object.hasOwn(body, field)) {
      throw new HttpError(400, 'TASK_ARGUMENT_UNKNOWN', `tasks no longer accepts ${field}`, { field });
    }
  }
  // The continuation identity, or `undefined` for a new task conversation. It is
  // passed through as a value, never inferred from the workspace or from earlier
  // submissions: only the caller knows whether this is a follow-up, and the engine
  // validates it fail-closed.
  const continueFromTaskId = typeof body.continueFromTaskId === 'string'
    ? body.continueFromTaskId.trim() || undefined
    : body.continueFromTaskId ?? undefined;
  // The Agent Teams decision travels as the commander's own field and is folded into the
  // existing overrides channel (the engine's per-task choice path). A non-boolean is
  // refused here rather than reaching the engine's sanitiser as a coercible value.
  if (body.agentTeams !== undefined && typeof body.agentTeams !== 'boolean') {
    throw new HttpError(400, 'AGENT_TEAMS_INVALID', 'agentTeams must be a boolean');
  }
  const overrides = body.agentTeams === undefined
    ? body.overrides
    : { ...(body.overrides ?? {}), agentTeams: body.agentTeams };
  // Checked here as well as in the engine: a bad or redaction-lengthened goal is refused
  // before a task, slot or consumed grant exists.
  const goal = canonicalTaskDescription(body.goalDescription, TASK_DESCRIPTION_FIELDS.goal, redactText);
  if (goal.ok === false) {
    throw new HttpError(400, 'TASK_GOAL_DESCRIPTION_INVALID', goal.refusal.message, {
      field: goal.refusal.field,
      limit: goal.refusal.limit,
      length: goal.refusal.length,
      unit: goal.refusal.unit,
    });
  }
  // The canonical value travels on; the engine re-derives the same form (a no-op).
  const goalField = goal.value === null ? {} : { goalDescription: goal.value };
  if (body.planNodeId !== undefined && typeof body.planNodeId !== 'string') {
    throw new HttpError(400, 'JOB_PLAN_REF_INVALID', 'planNodeId must be a string', { field: 'planNodeId' });
  }
  if (body.parentNodeId !== undefined && typeof body.parentNodeId !== 'string') {
    throw new HttpError(400, 'JOB_PLAN_REF_INVALID', 'parentNodeId must be a string', { field: 'parentNodeId' });
  }
  const hierarchyFields = {
    ...(body.planNodeId === undefined ? {} : { planNodeId: body.planNodeId }),
    ...(body.parentNodeId === undefined ? {} : { parentNodeId: body.parentNodeId }),
  };
  const executionFields = {
    ...(body.checkoutConfirmation === undefined ? {} : { checkoutConfirmation: body.checkoutConfirmation }),
    ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
    ...(body.runId === undefined ? {} : { runId: body.runId }),
    ...(body.verificationPlan === undefined ? {} : { verificationPlan: body.verificationPlan }),
    ...(body.taskScope === undefined ? {} : { taskScope: body.taskScope }),
  };
  let preflightResult;
  if (body.autoPreflight === true && !continueFromTaskId) {
    executionFields.autoPreflight = true;
    executionFields.prepareSubmission = async (request) => {
      preflightResult = await preflightWorkspace({ runGit: deps.runGit, settings: deps.settings }, request);
      if (!canAutoSubmit(preflightResult)) {
        throw new HttpError(409, 'JOB_AUTO_PREFLIGHT_BLOCKED', 'workspace preflight blocked submission', { preflight: preflightResult });
      }
      return request;
    };
  }
  async function start(request) {
    try {
      const task = await deps.engine.start({ ...request, ...executionFields, [VERIFIED_OWNER]: connection.connectionId });
      const notices = Array.isArray(task?.notices) && task.notices.length > 0 ? task.notices : null;
      sendJson(res, 202, {
        ok: true,
        task,
        ...(notices ? { notices } : {}),
        ...(preflightResult ? { preflight: preflightResult } : {}),
      });
    } catch (error) {
      if (error?.code !== 'JOB_AUTO_PREFLIGHT_BLOCKED') throw error;
      sendJson(res, 200, { ok: true, submitted: false, preflight: error.details.preflight });
    }
  }
  await start({
    connectionId: connection.connectionId,
    workspacePath: body.workspacePath,
    prompt: body.prompt,
    ...(body.title === undefined ? {} : { title: body.title }),
    overrides,
    ...(continueFromTaskId === undefined ? {} : { continueFromTaskId }),
    ...hierarchyFields,
    ...goalField,
  });
}

async function pauseRun({ req, res, connection, deps }) {
  const { runId } = await readJsonBody(req);
  const receipt = await deps.engine.pauseRun(connection.connectionId, runId);
  sendJson(res, 200, { ok: true, ...receipt });
}

async function resumeRun({ req, res, connection, deps }) {
  const { runId, pauseId } = await readJsonBody(req);
  const receipt = deps.runCoordinator && typeof deps.runCoordinator.resume === 'function'
    ? await deps.runCoordinator.resume(connection.connectionId, runId, pauseId)
    : await deps.engine.resumeRun(connection.connectionId, runId, pauseId);
  sendJson(res, 200, { ok: true, ...receipt });
}

function runCoordinator(deps) {
  if (!deps.runCoordinator) throw new HttpError(503, 'JOB_RUN_UNAVAILABLE', 'managed runs are unavailable');
  return deps.runCoordinator;
}

async function observeRun({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  if (!Number.isInteger(body.waitMs) || body.waitMs < 1 || body.waitMs > MAX_OBSERVE_WAIT_MS
    || (body.ackFailureEventId !== undefined && (typeof body.ackFailureEventId !== 'string'
      || body.ackFailureEventId.length < 1 || body.ackFailureEventId.length > 64))) {
    throw new HttpError(400, 'JOB_RUN_WAIT_INVALID', 'run observation requires a bounded wait and optional failure acknowledgement');
  }
  const abandonment = createAbandonment(req, res);
  try {
    const result = await runCoordinator(deps).observe(connection.connectionId, body, body.waitMs, abandonment.signal);
    if (!abandonment.abandoned() && isWritable(res)) sendJson(res, 200, { ok: true, ...result });
  } finally {
    abandonment.dispose();
  }
}

async function runMaterial({ req, res, connection, deps }) {
  const { runId, eventId } = await readJsonBody(req);
  const material = await runCoordinator(deps).material(connection.connectionId, runId, eventId);
  sendJson(res, 200, { ok: true, ...material });
}

async function runPrereview({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  const result = await runCoordinator(deps).prereview(connection.connectionId, body);
  sendJson(res, 200, { ok: true, ...result });
}

async function runHostPrereview({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  const result = await runCoordinator(deps).hostPrereview(connection.connectionId, {
    ...body,
    operatorSource: 'local-mcp',
    auditLabel: typeof body.source === 'string' && body.source.trim() !== '' ? body.source.trim() : 'local-mcp',
  });
  sendJson(res, 200, { ok: true, ...result });
}

function reviewerCapabilities(deps) {
  const caps = deps.reviewerCapabilities ?? deps.runCoordinator?.reviewerCapabilities ?? null;
  if (!caps) {
    throw new HttpError(503, 'JOB_RUN_REVIEWER_UNAVAILABLE', 'host reviewer readiness service is unavailable');
  }
  return caps;
}

async function runReviewerReady({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  const result = reviewerCapabilities(deps).register(connection.connectionId, body, {
    trustedSurface: 'execution-plane',
  });
  sendJson(res, 200, { ok: true, ...result });
}

async function runReviewerHeartbeat({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  const result = reviewerCapabilities(deps).heartbeat(connection.connectionId, body);
  sendJson(res, 200, { ok: true, ...result });
}

async function runReviewerRevoke({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  const result = reviewerCapabilities(deps).revoke(connection.connectionId, body);
  sendJson(res, 200, { ok: true, ...result });
}

async function listTasks({ res, connection, deps }) {
  sendJson(res, 200, { ok: true, tasks: deps.engine.list({ connectionId: connection.connectionId }) });
}

async function getTask({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  if (typeof body.taskId !== 'string') {
    throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
  }
  if (body.patchPage !== undefined || body.patchDigest !== undefined || body.patchPaths !== undefined) {
    let normalizedPatchPaths;
    if (body.patchPaths !== undefined) {
      try {
        normalizedPatchPaths = normalizePatchPaths(body.patchPaths);
      } catch (error) {
        throw new HttpError(400, 'PATCH_PATHS_INVALID', error?.message ?? 'patchPaths must be a valid array of repo-relative paths');
      }
    }
    const patchPage = body.patchPage === undefined && normalizedPatchPaths !== undefined ? 0 : body.patchPage;
    const { patchDigest } = body;
    if (!Number.isSafeInteger(patchPage) || patchPage < 0 || patchPage > 100000
      || ((patchPage > 0 || patchDigest !== undefined)
        && (typeof patchDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(patchDigest)))) {
      throw new HttpError(400, 'PATCH_PAGE_INVALID', 'Use page 0 first, then pass patchDigest on each subsequent page.');
    }
    const page = await deps.engine.sealedPatchPage(body.taskId, connection.connectionId, patchPage, patchDigest, normalizedPatchPaths);
    sendJson(res, 200, { ok: true, ...page });
    return;
  }
  // The live map first (unchanged, synchronous), then the durable record of a finished
  // task this connection owns. A restored row is evidence only: it is never re-executable.
  let task;
  try {
    task = deps.engine.get(body.taskId);
    if (task.connectionId !== connection.connectionId) {
      // Cross-connection reads are reported as absent, not as forbidden: a
      // distinct code would confirm that a task id exists.
      throw new HttpError(404, 'JOB_TASK_NOT_FOUND', NOT_FOUND_MESSAGE);
    }
  } catch (error) {
    if (error?.code !== 'JOB_TASK_NOT_FOUND' || typeof deps.engine.storedTaskRow !== 'function') throw error;
    const row = await deps.engine.storedTaskRow(body.taskId, connection.connectionId);
    // ONE answer for unknown, foreign and ownerless: the same status, code and message, so
    // the reply cannot be used to learn that a task id exists on another connection.
    if (row === null) throw new HttpError(404, 'JOB_TASK_NOT_FOUND', NOT_FOUND_MESSAGE);
    sendJson(res, 200, { ok: true, task: deps.engine.historyViewOf(row) });
    return;
  }
  sendJson(res, 200, { ok: true, task });
}

/** The one refusal for a task this caller cannot prove: unknown, foreign or ownerless. */
const NOT_FOUND_MESSAGE = 'no such task for this connection';

async function cancelTask({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  if (typeof body.taskId !== 'string') {
    throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
  }
  const existing = deps.engine.get(body.taskId);
  if (existing.connectionId !== connection.connectionId) {
    throw new HttpError(404, 'JOB_TASK_NOT_FOUND', 'no such task for this connection');
  }
  const task = await deps.engine.cancel(body.taskId, 'connection');
  sendJson(res, 200, { ok: true, task });
}

/**
 * Decide one pending per-call permission request of one task.
 *
 * The connection identity comes from authentication, never from the body, and it
 * is the same identity that owns the task: the engine reports a task of another
 * connection — and an unknown one — as `JOB_TASK_NOT_FOUND`, one answer with one
 * set of details, so a decision call cannot be used to learn which task ids or
 * pending requests exist elsewhere.
 *
 * The body is validated here (not only in the MCP server) because this route is
 * reachable by any local caller: an unknown field, a decision outside the closed
 * vocabulary, or a reason that is not a string is refused before the engine reads
 * anything.
 * @param {object} context - `req`, `res`, `connection`, `deps`.
 * @returns {Promise<void>} resolves after the answer is sent.
 */
async function decidePermission({ req, res }) {
  // Consume body (if any) cleanly, never authorize, and never redirect to question answering.
  await readJsonBody(req).catch(() => ({}));
  throw new HttpError(
    410,
    'PERMISSION_CHANNEL_RETIRED',
    'POST /tasks/permission has been retired in TaskBridge 2.0; routine tool risk is handled natively by DSH Auto Review, and host decisions use /tasks/question or /decisions',
    { retired: true, grantsAccess: false },
  );
}

/**
 * Answer one pending QUESTION for one owned task.
 *
 * Shaped like the permission route and for the same reasons: the connection identity is
 * the authenticated one (never the body's), so a caller can only answer its OWN task, and
 * the body is validated here because any local caller can reach this route. The answer
 * batch itself is validated by the bridge against the questions the worker actually
 * asked — this route only checks the shape, so a malformed batch is refused early.
 *
 * Nothing here can grant access: the engine settles a paused native question, and any
 * widening still needs `POST /tasks/permission`.
 * @param {object} context - `req`, `res`, `connection`, `deps`.
 * @returns {Promise<void>} resolves after the answer is sent.
 */
async function answerQuestion({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  // A closed top-level field set: an unknown field (including a transport CONTROL field
  // such as `waitAfterAnswer`, which the MCP server strips and the route must not accept)
  // is refused rather than silently dropped, so a caller never believes it changed
  // something here.
  for (const key of Object.keys(body)) {
    if (!['taskId', 'requestId', 'answers', 'decisionId', 'revision', 'idempotencyKey'].includes(key)) {
      throw new HttpError(400, 'QUESTION_FIELD_UNKNOWN', `unknown field ${JSON.stringify(key)}`);
    }
  }
  if (typeof body.taskId !== 'string' || body.taskId.trim() === '') {
    throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
  }
  if (typeof body.requestId !== 'string' || body.requestId.trim() === '') {
    throw new HttpError(400, 'QUESTION_REQUEST_ID_REQUIRED', 'requestId is required');
  }
  if (body.decisionId !== undefined && (typeof body.decisionId !== 'string' || body.decisionId.trim() === '')) {
    throw new HttpError(400, 'DECISION_INVALID', 'decisionId must be a non-empty string when present');
  }
  if (body.revision !== undefined && (!Number.isInteger(body.revision) || body.revision < 1)) {
    throw new HttpError(400, 'DECISION_INVALID', 'revision must be a positive integer when present');
  }
  if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== 'string' || body.idempotencyKey.trim() === '' || body.idempotencyKey.length > 128)) {
    throw new HttpError(400, 'DECISION_INVALID', 'idempotencyKey must be a non-empty string (<=128 chars) when present');
  }
  if (!Array.isArray(body.answers)) {
    throw new HttpError(400, 'QUESTION_ANSWERS_REQUIRED', 'answers must be an array');
  }
  for (const answer of body.answers) {
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
      throw new HttpError(400, 'QUESTION_ANSWER_INVALID', 'each answer must be an object');
    }
    // Each answer is a closed shape too: an unknown field is refused, not ignored.
    const allowed = ['id', 'selected', 'custom'];
    for (const key of Object.keys(answer)) {
      if (!allowed.includes(key)) {
        throw new HttpError(400, 'QUESTION_ANSWER_INVALID', `unknown answer field ${JSON.stringify(key)}`);
      }
    }
    if (typeof answer.id !== 'string' || answer.id === '') {
      throw new HttpError(400, 'QUESTION_ANSWER_INVALID', 'each answer needs a question id');
    }
    if (answer.selected !== undefined && (!Array.isArray(answer.selected)
      || answer.selected.some((label) => typeof label !== 'string'))) {
      throw new HttpError(400, 'QUESTION_ANSWER_INVALID', 'selected must be an array of labels');
    }
    if (answer.custom !== undefined && answer.custom !== null && typeof answer.custom !== 'string') {
      throw new HttpError(400, 'QUESTION_ANSWER_INVALID', 'custom must be a string when present');
    }
  }
  const result = await deps.engine.decideQuestion({
    connectionId: connection.connectionId,
    taskId: body.taskId,
    requestId: body.requestId,
    ...(body.decisionId !== undefined ? { decisionId: body.decisionId } : {}),
    ...(body.revision !== undefined ? { revision: body.revision } : {}),
    ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
    answers: body.answers.map((answer) => ({
      id: answer.id,
      selected: Array.isArray(answer.selected) ? [...answer.selected] : [],
      ...(typeof answer.custom === 'string' ? { custom: answer.custom } : {}),
    })),
  });
  sendJson(res, 200, { ok: true, ...result });
}

const DECISION_FIELDS = Object.freeze([
  'action', 'taskId', 'decisionId', 'revision', 'resolution',
  'note', 'nonBlockingReason', 'idempotencyKey', 'followUpTaskId', 'includeClosed', 'keepOffline',
]);

async function manageDecisions({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  for (const key of Object.keys(body)) {
    if (!DECISION_FIELDS.includes(key)) {
      throw new HttpError(400, 'DECISION_INVALID', `unknown decision field ${JSON.stringify(key)}`);
    }
  }
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (action === 'list') {
    const items = deps.engine.listDecisions(connection.connectionId, {
      includeClosed: body.includeClosed === true,
      ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
    });
    sendJson(res, 200, { ok: true, decisions: items, openCount: deps.engine.openDecisionCount(connection.connectionId) });
    return;
  }
  if (action === 'get') {
    if (typeof body.taskId !== 'string' || body.taskId.trim() === '') {
      throw new HttpError(400, 'DECISION_INVALID', 'taskId is required for decision get');
    }
    const result = deps.engine.getDecision(connection.connectionId, body.taskId, {
      ...(typeof body.decisionId === 'string' ? { decisionId: body.decisionId } : {}),
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (action === 'resolve') {
    const resolutionAction = typeof body.resolution === 'string' ? body.resolution.trim() : '';
    if (!resolutionAction) {
      throw new HttpError(400, 'DECISION_INVALID', 'resolution is required for decision resolve');
    }
    const result = await deps.engine.resolveDecision({
      connectionId: connection.connectionId,
      taskId: body.taskId,
      decisionId: body.decisionId,
      revision: body.revision,
      action: resolutionAction,
      note: body.note,
      nonBlockingReason: body.nonBlockingReason,
      idempotencyKey: body.idempotencyKey,
      followUpTaskId: body.followUpTaskId,
      keepOffline: body.keepOffline === true,
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  throw new HttpError(400, 'DECISION_INVALID', 'action must be one of "list", "get", or "resolve"');
}
const REVIEW_FIELDS = Object.freeze([
  'taskId',
  'decision',
  'note',
  'completionSummary',
  'candidate',
  'acknowledgeBoundaryViolation',
]);

/**
 * Longest review note the route will even read, in Unicode code points.
 *
 * Re-exported from the one shared definition (`src/jobs/review-note.js`) so the MCP
 * schema, this route, the engine and the durable history projection cannot drift: a note
 * this route accepts but the engine cuts would be recorded as something the caller never
 * wrote. Code points, not UTF-16 units, so a Chinese or emoji note gets the same room as
 * an ASCII one and a surrogate pair is never split.
 */
export const REVIEW_NOTE_LIMIT_CODE_POINTS = REVIEW_NOTE_MAX_CHARS;

/**
 * Record the commander's delivery review of one finished task.
 *
 * The body is validated here as well as in the engine and in the MCP server, because this
 * route is reachable by any local caller: a closed field set, a closed decision vocabulary
 * and a bounded non-empty note are refused before anything is read or written. The
 * connection identity is taken from the authenticated request, never from the body, so a
 * caller can only review its OWN task.
 * @param {object} context - `req`, `res`, `connection`, `deps`.
 * @returns {Promise<void>} resolves after the answer is sent.
 */
async function recordHostReview({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  for (const key of Object.keys(body)) {
    if (!REVIEW_FIELDS.includes(key)) {
      throw new HttpError(400, 'REVIEW_ARGUMENT_UNKNOWN', `tasks/review does not accept ${JSON.stringify(key)}`);
    }
  }
  if (typeof body.taskId !== 'string' || body.taskId.trim() === '') {
    throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
  }
  if (body.decision !== 'accepted' && body.decision !== 'changes-requested') {
    throw new HttpError(400, 'REVIEW_DECISION_INVALID', 'decision must be accepted or changes-requested');
  }
  const note = normalizeReviewNote(body.note);
  if (note === '') {
    throw new HttpError(400, 'REVIEW_NOTE_REQUIRED', 'note must be a non-empty string');
  }
  if (Array.from(note).length > REVIEW_NOTE_MAX_CHARS) {
    // The same facts the engine reports: the actual length and the bound, in the same
    // unit. Nothing is written and no existing record is touched.
    const overflow = reviewNoteOverflow(note);
    throw new HttpError(400, 'REVIEW_NOTE_TOO_LONG', overflow.message, {
      limit: overflow.limit,
      length: overflow.length,
      unit: 'unicode-code-points',
    });
  }
  // Optional, checked with the same rule as the goal, refused before any read or write.
  const summary = canonicalTaskDescription(body.completionSummary, TASK_DESCRIPTION_FIELDS.summary, redactText);
  if (summary.ok === false) {
    throw new HttpError(400, 'REVIEW_COMPLETION_SUMMARY_INVALID', summary.refusal.message, {
      field: summary.refusal.field,
      limit: summary.refusal.limit,
      length: summary.refusal.length,
      unit: summary.refusal.unit,
    });
  }
  if (body.acknowledgeBoundaryViolation !== undefined && typeof body.acknowledgeBoundaryViolation !== 'boolean') {
    throw new HttpError(400, 'REVIEW_ARGUMENT_INVALID', 'acknowledgeBoundaryViolation must be a boolean', {
      field: 'acknowledgeBoundaryViolation',
    });
  }
  const ackBoundary = body.acknowledgeBoundaryViolation === true;
  // The canonical value is sent only when there is one, so `undefined` means "stated none".
  const summaryField = summary.value === null ? {} : { completionSummary: summary.value };
  let result;
  try {
    result = await deps.engine.recordHostReview({
      // The verified connection, not `body.connectionId`: a caller cannot name an owner.
      connectionId: connection.connectionId,
      taskId: body.taskId,
      decision: body.decision,
      note,
      ...(body.candidate === undefined ? {} : { candidate: body.candidate }),
      ...(ackBoundary ? { acknowledgeBoundaryViolation: true } : {}),
      ...summaryField,
    });
  } catch (error) {
    // A finished task read back from durable history (after a restart) is reviewed through
    // the same rules, against the stored record. Any OTHER refusal keeps its own code.
    if (error?.code !== 'JOB_TASK_NOT_FOUND' || typeof deps.engine.recordHistoricalReview !== 'function') throw error;
    result = await deps.engine.recordHistoricalReview({
      taskId: body.taskId,
      connectionId: connection.connectionId,
    }, body.decision, redactText(note), null, summary.value ?? undefined, {
      candidate: body.candidate,
      acknowledgeBoundaryViolation: ackBoundary,
    });
  }
  sendJson(res, 200, { ok: true, ...result });
}

async function reverifyDelivery({ req, res, connection, deps }) {
  const { taskId, candidate, verificationPlan } = await readJsonBody(req);
  const abandonment = createAbandonment(req, res);
  try {
    const result = await deps.engine.reverifyDelivery({
      taskId, candidate, verificationPlan, connectionId: connection.connectionId, signal: abandonment.signal,
    });
    if (!abandonment.abandoned() && isWritable(res)) sendJson(res, 200, { ok: true, ...result });
  } finally {
    abandonment.dispose();
  }
}

async function reconcileSubmission({ req, res, connection, deps }) {
  const { taskId, confirmation } = await readJsonBody(req);
  const result = await deps.engine.reconcileSubmission(connection.connectionId, taskId, confirmation);
  sendJson(res, 200, { ok: true, ...result });
}

/**
 * Report a bounded observation of one task of this connection.
 *
 * The route is a *read with a deadline*, not a write: it creates no task, consumes
 * no grant, allocates no slot, decides no permission and changes no switch. What it
 * adds over `/tasks/get` is that the answer may arrive later, and that it arrives
 * as soon as the task reaches a state a host must act on — a permission request, a
 * finished run, a failure, a cancellation — instead of forcing a client to poll.
 *
 * Three properties are enforced here rather than left to the MCP adapter:
 *
 *   1. **Ownership is proven by the same rule as `/tasks/get`**: an unknown task and
 *      another connection's task produce one answer, so an observation cannot be
 *      used to learn that a task id exists elsewhere.
 *   2. **The wait is bounded** at {@link MAX_OBSERVE_WAIT_MS}, and a negative or
 *      non-integer `waitMs` is refused rather than clamped into something the caller
 *      did not ask for.
 *   3. **Abandonment ends only this observer.** When the requesting connection goes
 *      away the wait is aborted with an `AbortSignal`; the worker keeps running and
 *      nothing about the task is changed. A normal request that has already been
 *      fully read is NOT an abandonment: after the body is consumed, `req` emits
 *      `close` for every request, so only a real `aborted`/stream error or a
 *      premature response close counts.
 * @param {object} context - `req`, `res`, `connection`, `deps`.
 * @returns {Promise<void>} resolves after the answer is sent (or after abandonment).
 */
async function observeTask({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  for (const key of Object.keys(body)) {
    if (!OBSERVE_FIELDS.includes(key)) {
      throw new HttpError(400, 'OBSERVE_ARGUMENT_UNKNOWN', `tasks/observe does not accept ${JSON.stringify(key)}`);
    }
  }
  if (typeof body.taskId !== 'string' || body.taskId.trim() === '') {
    throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
  }
  // An ack is optional; when the field is present it must be a NON-EMPTY bounded
  // string so a caller cannot smuggle an unbounded or meaningless value into the
  // engine. A wrong type, an empty string, or an overlong value is REFUSED — the
  // same policy the MCP schema enforces (`minLength: 1`) — never silently treated
  // as absent. A `null` ack is read as "the field was not supplied" (the JSON way
  // to omit an optional value), which keeps old callers unaffected.
  let ackFailureEventId;
  if (body.ackFailureEventId !== undefined && body.ackFailureEventId !== null) {
    if (typeof body.ackFailureEventId !== 'string' || body.ackFailureEventId === '' || body.ackFailureEventId.length > 64) {
      throw new HttpError(400, 'OBSERVE_ACK_INVALID', 'ackFailureEventId must be a non-empty string of at most 64 characters');
    }
    ackFailureEventId = body.ackFailureEventId;
  }
  let waitMs = MAX_OBSERVE_WAIT_MS;
  if (body.waitMs !== undefined && body.waitMs !== null) {
    if (!Number.isInteger(body.waitMs) || body.waitMs < 0) {
      throw new HttpError(400, 'OBSERVE_WAIT_INVALID', 'waitMs must be a non-negative integer');
    }
    waitMs = Math.min(body.waitMs, MAX_OBSERVE_WAIT_MS);
  }
  if (body.progressAware !== undefined && typeof body.progressAware !== 'boolean') {
    throw new HttpError(400, 'OBSERVE_PROGRESS_INVALID', 'progressAware must be a boolean');
  }

  const abandonment = createAbandonment(req, res);
  try {
    const observation = await deps.engine.observeTask(body.taskId, {
      // The verified connection, never a body field: a caller cannot name an owner.
      connectionId: connection.connectionId,
      waitMs,
      signal: abandonment.signal,
      ...(body.progressAware === true ? { progressAware: true } : {}),
      // The exact event the caller observed and now acknowledges. Ownership is
      // proven by the connection above; the eventId binding is the engine's.
      ...(ackFailureEventId === undefined ? {} : { ackFailureEventId }),
    });
    // The reader left while the engine was settling: there is nothing to answer,
    // and writing to a closed response would only throw into the refusal path.
    if (abandonment.abandoned() || !isWritable(res)) return;
    sendJson(res, 200, { ok: true, ...observation });
  } catch (error) {
    if (error?.code !== 'JOB_TASK_NOT_FOUND' || typeof deps.engine.storedTaskRow !== 'function') throw error;
    // A finished task that survived a restart is reported AT ONCE as its stored outcome.
    // It is never waited on: there is no live executor, and an old stored permission
    // request can never be decided, so this must not enter a wait loop.
    const observation = await historyObservation(deps, body.taskId, connection);
    if (abandonment.abandoned() || !isWritable(res)) return;
    // A settled stored task has no live reminder to acknowledge; an ack against one
    // is answered honestly as not-acknowledged instead of pretending success.
    const failureAck = ackFailureEventId === undefined
      ? undefined
      : { acknowledged: false, eventId: ackFailureEventId, reason: 'no-pending' };
    sendJson(res, 200, {
      ok: true,
      wait: { waitMs, waitedMs: 0, activitySinceWait: false },
      ...observation,
      ...(failureAck === undefined ? {} : { failureAck }),
    });
  } finally {
    abandonment.dispose();
  }
}

/**
 * The immediate observation of one stored (restarted) task.
 *
 * The reason follows the stored terminal state exactly (`failed`, `cancelled`,
 * `interrupted`, or `ready` for a run awaiting review), so a restored failure is never
 * reported as a result to review. The summary is the COMPACT observation shape, not the
 * full record: no execution text, no diff and no review note travel on a wait, and no
 * permission request is ever offered — an old one can never be decided.
 * @param {object} deps - handler deps.
 * @param {string} taskId - requested task id.
 * @param {object} connection - verified connection.
 * @returns {Promise<object>} observation fields.
 */
async function historyObservation(deps, taskId, connection) {
  const row = await deps.engine.storedTaskRow(taskId, connection.connectionId);
  if (row === null) throw new HttpError(404, 'JOB_TASK_NOT_FOUND', NOT_FOUND_MESSAGE);
  const view = deps.engine.historyViewOf(row);
  const reason = HISTORY_REASON[row.state] ?? 'ready';
  const acceptance = view.hostAcceptance === null ? null : view.hostAcceptance;
  return {
    task: {
      taskId: view.taskId,
      state: view.state,
      phase: view.phase,
      ...(typeof row.nativeStopped === 'boolean' ? { nativeStopped: row.nativeStopped } : {}),
      title: view.title ?? null,
      createdAt: view.createdAt ?? null,
      startedAt: view.startedAt ?? null,
      endedAt: view.endedAt ?? null,
      route: view.route ?? null,
      connectionId: view.connectionId ?? null,
      selfApproved: false,
      // The CONCLUSION's status and time, never its body: a wait stays short (R5) and the
      // full note is read on demand through `delegate_result`.
      hostAcceptance: acceptance === null
        ? null
        : {
          accepted: acceptance.accepted === true,
          state: acceptance.state ?? null,
          acceptedAt: acceptance.acceptedAt ?? null,
          by: acceptance.by ?? null,
          noteChars: acceptance.noteChars ?? 0,
          noteOmitted: true,
        },
      reviewPersistence: view.reviewPersistence,
      source: 'history',
      evidence: view.evidence,
    },
    reason,
    permission: null,
    failure: null,
    activity: null,
    selfCheck: null,
  };
}

/** The observation reason of a stored terminal state. */
const HISTORY_REASON = Object.freeze({
  'awaiting-host-verification': 'needs-verification',
  'awaiting-host-review': 'ready',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
});

/**
 * Watch one request/response pair for a real, premature disconnect.
 *
 * A node `IncomingMessage` emits `close` after the body has been consumed on every
 * request, including a perfectly normal one whose handler is still working. So
 * `close` on the request is only treated as abandonment while the body has NOT been
 * fully read; once it has, the only evidence of abandonment is `aborted` on the
 * request, an error on its stream, or the response being closed before it finished.
 *
 * Every listener registered here is removed by {@link dispose}, so a completed
 * observation leaves no accumulating listeners behind on a request object the
 * caller may keep.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 * @returns {{ signal: AbortSignal, abandoned: () => boolean, dispose: () => void }} watcher.
 */
function createAbandonment(req, res) {
  const controller = new AbortController();
  let gone = false;
  const mark = (reason) => {
    if (gone) return;
    gone = true;
    controller.abort(Object.assign(new Error(reason), { name: 'AbortError', code: reason }));
  };
  const onRequestAborted = () => mark('OBSERVE_CLIENT_ABORTED');
  const onRequestError = () => mark('OBSERVE_CLIENT_ABORTED');
  const onRequestClose = () => {
    // `readableEnded` is the fact that separates "the body was consumed" from "the
    // caller vanished mid-wait". Without this distinction every normal request
    // would abort its own observation the moment the body finished.
    if (req.readableEnded !== true) mark('OBSERVE_CLIENT_ABORTED');
  };
  const onResponseClose = () => {
    // A response is closed only after it finished, or because the socket died.
    if (res.writableFinished !== true) mark('OBSERVE_CLIENT_ABORTED');
  };
  req.once?.('aborted', onRequestAborted);
  req.once?.('error', onRequestError);
  req.once?.('close', onRequestClose);
  res.once?.('close', onResponseClose);

  return {
    signal: controller.signal,
    abandoned: () => gone,
    dispose() {
      req.off?.('aborted', onRequestAborted);
      req.off?.('error', onRequestError);
      req.off?.('close', onRequestClose);
      res.off?.('close', onResponseClose);
    },
  };
}

/**
 * Report what a workspace looks like and which isolation it implies.
 *
 * Deliberately *not* gated on the switch or on the concurrency cap: this answers a
 * question about the filesystem, so it must be usable while delegation is off
 * (that is when a coordinator decides whether dispatch is worthwhile) and while
 * every slot is busy. It is still behind the same transport fence and the same
 * connection identity as every other route, and it consumes nothing: no grant, no
 * slot, no task, no commit, no worktree.
 *
 * The `engine` is given the runner the workspace layer already uses
 * (`deps.runGit`), so the preflight measures with the same seam, the same timeout
 * and the same failure classification the job itself would.
 * @param {object} context - `req`, `res`, `deps`.
 * @returns {Promise<void>} resolves after the answer is sent.
 */
async function preflight({ req, res, deps, connection }) {
  const body = await readJsonBody(req);
  if (typeof body.workspacePath !== 'string' || body.workspacePath.trim() === '') {
    throw new HttpError(400, 'WORKSPACE_PATH_REQUIRED', 'workspacePath is required');
  }
  const result = await preflightWorkspace({ runGit: deps.runGit, settings: deps.settings }, {
    workspacePath: body.workspacePath, connectionId: connection.connectionId,
  });
  sendJson(res, 200, result);
}

const PLAN_ALLOWED_FIELDS = Object.freeze({
  'start-run': Object.freeze(['action', 'run']),
  create: Object.freeze(['action', 'title', 'goalDescription', 'parentNodeId', 'workspacePath', 'nodes']),
  update: Object.freeze(['action', 'nodeId', 'title', 'goalDescription', 'workspacePath', 'parentNodeId']),
  review: Object.freeze(['action', 'nodeId', 'decision', 'note', 'completionSummary']),
  get: Object.freeze(['action', 'nodeId']),
  list: Object.freeze(['action', 'workspacePath']),
});

async function managePlans({ req, res, connection, deps }) {
  const body = await readJsonBody(req);
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  const allowedFields = PLAN_ALLOWED_FIELDS[action];
  if (allowedFields === undefined) {
    throw new HttpError(400, PLAN_CODES.invalid, 'action must be one of create, update, review, get, list');
  }
  for (const key of Object.keys(body)) {
    if (!allowedFields.includes(key)) {
      throw new HttpError(400, PLAN_CODES.invalid, `plan ${action} does not accept field ${JSON.stringify(key)}`, {
        action,
        field: key,
      });
    }
  }

  if (action === 'start-run') {
    const result = await runCoordinator(deps).start(connection.connectionId, body.run);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (action === 'create' || action === 'update') {
    if (deps.engine.posture().authorized !== true) {
      throw new HttpError(403, 'DELEGATION_DISABLED', 'delegation is disabled in DSH settings');
    }
  }

  const plans = deps.plans ?? deps.engine?.plans ?? null;
  if (plans === null || typeof plans.load !== 'function') {
    throw new HttpError(503, 'JOB_PLAN_STORE_UNAVAILABLE', 'the plan store is unavailable in this deployment');
  }

  const connectionId = connection.connectionId;

  if (action === 'create') {
    const resolveExternalParent = typeof deps.engine?.resolveHierarchyParentFacts === 'function'
      ? (parentId, connId, existingPlanMap) => deps.engine.resolveHierarchyParentFacts(parentId, connId, existingPlanMap)
      : undefined;
    const outcome = await plans.create({ ...body, connectionId }, { resolveExternalParent });
    sendJson(res, 201, {
      ok: true,
      ...(outcome.node !== undefined ? { node: outcome.node } : {}),
      nodes: outcome.nodes,
    });
    return;
  }

  if (action === 'update') {
    const node = await plans.update({ ...body, connectionId });
    sendJson(res, 200, { ok: true, node });
    return;
  }

  if (action === 'review') {
    const outcome = await plans.review({ ...body, connectionId });
    sendJson(res, 200, { ok: true, node: outcome.node, replayed: outcome.replayed });
    return;
  }

  if (action === 'get') {
    const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : '';
    if (nodeId === '') {
      throw new HttpError(400, PLAN_CODES.invalid, 'nodeId is required for plan get', { field: 'nodeId' });
    }
    const node = await plans.get(nodeId, connectionId);
    if (node === null) {
      throw new HttpError(404, PLAN_CODES.nodeNotFound, 'no such plan node for this connection', { nodeId });
    }
    const { planNodes, tasks } = await connectionTreeInputs(deps, connectionId);
    const tree = buildTaskTree({ planNodes, tasks });
    const treeNode = findTreeNode(tree.roots, node.nodeId);
    sendJson(res, 200, {
      ok: true,
      node,
      treeNode: treeNode === null ? null : compactTreeNodeSummary(treeNode),
    });
    return;
  }

  let { planNodes, tasks } = await connectionTreeInputs(deps, connectionId);
  if (body.workspacePath !== undefined) {
    if (typeof body.workspacePath !== 'string' || body.workspacePath.trim() === '') {
      throw new HttpError(400, PLAN_CODES.invalid, 'workspacePath must be a non-empty string when provided', {
        field: 'workspacePath',
      });
    }
    const targetWs = body.workspacePath.trim();
    planNodes = planNodes.filter((n) => (
      (n.sourcePath !== null || n.sourcePathDigest !== null)
      && recordedDirectoryIs({ path: n.sourcePath, digest: n.sourcePathDigest }, targetWs)
    ));
    tasks = tasks.filter((t) => (
      (t.sourcePath !== null || t.sourcePathDigest !== null)
      && recordedDirectoryIs({ path: t.sourcePath, digest: t.sourcePathDigest }, targetWs)
    ));
  }
  const tree = buildTaskTree({ planNodes, tasks });
  sendJson(res, 200, {
    ok: true,
    nodes: planNodes,
    tree: {
      flatNodes: tree.flatNodes,
      orphans: tree.orphans,
      projects: tree.projects,
      counts: tree.counts,
    },
  });
}

async function connectionTreeInputs(deps, connectionId) {
  const plans = deps.plans ?? deps.engine?.plans ?? null;
  const planNodes = plans && typeof plans.load === 'function'
    ? await plans.load({ connectionId })
    : [];
  const live = typeof deps.engine?.list === 'function'
    ? deps.engine.list({ connectionId })
    : [];
  const liveIds = new Set(live.map((t) => t.taskId));
  const historyStore = deps.history ?? deps.engine?.history ?? null;
  const tasks = [...live];
  if (historyStore && typeof historyStore.load === 'function') {
    const stored = await historyStore.load();
    for (const row of Array.isArray(stored) ? stored : []) {
      if (!row || row.connectionId !== connectionId || liveIds.has(row.taskId)) continue;
      tasks.push(typeof deps.engine?.historyViewOf === 'function' ? deps.engine.historyViewOf(row) : row);
    }
  }
  return { planNodes, tasks };
}

function findTreeNode(nodes, nodeId) {
  for (const node of nodes) {
    if (node.nodeId === nodeId) return node;
    const found = findTreeNode(node.children ?? [], nodeId);
    if (found !== null) return found;
  }
  return null;
}

function compactTreeNodeSummary(treeNode) {
  return {
    nodeId: treeNode.nodeId,
    kind: treeNode.kind,
    parentNodeId: treeNode.parentNodeId,
    depth: treeNode.depth,
    title: treeNode.title,
    displayTitle: treeNode.displayTitle,
    goalDescription: treeNode.goalDescription,
    completionSummary: treeNode.completionSummary,
    executed: treeNode.executed,
    nodeStatus: treeNode.nodeStatus,
    orphan: treeNode.orphan,
    projectKey: treeNode.projectKey,
    executions: (treeNode.executions ?? []).map((ch) => ({
      chainId: ch.chainId,
      rootTaskId: ch.rootTaskId,
      latestTaskId: ch.latestTaskId,
      roundCount: ch.roundCount,
      taskIds: ch.taskIds,
      nodeStatus: ch.nodeStatus,
      brokenContinuation: ch.brokenContinuation,
    })),
    children: (treeNode.children ?? []).map((child) => ({
      nodeId: child.nodeId,
      kind: child.kind,
      title: child.displayTitle,
      executed: child.executed,
      nodeStatus: child.nodeStatus,
      roundCount: child.kind === 'plan'
        ? child.executions.reduce((s, e) => s + e.roundCount, 0)
        : child.chain.roundCount,
      childCount: child.children.length,
    })),
  };
}
