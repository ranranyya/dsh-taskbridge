// User plane: the authenticated DSH surface an operator drives from the GUI.
//
// This half of the API is registered on the native authenticated channel
// (`ctx.connection.fetch`), so the harness applies its own Host/Origin fence and
// browser-cookie authentication *before* any handler here runs. That ordering is
// the reason this plane may issue authorization: a request that reaches it has
// already been proven to come from the operator's own browser session. This
// module therefore adds no authentication of its own — a duplicate header check
// here would be a second, weaker copy of a guarantee the carrier already made.
//
// Nothing in this plane can be reached over a bare HTTP route, and no route here
// accepts a caller-supplied identity.
//
// Registration constraints of `ctx.connection.fetch.register` (native
// `@deepseek-ai/dsh-client-connection`, 0.2.0-rc.2):
//
//   * `path` is an absolute path that must resolve below `/api`; a path without
//     that prefix is rejected by the harness.
//   * `methods` may only contain `GET`, `HEAD` and `POST`.
//   * `requestBody` is only `buffered` or `streaming` — there is no `none` mode,
//     and the bridge always hands the handler a `Request` object.
//   * routes are keyed by exact path, so the same path may be registered once.
//     A second registration of one path throws.
//
// Consequences encoded below: every exact path appears exactly once, and a path
// that needs both a read and a write carries both methods and dispatches on
// `request.method` itself. All routes declare `buffered`: the bodies here are
// small JSON control documents, and streaming would buy nothing but an
// unbounded read.

import { dirname, isAbsolute, join, resolve } from 'node:path';
import { publicSettings, resolveEffectiveConfig } from '../config/settings.js';
import { RUNTIME_POLICY_CODES } from '../config/runtime-policy.js';
import { isTrustedFullAccessGateOpen } from '../runtime/sandbox.js';
import { redactDeep } from '../config/redact.js';
import { describeCatalog } from '../model/routing.js';
import { listNativeProviderCatalog } from '../model/native-catalog.js';
import { CODEX_ACTIONS, publicCodexStatus, runCodexAction } from '../codex/installer.js';
import { ANTIGRAVITY_ACTIONS, publicAntigravityStatus } from '../antigravity/installer.js';
import { classifyError, HttpError, jsonResponse, readJsonRequest } from '../http/respond.js';
import { recordedPathIsMasked, sameRecordedDirectory } from '../jobs/continuation-identity.js';
import { indexTaskRelations } from '../jobs/task-tree.js';
import { PLAN_CODES, readLegacyPlans } from '../jobs/plan-store.js';
import {
  assertIsolatedStorageDeletable,
  cleanupOverview,
  runCleanup,
} from '../jobs/record-cleanup.js';
import {
  SlotPool,
  deleteIsolatedRepoStore,
  deleteIsolatedSlot,
  inspectIsolatedStorage,
} from '../workspace/placement/index.js';
import { fallbackSlotRoot, windowsDriveSlotRoot } from '../workspace/placement/store.js';

/**
 * Route prefix, already below `/api` because the native exact-route registry
 * validates that prefix itself. A full URL is therefore `/api/dsh-delegate/...`.
 */
export const USER_PLANE_PREFIX = '/api/dsh-delegate';

// Task operations resolve the owner from server state, never from request JSON.
export const USER_PLANE_PLAN_CONNECTION_ID = 'local-mcp';

/** Body mode every user-plane route declares. Only `buffered`/`streaming` exist. */
const BODY_MODE = 'buffered';

/** Methods the native registry accepts on an exact fetch route. */
export const ALLOWED_METHODS = Object.freeze(['GET', 'HEAD', 'POST']);

/**
 * Build the authenticated user-plane fetch routes.
 * @param {object} deps - `settings`, `auth`, `engine`, `llm`, `logger`, `describeRuntime`.
 * @returns {Array<{ path: string, methods: string[], requestBody: string, fetch: Function }>} routes.
 */
export function userPlaneRoutes(deps) {
  return [
    {
      path: `${USER_PLANE_PREFIX}/status`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async () => {
        return jsonResponse(200, {
          ok: true,
          delegation: deps.engine.posture(),
          runtime: deps.describeRuntime?.(),
        });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/native-providers`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async () => {
        const result = await listNativeProviderCatalog(deps.llm);
        return jsonResponse(200, { ok: true, ...result });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/delegation`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        if (typeof body.enabled !== 'boolean') {
          throw new HttpError(400, 'DELEGATION_SWITCH_INVALID', 'enabled must be a boolean');
        }
        // Closing the gate takes effect before disk I/O so no new task can slip
        // through while the setting is being persisted; active tasks are aborted.
        if (body.enabled === false) deps.engine.setDelegationEnabled(false);
        const settings = await deps.settings.setDelegationEnabled(body.enabled);
        if (body.enabled === true) deps.engine.setDelegationEnabled(settings.delegationEnabled);
        return jsonResponse(200, { ok: true, delegation: deps.engine.posture() });
      },
    },
    // One narrow route for the two silence thresholds.
    //
    // It is on the AUTHENTICATED operator plane, like every other settings write, and
    // it is the only place a monitoring edit can enter. The MCP surface never gains a
    // settings write: this route is reachable only from the operator's own page, and
    // it cannot widen an authorization, a grant, a switch, a provider or an isolation
    // mode — `setMonitoring` validates its own block and rewrites nothing else.
    {
      path: `${USER_PLANE_PREFIX}/monitoring`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        if (body.monitoring === undefined) {
          throw new HttpError(400, 'MONITORING_MISSING', 'a monitoring block is required');
        }
        // `setMonitoring` refuses an invalid block with a `MONITORING_*` code. That
        // code is the validator's, and the shared error translator would render an
        // unlisted code as a 500; a refused TIMER is the caller's mistake, so it is
        // re-thrown here as a 400 that keeps the original code and its field details.
        // Nothing is written when this throws.
        let committed;
        try {
          committed = await deps.settings.setMonitoring(body.monitoring);
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : '';
          if (!code.startsWith('MONITORING_')) throw error;
          throw new HttpError(400, code, String(error?.message ?? 'the monitoring block is invalid'), error?.details ?? {});
        }
        return jsonResponse(200, {
          ok: true,
          monitoring: { ...committed.monitoring },
          // The whole document is returned too, because the page adopts it after a
          // narrow save and must not have to issue a second read to stay truthful.
          settings: publicSettings(committed),
        });
      },
    },
    // The authenticated operator plane can update TaskBridge execution preferences
    // without replacing providers or the delegation switch.
    {
      path: `${USER_PLANE_PREFIX}/execution`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        if (body.execution === undefined) {
          throw new HttpError(400, 'EXECUTION_SETTINGS_MISSING', 'an execution block is required');
        }
        // A refused block is the caller's mistake, not a server fault: the shared
        // translator would render the validator's unlisted code as a 500, so it is
        // re-thrown here as a 400 that keeps the original code and its field details.
        // Nothing is written when this throws.
        let committed;
        try {
          committed = await deps.settings.setExecution(body.execution);
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : '';
          if (!code.startsWith('EXECUTION_')) throw error;
          throw new HttpError(400, code, String(error?.message ?? 'the execution block is invalid'), error?.details ?? {});
        }
        return jsonResponse(200, {
          ok: true,
          execution: { ...committed.execution },
          // The whole document is returned too, because the page adopts it after a
          // narrow save and must not have to issue a second read to stay truthful.
          settings: publicSettings(committed),
        });
      },
    },
    // One path, two methods. `GET` reads the stored document, `POST` replaces it.
    // There is deliberately no `PUT`: the native registry cannot express it.
    {
      path: `${USER_PLANE_PREFIX}/settings`,
      methods: ['GET', 'POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const method = String(request.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          const settings = await deps.settings.read();
          return jsonResponse(200, {
            ok: true,
            settings: publicSettings(settings),
            // Stated in the payload so a client cannot infer it wrongly.
            secrets: { stored: 'credential-seam-only', values_returned: false },
          });
        }
        if (method !== 'POST') return methodRefusal(request, ['GET', 'POST']);
        const body = await readJsonRequest(request);
        if (body.settings === undefined) {
          throw new HttpError(400, 'SETTINGS_MISSING', 'a settings document is required');
        }
        const committed = await deps.settings.replaceConfiguration(body.settings);
        return jsonResponse(200, { ok: true, settings: publicSettings(committed) });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/catalog`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const settings = await deps.settings.read();
        const effective = settings.providers.length === 0
          ? null
          : resolveEffectiveConfig(settings, { projectPath: body.projectPath ?? null });
        if (body.effectiveOnly === true) return jsonResponse(200, { ok: true, effective });
        // Every row must name the route the harness actually serves. A catalog
        // built from public profile ids alone would describe routes that were
        // never registered — and would silently agree with an *ambient* route of
        // the same name (`relay`, `workbuddy`) that this plugin does not own.
        const resolved = await resolveRoutesForCatalog(deps, settings);
        const catalog = await describeCatalog(deps, settings.providers, {
          signal: body.signal,
          routes: resolved.routes,
        });
        return jsonResponse(200, {
          ok: true,
          catalog,
          effective,
          // `null` when every configured provider was mapped. A non-null value
          // means no row can be trusted as routable, and says why.
          registration: resolved.error,
          secrets: { values_returned: false },
        });
      },
    },
    // ---- task records ------------------------------------------------------
    // The operator's task list is the *live engine plus the durable archive*.
    //
    // A restart begins with an empty engine (that is the whole point of the
    // execution plane's restart story), so a user-plane list built from
    // `engine.list()` alone would report "no tasks" while the history document on
    // disk still holds every finished job. These two read routes therefore
    // project `HistoryStore.load()` alongside the engine, with three rules:
    //
    //   * live wins on collision. A record the engine still holds under the same
    //     `taskId` is returned unchanged, so an in-process task can never be
    //     replaced by its own stored copy (which lags the engine: history is
    //     written at terminal time, while the engine view carries prompt,
    //     acceptance and later bookkeeping). Archived records are shallow copies
    //     of detached loaded views, so nothing here writes through to the store.
    //   * archived is a marker, not a state. A persisted-only record is returned
    //     with `archived: true` and keeps the state the store normalized it to —
    //     `pending`/`running` already became `interrupted`
    //     (`error.code = JOB_INTERRUPTED_RESTART`) at load time, and that
    //     normalization is consumed as-is, never re-derived or "upgraded" here.
    //   * archived records are sealed. Nothing in this plane may create a
    //     controller, an agent, a workspace lease, an authorization or a token
    //     from them, so `/tasks/cancel` refuses an archived id outright rather
    //     than letting the engine's own `JOB_NOT_OK` path decide, and the
    //     projection is read-only in both directions: it neither dispatches work
    //     nor rewrites the document.
    //
    // Removal of those records is its own route (`POST /tasks/cleanup`, below). The
    // list only PUBLISHES, per execution chain, whether that chain may be removed;
    // it never deletes anything, so refreshing the page cannot destroy a record.
    //
    // A history document that cannot be read is a *visible refusal*, never an
    // empty success: answering `tasks: []` for an unreadable archive would tell
    // an operator that nothing ever ran.
    //
    // This is the authenticated user plane only. The execution plane's
    // `/tasks`, `/tasks/get` and `/tasks/cancel` are untouched: an external
    // connection still sees exactly its own in-memory tasks, and a new
    // connection never sees another connection's or a previous process's work.
    {
      path: `${USER_PLANE_PREFIX}/tasks`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const url = new URL(request.url, 'http://localhost');
        const connectionId = url.searchParams.get('connectionId') ?? undefined;
        const { tasks, chains, legacyPlans, cleanupAvailable, cleanupError, history, plans } = await readTaskRecords(deps, { connectionId });
        return jsonResponse(200, {
          ok: true,
          tasks: await restoreSidebarSessionIds(tasks, deps.sessionStore),
          chains,
          legacyPlans,
          cleanupAvailable,
          cleanupError,
          history,
          plans,
        });
      },
    },
    // The session-placement map, narrowed to the fields the sidebar's grouped
    // workspaces view needs to PROVE which real DSH sessions this plugin created.
    //
    // It exists because the grouped view runs in the browser, where a task record may
    // already have been cleaned or hidden, while the durable map is the one document
    // that still says "TaskBridge drove session X in workspace Y for source path S".
    // Without it, a session whose records are gone has to be guessed at — and that is
    // exactly the guess the sidebar must never make.
    //
    // What crosses the boundary is identity only, and it is the map's own field list
    // (`RECORD_FIELDS`): task/source/execution paths, their digests, the Workspace,
    // the Session, the isolation and the managed-tree facts. Never a prompt, a
    // transcript, a model output, a token or a credential — none of them is in the
    // document. This route is a read: it writes nothing and drives nothing.
    {
      path: `${USER_PLANE_PREFIX}/session-map`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async () => {
        const store = deps.sessionStore ?? null;
        if (store === null || store === undefined || typeof store.list !== 'function') {
          throw new HttpError(
            503,
            'SESSION_MAP_UNAVAILABLE',
            'this deployment keeps no task-to-conversation identity, so the sidebar cannot be grouped by it',
          );
        }
        let rows;
        try {
          rows = await store.list();
        } catch (error) {
          throw new HttpError(
            503,
            'SESSION_MAP_UNREADABLE',
            'the stored task-to-conversation identity could not be read',
            { cause: typeof error?.code === 'string' ? error.code : 'SESSION_MAP_UNREADABLE' },
          );
        }
        return jsonResponse(200, { ok: true, sessions: projectSessionMap(rows) });
      },
    },
    // Retired S3 native workspace cleanup & S1 display archive routes: fail explicitly with 410, zero writes.
    {
      path: `${USER_PLANE_PREFIX}/workspaces/empty-preview`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async () => {
        throw new HttpError(410, 'WORKSPACE_CLEANUP_RETIRED', 'empty DSH workspace cleanup is retired; manage native workspaces directly in DSH', { retired: true });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/workspaces/cleanup-empty`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async () => {
        throw new HttpError(410, 'WORKSPACE_CLEANUP_RETIRED', 'empty DSH workspace cleanup is retired; manage native workspaces directly in DSH', { retired: true });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/tasks/display-archive`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async () => {
        throw new HttpError(410, 'TASK_DISPLAY_ARCHIVE_RETIRED', 'task tree display archiving is retired in TaskBridge 2.0', { retired: true });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/tasks/get`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
        if (taskId === '') {
          throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
        }
        const live = engineRecord(deps, taskId);
        if (live !== null) {
          return jsonResponse(200, {
            ok: true,
            task: { ...live, archived: false, live: true },
            history: historyStatus(null),
          });
        }
        // Only the engine's own "no such task" may fall through to the archive.
        // Any other engine failure (disposed, internal) is a real failure and is
        // propagated unchanged: reporting it as "archived task not found" would
        // hide a broken engine behind a 404.
        const { jobs } = await loadArchive(deps);
        const archived = jobs.find((job) => job.taskId === taskId) ?? null;
        if (archived === null) {
          throw new HttpError(404, 'JOB_TASK_NOT_FOUND', 'no such task', { taskId });
        }
        // The prompt is not in the archive by design (`HistoryStore` never stores
        // it), so the response says so rather than leaving a silent gap.
        return jsonResponse(200, {
          ok: true,
          task: { ...archivedRecord(deps, archived), prompt: null, promptArchived: false },
          history: historyStatus({ available: true, archived: jobs.length }),
        });
      },
    },
    // S1: active plan writes are retired (POST -> 410); on-demand read-only legacy plans stay inspectable via GET.
    {
      path: `${USER_PLANE_PREFIX}/plans`,
      methods: ['GET', 'POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const method = String(request.method ?? 'GET').toUpperCase();
        if (method === 'POST') {
          throw new HttpError(410, PLAN_CODES.retired, 'active plan management is retired in TaskBridge 2.0; manage plans in the host', { retired: true });
        }
        if (method !== 'GET') return methodRefusal(request, ['GET', 'POST']);
        const planState = await loadPlans(deps);
        return jsonResponse(200, {
          ok: true,
          readOnly: true,
          nodes: planState.nodes,
          count: planState.nodes.length,
        });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/tasks/cleanup`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const outcome = await runCleanup(deps, body);
        return jsonResponse(200, { ok: true, ...outcome });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/tasks/cleanup-orphans`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async () => {
        throw new HttpError(410, 'ORPHAN_CLEANUP_RETIRED', 'orphan DSH session cleanup is retired; manage native sessions directly in DSH', { retired: true });
      },
    },
    // ---- isolated workspace storage & D7 migration controls (Spec §5.7, §10.4) --
    {
      path: `${USER_PLANE_PREFIX}/isolation/slots`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async () => {
        const roots = await candidateIsolationSlotRoots(deps);
        const overview = await inspectIsolatedStorage(roots);
        return jsonResponse(200, { ok: true, ...overview });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/isolation/slots/delete`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const repoDir = typeof body.repoDir === 'string' ? body.repoDir.trim() : '';
        const slotId = typeof body.slotId === 'string' ? body.slotId.trim() : '';
        if (repoDir === '' || slotId === '') {
          throw new HttpError(400, 'ISOLATION_CLEANUP_INVALID', 'repoDir and slotId are required');
        }
        const verifiedRepoDir = await resolveKnownIsolatedRepoDir(deps, repoDir);
        const pool = deps.engine?.slotPool ?? deps.slotPool ?? new SlotPool();
        const outcome = await deleteIsolatedSlot(pool, verifiedRepoDir, slotId, {
          beforeDelete: () => assertIsolatedStorageDeletable(deps, { repoDir: verifiedRepoDir, slotId }),
        });
        return jsonResponse(200, { ok: true, ...outcome });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/isolation/store/delete`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const repoDir = typeof body.repoDir === 'string' ? body.repoDir.trim() : '';
        if (repoDir === '' || body.confirm !== true) {
          throw new HttpError(
            400,
            'ISOLATION_CLEANUP_INVALID',
            'repoDir and confirm: true are required to delete a repository Store',
          );
        }
        const verifiedRepoDir = await resolveKnownIsolatedRepoDir(deps, repoDir);
        const pool = deps.engine?.slotPool ?? deps.slotPool ?? new SlotPool();
        const outcome = await deleteIsolatedRepoStore(pool, verifiedRepoDir, {
          beforeDelete: () => assertIsolatedStorageDeletable(deps, { repoDir: verifiedRepoDir, slotId: null }),
        });
        return jsonResponse(200, { ok: true, ...outcome });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/isolation/migration-action`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const action = typeof body.action === 'string' ? body.action.trim() : '';
        if (action !== 'keep' && action !== 'revert-shared') {
          throw new HttpError(400, 'ISOLATION_SETTINGS_INVALID', 'action must be "keep" or "revert-shared"', {
            field: 'action',
          });
        }
        const committed = await deps.settings.applyIsolationMigrationAction(action);
        return jsonResponse(200, { ok: true, action, settings: publicSettings(committed) });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/tasks/verify-on-host`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const { taskId, candidate } = body;
        if (Object.keys(body).some((key) => key !== 'taskId' && key !== 'candidate')
          || typeof taskId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(taskId)
          || typeof candidate !== 'string' || !/^[0-9a-f]{64}$/u.test(candidate)) {
          throw new HttpError(400, 'HOST_VERIFICATION_INVALID', 'taskId and the approved candidate digest are required');
        }
        const result = await deps.engine.verifyOnHost({
          taskId, candidate, signal: request.signal,
          connectionId: await deps.engine.operatorTaskOwner?.(taskId) ?? USER_PLANE_PLAN_CONNECTION_ID,
        });
        return jsonResponse(200, { ok: true, ...result });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/tasks/cancel`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const body = await readJsonRequest(request);
        const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
        if (taskId === '') {
          throw new HttpError(400, 'TASK_ID_REQUIRED', 'taskId is required');
        }
        // An archived task has no run behind it: no controller, no leases and no
        // authorization survive a restart, so "cancel" could only mark a record.
        // The live engine is consulted first (it throws its own not-found), and
        // an id that exists only in the archive is refused explicitly.
        const live = engineRecord(deps, taskId);
        if (live === null) {
          const { jobs } = await loadArchive(deps);
          if (jobs.some((job) => job.taskId === taskId)) {
            throw new HttpError(
              409,
              'JOB_ARCHIVED_TASK',
              'the task exists only in durable history; it has no live run to cancel and was not resubmitted',
              { taskId, archived: true },
            );
          }
        }
        const task = await deps.engine.cancel(taskId, 'operator');
        return jsonResponse(200, { ok: true, task });
      },
    },

    // ---- Codex integration -------------------------------------------------
    // Two routes, both on the authenticated operator plane because both are
    // operator actions about a *host-side* file (Codex's own config), not about
    // this plugin's document.
    //
    //   GET  /codex  — read-only diagnosis. It never writes, and it is the only
    //                  way the page learns what is installed.
    //   POST /codex  — one explicit action: `install`, `repair` or `remove`.
    //
    // Nothing here runs on plugin load, and no action enables the delegation
    // switch: installing a Codex agent is a separate decision from authorizing
    // local dispatch, and the response reports the switch state without changing it.
    {
      path: `${USER_PLANE_PREFIX}/codex`,
      methods: ['GET', 'POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const method = String(request.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          const outcome = await runCodexIntegration(deps, 'status');
          return jsonResponse(200, { ok: true, ...outcome });
        }
        if (method !== 'POST') return methodRefusal(request, ['GET', 'POST']);
        const body = await readJsonRequest(request);
        const action = typeof body.action === 'string' ? body.action.trim() : '';
        if (!CODEX_ACTIONS.includes(action) || action === 'status') {
          throw new HttpError(
            400,
            'CODEX_ACTION_INVALID',
            `action must be one of ${CODEX_ACTIONS.filter((entry) => entry !== 'status').join(', ')}`,
            { allowed: CODEX_ACTIONS.filter((entry) => entry !== 'status') },
          );
        }
        const outcome = await runCodexIntegration(deps, action);
        deps.logger?.info?.('dsh-delegate: Codex integration action applied', {
          action,
          changed: outcome.changed,
          refused: outcome.refused.map((entry) => entry.code),
        });
        return jsonResponse(200, { ok: true, ...outcome });
      },
    },

    {
      path: USER_PLANE_PREFIX + '/claude-code',
      methods: ['GET', 'POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const method = String(request.method ?? 'GET').toUpperCase();
        if (!['GET', 'POST'].includes(method)) return methodRefusal(request, ['GET', 'POST']);
        const action = method === 'GET' ? 'status' : (await readJsonRequest(request)).action;
        if (method === 'POST' && !['install', 'repair', 'remove'].includes(action)) {
          throw new HttpError(400, 'CLAUDE_ACTION_INVALID', 'Select install, repair or remove.');
        }
        if (!deps.claudeCode) throw new HttpError(503, 'CLAUDE_UNAVAILABLE', 'Claude Code integration unavailable.');
        try {
          const outcome = await deps.claudeCode.run(action);
          return jsonResponse(200, { ok: true, ...redactDeep(outcome) });
        } catch (error) {
          const code = /^CLAUDE_[A-Z_]+$/u.test(error?.code) ? error.code : 'CLAUDE_INTEGRATION_FAILED';
          throw new HttpError(409, code, 'Claude Code configuration unavailable or changed. Refresh the integration.');
        }
      },
    },

    // ---- Antigravity integration -------------------------------------------
    // Same authenticated operator plane contract as `/codex`:
    //   GET  /antigravity — read-only diagnosis (never writes);
    //   POST /antigravity — explicit `install`, `repair` or `remove`.
    {
      path: `${USER_PLANE_PREFIX}/antigravity`,
      methods: ['GET', 'POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const method = String(request.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          const outcome = await runAntigravityIntegration(deps, 'status');
          return jsonResponse(200, { ok: true, ...outcome });
        }
        if (method !== 'POST') return methodRefusal(request, ['GET', 'POST']);
        const body = await readJsonRequest(request);
        const action = typeof body.action === 'string' ? body.action.trim() : '';
        if (!ANTIGRAVITY_ACTIONS.includes(action) || action === 'status') {
          throw new HttpError(
            400,
            'ANTIGRAVITY_ACTION_INVALID',
            `action must be one of ${ANTIGRAVITY_ACTIONS.filter((entry) => entry !== 'status').join(', ')}`,
            { allowed: ANTIGRAVITY_ACTIONS.filter((entry) => entry !== 'status') },
          );
        }
        const outcome = await runAntigravityIntegration(deps, action);
        deps.logger?.info?.('dsh-delegate: Antigravity integration action applied', {
          action,
          changed: outcome.changed,
          refused: outcome.refused.map((entry) => entry.code),
        });
        return jsonResponse(200, { ok: true, ...outcome });
      },
    },
    // Trusted shared full-access policy (local machine-private `runtime-policy.json`).
    // Authenticated operator user-plane only; MCP/execution plane is strictly read-only.
    {
      path: `${USER_PLANE_PREFIX}/runtime-policy`,
      methods: ['GET'],
      requestBody: BODY_MODE,
      fetch: async () => {
        const store = deps.runtimePolicy ?? deps.engine?.runtimePolicy ?? null;
        const runtime = deps.describeRuntime?.() ?? {};
        const gateOpen = runtime.trustedFullAccessGateOpen === true || isTrustedFullAccessGateOpen(deps);
        const fullPresetAvailable = runtime.fullPresetAvailable === true;
        if (!store) {
          return jsonResponse(200, {
            ok: true,
            available: false,
            trustedFullAccessGateOpen: gateOpen,
            fullPresetAvailable,
            trustedFullAccessAvailable: false,
            revision: 0,
            projects: [],
          });
        }
        const snap = await store.snapshot({ tolerateCorrupted: true });
        return jsonResponse(200, {
          ok: true,
          available: true,
          trustedFullAccessGateOpen: gateOpen,
          fullPresetAvailable,
          trustedFullAccessAvailable: gateOpen && fullPresetAvailable,
          ...snap,
        });
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/runtime-policy/grant`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const store = deps.runtimePolicy ?? deps.engine?.runtimePolicy ?? null;
        if (!store) {
          throw new HttpError(503, 'RUNTIME_POLICY_UNAVAILABLE', 'trusted project policy storage is unavailable');
        }
        const runtime = deps.describeRuntime?.() ?? {};
        const gateOpen = runtime.trustedFullAccessGateOpen === true || isTrustedFullAccessGateOpen(deps);
        if (!gateOpen) {
          throw new HttpError(
            409,
            RUNTIME_POLICY_CODES.gateDisabled,
            'shared trusted full-access is disabled while the full-access gate is closed',
            { gateOpen: false },
          );
        }
        const body = await readJsonRequest(request);
        const sourcePath = typeof body.sourcePath === 'string' ? body.sourcePath.trim() : '';
        if (sourcePath === '' || !isAbsolute(sourcePath)) {
          throw new HttpError(400, 'RUNTIME_POLICY_PATH_INVALID', 'sourcePath must be an absolute path to a Git checkout root');
        }
        if (body.confirmedRisk !== true) {
          throw new HttpError(400, 'RUNTIME_POLICY_CONFIRMATION_REQUIRED', 'explicit risk confirmation (confirmedRisk: true) is required');
        }
        const expectedRevision = Number.isSafeInteger(body.expectedRevision) ? body.expectedRevision : undefined;
        const result = await store.grantProject(sourcePath, { expectedRevision, runGit: deps.runGit });
        deps.logger?.info?.('dsh-delegate: granted trusted shared full-access', { sourcePath: result.grant.sourcePath, authRevision: result.grant.authRevision });
        return jsonResponse(200, result);
      },
    },
    {
      path: `${USER_PLANE_PREFIX}/runtime-policy/revoke`,
      methods: ['POST'],
      requestBody: BODY_MODE,
      fetch: async (request) => {
        const store = deps.runtimePolicy ?? deps.engine?.runtimePolicy ?? null;
        if (!store) {
          throw new HttpError(503, 'RUNTIME_POLICY_UNAVAILABLE', 'trusted project policy storage is unavailable');
        }
        const body = await readJsonRequest(request);
        const sourcePath = typeof body.sourcePath === 'string' ? body.sourcePath.trim() : '';
        if (sourcePath === '' || !isAbsolute(sourcePath)) {
          throw new HttpError(400, 'RUNTIME_POLICY_PATH_INVALID', 'sourcePath must be an absolute path');
        }
        const expectedRevision = Number.isSafeInteger(body.expectedRevision) ? body.expectedRevision : undefined;
        const reason = typeof body.reason === 'string' ? body.reason : 'operator-revoked';
        const outcome = typeof deps.engine?.revokeProjectFullAccess === 'function'
          ? await deps.engine.revokeProjectFullAccess(sourcePath, { reason, expectedRevision })
          : await store.revokeProject(sourcePath, { reason, expectedRevision });
        deps.logger?.info?.('dsh-delegate: revoked trusted shared full-access', {
          sourcePath: outcome.sourcePath,
          revokedCount: outcome.revokedCount,
          abortedTaskIds: outcome.abortedTaskIds ?? [],
        });
        return jsonResponse(200, outcome);
      },
    },

  ];
}

// ---- Codex integration ------------------------------------------------------

/**
 * Run one Codex integration action and shape the answer for the settings page.
 *
 * The three facts an operator needs are kept apart on purpose, because they fail
 * independently and mean different things:
 *
 *   * `agent`  — the custom agent file exists (and is ours);
 *   * `mcp`    — Codex is configured to launch this package's stdio MCP server;
 *   * `switch` — the DSH local-call switch, which this route never changes.
 *
 * A `status` read is refused for a bad `CODEX_HOME` rather than silently falling
 * back to the default: reporting on the wrong directory would be worse than
 * saying that the configured one is unusable.
 * @param {object} deps - dependency object with an optional `codex` seam.
 * @param {string} action - `status`, `install`, `repair` or `remove`.
 * @returns {Promise<object>} outcome with `changed`, `refused`, `codex` and `switch`.
 * @throws {HttpError} `CODEX_INTEGRATION_UNAVAILABLE` when no seam is wired.
 */
async function runCodexIntegration(deps, action) {
  const seam = deps.codex;
  if (seam === null || seam === undefined || typeof seam.run !== 'function' || typeof seam.status !== 'function') {
    throw new HttpError(
      503,
      'CODEX_INTEGRATION_UNAVAILABLE',
      'this host does not expose the Codex integration, so nothing can be installed or reported',
    );
  }
  if (deps.codexStartupRefresh) {
    try { await deps.codexStartupRefresh; } catch { /* startup refresh logs its own warning */ }
  }
  let outcome;
  try {
    outcome = action === 'status' ? await seam.status() : await seam.run(action);
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'CODEX_INTEGRATION_FAILED';
    // The installer's own refusals carry a bounded details object; a filesystem
    // error does not, and its message may contain a path but never a secret.
    throw new HttpError(
      code === 'CODEX_HOME_INVALID' ? 400 : code === 'CODEX_CONFIG_UNSUPPORTED' ? 409 : 500,
      code,
      typeof error?.message === 'string' ? error.message : 'the Codex integration action failed',
      error?.details !== undefined && error.details !== null ? error.details : {},
    );
  }
  const switchPosture = typeof deps.engine?.posture === 'function' ? deps.engine.posture() : null;
  return {
    action,
    changed: Array.isArray(outcome?.changed) ? outcome.changed : [],
    refused: Array.isArray(outcome?.refused) ? outcome.refused : [],
    // `publicCodexStatus` drops the internal `agent.expect` bytes, which exist only
    // for the installer's own compare-before-write step.
    codex: redactDeep(publicCodexStatus(outcome?.status ?? {})),
    // Reported, never written: installing the agent must not authorize dispatch.
    switch: {
      authorized: switchPosture?.authorized === true,
      mode: switchPosture?.mode ?? 'switch',
      reason: switchPosture?.reason ?? null,
      changedByThisAction: false,
    },
  };
}

async function runAntigravityIntegration(deps, action) {
  const seam = deps.antigravity;
  if (seam === null || seam === undefined || typeof seam.run !== 'function' || typeof seam.status !== 'function') {
    throw new HttpError(
      503,
      'ANTIGRAVITY_INTEGRATION_UNAVAILABLE',
      'this host does not expose the Antigravity integration, so nothing can be installed or reported',
    );
  }
  if (deps.antigravityStartupRefresh) {
    try { await deps.antigravityStartupRefresh; } catch { /* startup refresh logs its own warning */ }
  }
  let outcome;
  try {
    outcome = action === 'status' ? await seam.status() : await seam.run(action);
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'ANTIGRAVITY_INTEGRATION_FAILED';
    throw new HttpError(
      code === 'ANTIGRAVITY_HOME_INVALID' ? 400 : code === 'ANTIGRAVITY_PATH_CONFLICT' ? 409 : 500,
      code,
      typeof error?.message === 'string' ? error.message : 'the Antigravity integration action failed',
      error?.details !== undefined && error.details !== null ? error.details : {},
    );
  }
  const switchPosture = typeof deps.engine?.posture === 'function' ? deps.engine.posture() : null;
  return {
    action,
    changed: Array.isArray(outcome?.changed) ? outcome.changed : [],
    refused: Array.isArray(outcome?.refused) ? outcome.refused : [],
    antigravity: redactDeep(publicAntigravityStatus(outcome?.status ?? {})),
    switch: {
      authorized: switchPosture?.authorized === true,
      mode: switchPosture?.mode ?? 'switch',
      reason: switchPosture?.reason ?? null,
      changedByThisAction: false,
    },
  };
}

// ---- task-record projection (live engine + durable archive) ----------------

/**
 * Read the durable archive, or throw an `HttpError` that says so.
 *
 * Three postures, deliberately distinct:
 *
 *   * no store injected — the archive is simply absent, and the response says
 *     so instead of implying that nothing was ever persisted;
 *   * an empty document — a real, successful empty archive;
 *   * a refused document — a 503 carrying the store's own code
 *     (`HISTORY_MALFORMED`, `HISTORY_UNREADABLE`, …). Never an empty success:
 *     `load()` rejects for exactly this case, and swallowing it would report
 *     "your tasks are gone" for "this file cannot be read".
 * @param {object} deps - dependency object with an optional `history` store.
 * @returns {Promise<{ available: boolean, jobs: object[], code: string | null }>} archive state.
 * @throws {HttpError} `JOB_HISTORY_UNREADABLE` when the document is refused.
 */
async function loadArchive(deps) {
  const store = deps.history;
  if (store === null || store === undefined || typeof store.load !== 'function') {
    return { available: false, jobs: [], code: 'HISTORY_UNAVAILABLE' };
  }
  try {
    const jobs = await store.load();
    return { available: true, jobs: Array.isArray(jobs) ? jobs : [], code: null };
  } catch (error) {
    deps.logger?.warn?.('dsh-delegate: durable task history could not be read', error?.code ?? 'HISTORY_UNREADABLE');
    throw new HttpError(
      503,
      'JOB_HISTORY_UNREADABLE',
      'the durable task history could not be read, so archived tasks are not shown',
      {
        // A history refusal is a code, not a secret; the document text is not.
        cause: typeof error?.code === 'string' ? error.code : 'HISTORY_UNREADABLE',
      },
    );
  }
}

/**
 * Describe the archive section of a task response.
 * @param {{ available: boolean, archived: number, reason?: string } | null} status - archive state, or null when it was not read.
 * @returns {{ available: boolean, archived: number, unreadable: boolean, reason?: string }} bounded status.
 */
function historyStatus(status) {
  if (status === null || status === undefined) return { available: false, archived: 0, unreadable: false };
  return status.available
    ? { available: true, archived: status.archived, unreadable: false }
    : { available: false, archived: 0, unreadable: false, reason: status.reason ?? 'HISTORY_UNAVAILABLE' };
}

/**
 * The engine's own view of one task, or `null` when the engine does not know it.
 *
 * Only the engine's not-found code means "not live". Everything else — a disposed
 * engine, an internal failure — is re-thrown, because a broken engine must not be
 * mistaken for an empty one and then papered over by the archive.
 * @param {object} deps - dependency object with `engine`.
 * @param {string} taskId - task id.
 * @returns {object | null} live view, including the prompt for the operator.
 */
function engineRecord(deps, taskId) {
  try {
    return deps.engine.get(taskId, { includePrompt: true });
  } catch (error) {
    if (error?.code === 'JOB_TASK_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * Mark a stored record as archive-only without touching the stored object.
 * @param {object} job - detached view returned by `HistoryStore.load()`.
 * @returns {object} a new object; nested blocks are the store's already-redacted ones.
 */
function archivedRecord(deps, job) {
  const view = typeof deps.engine.historyViewOf === 'function' ? deps.engine.historyViewOf(job) : job;
  return {
    ...view,
    // No live run exists, so there is nothing further to withhold or replay.
    archived: true,
    live: false,
  };
}

/**
 * Merge live engine views with the durable archive into one newest-first list.
 *
 * Ordering is by creation time only; the task id breaks ties so the list is a
 * stable total order rather than dependent on merge order. `connectionId`
 * filtering is applied to both halves with the same equality rule the engine's
 * own `list()` uses, so the user plane cannot disagree with the execution plane
 * about which records belong to a connection.
 * @param {object} deps - dependency object with `engine` and optional `history`.
 * @param {object} [options] - `connectionId` to filter on.
 * @returns {Promise<{ tasks: object[], history: object }>} merged list and archive status.
 */
async function loadPlans(deps, options = {}) {
  const store = deps.plans ?? deps.engine?.plans ?? null;
  if (store === null || store === undefined || typeof store.load !== 'function') {
    return { available: false, nodes: [], code: 'PLAN_UNAVAILABLE' };
  }
  try {
    const nodes = await store.load(options.connectionId ? { connectionId: options.connectionId } : {});
    return { available: true, nodes: Array.isArray(nodes) ? nodes : [], code: null };
  } catch (error) {
    deps.logger?.warn?.('dsh-delegate: durable plan store could not be read', error?.code ?? 'PLAN_UNREADABLE');
    throw new HttpError(
      503,
      'PLAN_HISTORY_UNREADABLE',
      'the durable plan document could not be read, so task plans are not shown',
      { cause: typeof error?.code === 'string' ? error.code : 'PLAN_UNREADABLE' },
    );
  }
}

async function readTaskRecords(deps, options = {}) {
  const filtered = options.connectionId !== undefined && options.connectionId !== null;
  const live = deps.engine.list(filtered ? { connectionId: options.connectionId } : {});
  const archive = await loadArchive(deps);
  const planState = await loadPlans(deps, filtered ? { connectionId: options.connectionId } : {});
  const liveIds = new Set(live.map((task) => task.taskId));

  const merged = [];
  for (const task of live) {
    merged.push({ ...task, archived: false, live: true });
  }
  for (const job of archive.jobs) {
    if (liveIds.has(job.taskId)) continue;
    if (filtered && job.connectionId !== options.connectionId) continue;
    merged.push(archivedRecord(deps, job));
  }
  merged.sort(compareNewestFirst);
  const { chains, legacyPlanMap } = indexTaskRelations(merged, planState.nodes);

  // Attach read-only legacy plan metadata (title/conclusion) where a historical task references one.
  for (const chain of chains) {
    const legacyPlan = chain.planNodeId ? legacyPlanMap.get(chain.planNodeId) ?? null : null;
    if (legacyPlan) {
      chain.legacyPlan = {
        nodeId: legacyPlan.nodeId,
        title: legacyPlan.title ?? null,
        goalDescription: legacyPlan.goalDescription ?? null,
        hostAcceptance: legacyPlan.hostAcceptance ?? null,
      };
    }
  }

  let cleanupAvailable = false;
  let cleanupError = 'CLEANUP_UNAVAILABLE';
  if (deps.history !== null && deps.history !== undefined && typeof deps.history.deleteMany === 'function') {
    try {
      const overview = await cleanupOverview(deps);
      const byId = new Map((Array.isArray(overview.chains) ? overview.chains : []).map((entry) => [entry.chainId, entry]));
      for (const chain of chains) {
        const fact = byId.get(chain.chainId) ?? null;
        if (fact === null) continue;
        chain.cleanup = {
          eligible: fact.eligible === true,
          blockers: Array.isArray(fact.blockers) ? [...fact.blockers] : [],
        };
      }
      cleanupAvailable = true;
      cleanupError = null;
    } catch (error) {
      deps.logger?.warn?.('dsh-delegate: record cleanup facts could not be computed', error?.code ?? 'CLEANUP_UNAVAILABLE');
      cleanupAvailable = false;
      cleanupError = typeof error?.code === 'string' ? error.code : 'CLEANUP_UNAVAILABLE';
    }
  }

  return {
    tasks: merged,
    chains,
    legacyPlans: planState.nodes,
    cleanupAvailable,
    cleanupError,
    history: {
      available: archive.available,
      archived: archive.available ? archive.jobs.length : 0,
      unreadable: false,
      ...(archive.available ? {} : { reason: archive.code }),
    },
    plans: {
      available: planState.available,
      count: planState.available ? planState.nodes.length : 0,
      unreadable: false,
      readOnly: true,
      ...(planState.available ? {} : { reason: planState.code }),
    },
  };
}

// The identity fields the grouped sidebar needs, and nothing else. This is the
// session map's own field list narrowed to what a VIEW model consumes; an unknown
// future field on a stored row is dropped here rather than published by accident.
const SESSION_MAP_VIEW_FIELDS = Object.freeze([
  'taskId', 'sourcePath', 'executionPath', 'sourcePathDigest', 'executionPathDigest',
  'workspaceId', 'sessionId', 'isolation', 'worktreeId', 'worktreeState', 'updatedAt',
]);

/**
 * Project the session-placement map onto the grouped sidebar's view fields.
 *
 * A row that cannot name a session or a Workspace proves nothing about the sidebar, so
 * it is dropped instead of published half-formed: the browser would otherwise have to
 * decide what a partially usable row means, and the answer could only be a guess.
 * @param {unknown} rows - `SessionStore.list()` result.
 * @returns {object[]} bounded rows, newest first.
 */
function projectSessionMap(rows) {
  const usable = (Array.isArray(rows) ? rows : []).filter((row) => row !== null && typeof row === 'object'
    && typeof row.sessionId === 'string' && row.sessionId !== ''
    && typeof row.workspaceId === 'string' && row.workspaceId !== '');
  const projected = usable.map((row) => {
    const view = {};
    for (const field of SESSION_MAP_VIEW_FIELDS) {
      if (row[field] !== undefined) view[field] = row[field];
    }
    return view;
  });
  projected.sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0));
  return projected;
}

// Older review writes could drop the top-level session id while retaining the// placement and paths. Only the operator's task list needs this navigation link.
async function restoreSidebarSessionIds(tasks, sessionStore) {
  const needsLink = (task) => task.archived === true && task.sessionId == null
    && typeof task.execution?.conversation?.workspaceId === 'string';
  if (typeof sessionStore?.list !== 'function' || !tasks.some(needsLink)) return tasks;

  let identities;
  try {
    identities = new Map((await sessionStore.list()).map((identity) => [identity.taskId, identity]));
  } catch {
    return tasks;
  }

  return tasks.map((task) => {
    if (!needsLink(task)) return task;
    const identity = identities.get(task.taskId);
    const workspaceId = task.execution.conversation.workspaceId;
    if (!identity || workspaceId === '' || identity.workspaceId !== workspaceId
      || typeof identity.sessionId !== 'string' || identity.sessionId === '') return task;
    const sameSource = sameRecordedDirectory(
      { path: task.sourcePath, digest: task.sourcePathDigest },
      { path: identity.sourcePath, digest: identity.sourcePathDigest },
    );
    const sameExecution = sameRecordedDirectory(
      { path: task.executionWorkspacePath, digest: task.executionPathDigest },
      { path: identity.executionPath, digest: identity.executionPathDigest },
    );
    return sameSource && sameExecution ? { ...task, sessionId: identity.sessionId } : task;
  });
}

function compareNewestFirst(a, b) {
  const left = Number.isFinite(a?.createdAt) ? a.createdAt : -Infinity;
  const right = Number.isFinite(b?.createdAt) ? b.createdAt : -Infinity;
  if (left !== right) return right < left ? -1 : 1;
  const leftId = typeof a?.taskId === 'string' ? a.taskId : '';
  const rightId = typeof b?.taskId === 'string' ? b.taskId : '';
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

/**
 * Resolve the native route mapping for one snapshot, keeping the failure.
 *
 * Read paths (`/models`, `/catalog`) answer with a body rather than a thrown
 * refusal, so they need the *reason* a mapping does not exist. Returning `null`
 * routes — which is what an unguarded `ensureRoutes()` wrapper used to do — is
 * worse than failing: `describeCatalog` treats a missing map as "no mapping was
 * supplied" and falls back to the public profile id, so a provider whose
 * registration was refused would be reported under an ambient native route
 * (`relay`, `workbuddy`) that this plugin does not own. Here a failure is
 * carried explicitly and no route is ever invented.
 * @param {object} deps - dependency object with an optional `ensureRoutes`.
 * @param {object} settings - validated settings snapshot.
 * @param {string} operation - what was being attempted, for the message.
 * @returns {Promise<{ routes: Map<string, string> | null, error: { code: string, message: string } | null }>} outcome.
 */
async function resolveRoutes(deps, settings, operation) {
  if (typeof deps.resolveRoutes === 'function') {
    // Injected by the entry point, which decides how a failure is logged.
    return await deps.resolveRoutes(settings, operation);
  }
  if (typeof deps.ensureRoutes !== 'function') {
    return {
      routes: null,
      error: { code: 'PROVIDER_ROUTES_UNAVAILABLE', message: 'native provider routes cannot be registered in this host' },
    };
  }
  try {
    return { routes: await deps.ensureRoutes(settings), error: null };
  } catch (error) {
    deps.logger?.warn?.('dsh-delegate: provider route registration failed during', operation, error?.code ?? 'UNKNOWN');
    return {
      routes: null,
      error: {
        code: typeof error?.code === 'string' ? error.code : 'PROVIDER_ROUTES_UNAVAILABLE',
        message: 'the native provider routes could not be registered',
      },
    };
  }
}

/**
 * Route mapping for the whole-document catalog.
 *
 * A catalog of an empty provider list needs no registration at all, and
 * registering one would create native state as a side effect of a read. With
 * providers configured, so is the registration.
 * @param {object} deps - dependency object.
 * @param {object} settings - validated settings snapshot.
 * @returns {Promise<{ routes: Map<string, string> | null, error: object | null }>} outcome.
 */
async function resolveRoutesForCatalog(deps, settings) {
  if (settings.providers.length === 0) return { routes: new Map(), error: null };
  return await resolveRoutes(deps, settings, 'a catalog read');
}

/**
 * Refuse a method a multi-method path does not accept.
 *
 * The native carrier only forwards methods the route declared, but a handler can
 * also be invoked directly (tests, in-process callers, a future carrier that
 * relaxes method filtering), so each dispatcher states its own accepted set
 * rather than assuming the router filtered for it.
 * @param {Request} request - incoming request.
 * @param {string[]} allowed - methods this branch handles.
 * @returns {Response} 405 with an `Allow` header.
 */
function methodRefusal(request, allowed) {
  const method = String(request?.method ?? 'GET').toUpperCase();
  return jsonResponse(
    405,
    {
      ok: false,
      error: {
        code: 'USER_PLANE_METHOD_NOT_ALLOWED',
        message: `${method} is not allowed on ${new URL(request.url, 'http://localhost').pathname}`,
        details: { method, allowed },
      },
    },
    { allow: allowed.join(', ') },
  );
}

/**
 * Assert a route set is registrable on the native exact-route channel.
 *
 * This mirrors the constraints the harness enforces and adds the one it does not
 * check for us in a useful place: exact paths are unique. Running it before
 * registration turns a mid-registration throw (which would leave earlier routes
 * mounted and later ones missing) into a single clear refusal.
 * @param {Array<object>} routes - candidate routes.
 * @returns {Array<object>} the same routes when valid.
 * @throws {Error} when a route could not be registered.
 */
export function assertUserPlaneRoutes(routes) {
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new Error('dsh-delegate: the user plane declares no routes');
  }
  const seen = new Map();
  for (const route of routes) {
    const path = route?.path;
    if (typeof path !== 'string' || !path.startsWith('/api/')) {
      // The native registry resolves routes below `/api`; anything else is
      // silently unreachable or rejected outright.
      throw new Error(`dsh-delegate: user-plane route path ${JSON.stringify(path)} must start with "/api/"`);
    }
    if (seen.has(path)) {
      // Exact paths are keyed, so a duplicate is not "the same route twice" but a
      // guaranteed throw on the second registration.
      throw new Error(`dsh-delegate: user-plane route ${JSON.stringify(path)} is registered twice`);
    }
    seen.set(path, route);
    if (!Array.isArray(route.methods) || route.methods.length === 0) {
      throw new Error(`dsh-delegate: user-plane route ${JSON.stringify(path)} declares no methods`);
    }
    if (new Set(route.methods).size !== route.methods.length) {
      throw new Error(`dsh-delegate: user-plane route ${JSON.stringify(path)} repeats a method`);
    }
    for (const method of route.methods) {
      if (!ALLOWED_METHODS.includes(method)) {
        throw new Error(
          `dsh-delegate: user-plane route ${JSON.stringify(path)} declares ${JSON.stringify(method)}; only ${ALLOWED_METHODS.join('/')} are supported`,
        );
      }
    }
    if (route.requestBody !== 'buffered' && route.requestBody !== 'streaming') {
      throw new Error(
        `dsh-delegate: user-plane route ${JSON.stringify(path)} declares requestBody ${JSON.stringify(route.requestBody)}; only "buffered" or "streaming" are supported`,
      );
    }
    if (typeof route.fetch !== 'function') {
      throw new Error(`dsh-delegate: user-plane route ${JSON.stringify(path)} has no fetch handler`);
    }
  }
  return routes;
}

/**
 * Wrap a user-plane route set into a validated, error-handling dispatcher.
 *
 * Registration is per exact path on the native channel, so each route already
 * carries its own guard. This wrapper validates the set once and standardizes
 * failure rendering: an operator surface must answer with a JSON refusal, never
 * with a stack trace or a bare 500 page.
 * @param {object} deps - dependency object passed to {@link userPlaneRoutes}.
 * @returns {Array<object>} validated, wrapped routes.
 */
async function candidateIsolationSlotRoots(deps) {
  const roots = new Set();
  const add = (dir) => {
    if (typeof dir === 'string' && dir.trim() !== '' && isAbsolute(dir) && !recordedPathIsMasked(dir)) {
      roots.add(resolve(dir));
    }
  };
  const settings = await deps.settings?.read?.().catch(() => null);
  const explicitSlotRoot = settings?.isolation?.slotRoot
    ?? deps.placementOptions?.slotRoot
    ?? deps.engine?.deps?.placementOptions?.slotRoot
    ?? null;
  add(explicitSlotRoot);
  const dataDir = deps.dataDir ?? deps.engine?.deps?.dataDir ?? null;
  add(defaultFallbackSlotRootSafe(dataDir));

  const sourcePaths = [];
  if (settings?.projectOverrides && typeof settings.projectOverrides === 'object') {
    for (const projectPath of Object.keys(settings.projectOverrides)) sourcePaths.push(projectPath);
  }
  const live = typeof deps.engine?.list === 'function' ? deps.engine.list() : [];
  for (const task of live) {
    if (typeof task?.sourcePath === 'string') sourcePaths.push(task.sourcePath);
    if (typeof task?.placement?.slotPath === 'string') add(dirname(dirname(task.placement.slotPath)));
    if (typeof task?.placement?.storePath === 'string') add(dirname(dirname(task.placement.storePath)));
  }
  const historyStore = deps.history ?? deps.engine?.history ?? null;
  if (historyStore && typeof historyStore.load === 'function') {
    const rows = await historyStore.load().catch(() => []);
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row?.sourcePath === 'string') sourcePaths.push(row.sourcePath);
      if (typeof row?.placement?.slotPath === 'string') add(dirname(dirname(row.placement.slotPath)));
      if (typeof row?.placement?.storePath === 'string') add(dirname(dirname(row.placement.storePath)));
    }
  }
  if (process.platform === 'win32' && !explicitSlotRoot) {
    for (const sourcePath of sourcePaths) {
      if (!isAbsolute(sourcePath) || recordedPathIsMasked(sourcePath)) continue;
      const driveRoot = windowsDriveSlotRoot(sourcePath);
      if (driveRoot) add(driveRoot);
    }
  }
  return [...roots];
}

function defaultFallbackSlotRootSafe(dataDir) {
  return fallbackSlotRoot(dataDir);
}

async function resolveKnownIsolatedRepoDir(deps, requestedRepoDir) {
  const roots = await candidateIsolationSlotRoots(deps);
  const overview = await inspectIsolatedStorage(roots);
  const target = resolve(requestedRepoDir);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const matched = overview.repositories.find((repo) => fold(resolve(repo.repoDir)) === fold(target));
  if (!matched) {
    throw new HttpError(
      404,
      'ISOLATION_REPO_NOT_FOUND',
      'requested isolated repository directory was not found under any managed slot root',
      { repoDir: requestedRepoDir },
    );
  }
  return matched.repoDir;
}

export function wrapUserPlaneRoutes(deps) {
  const routes = userPlaneRoutes(deps);
  return assertUserPlaneRoutes(routes).map((route) => ({
    ...route,
    fetch: async (request) => {
      try {
        return await route.fetch(request);
      } catch (error) {
        const mapped = classifyError(error);
        deps.logger?.warn?.('dsh-delegate: user plane refusal', mapped.code);
        return jsonResponse(mapped.status, {
          ok: false,
          error: { code: mapped.code, message: mapped.message, details: redactDeep(mapped.details) },
        });
      }
    },
  }));
}
