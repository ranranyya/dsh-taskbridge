// Settings service: the one authority on validated configuration and on the
// effective snapshot a job runs under.
//
// Three layers compose here - global, project, per-job - and they compose in a
// fixed order with no implicit source beneath them. A missing provider is a
// refusal, never a substitution of a harness default, so an operator can always
// tell which model spent their tokens.
//
// Concurrency contract of SettingsService:
//
//   * Every read-modify-validate-save cycle runs entirely inside one serial
//     queue, so two concurrent edits to different blocks both survive. Reading
//     a field before entering the queue and replacing a whole snapshot
//     afterwards is exactly the lost-update bug this queue removes.
//   * The queue is recuperative: a rejected operation settles the tail to a
//     resolved promise, so the next operation still runs.
//   * Reads do not queue. They serve the cached immutable snapshot, which is
//     only replaced after a durable write, so a reader sees the old or the new
//     document, never a partial one. Concurrent first reads share one load.
//   * A queued operation must never call another queued mutator (that would
//     wait behind itself and never settle). Operations inside the queue use
//     `snapshot()` and `persistWithinQueue()`.
//   * Every snapshot handed out (read, resolution of a mutator, hook argument)
//     is deep-frozen, so an external caller cannot mutate service state.

import {
  DEFAULT_ISOLATION,
  DEFAULT_ISOLATION_LIMITS,
  DEFAULT_WORKER_SANDBOX_MODE,
  WORKSPACE_WRITE_SANDBOX_MODE,
  SETTINGS_FILE,
  SCHEMA_VERSION,
  defaultIsolationSettings,
  defaultSettings,
} from './defaults.js';
import { JsonDocument, deepFreeze } from './store.js';
import {
  ConfigError,
  canonicalProjectKey,
  extractCarryPathStrings,
  validateConversationSettings,
  validateExecutionSettings,
  validateIsolationSettings,
  validateJobOverrides,
  validateMonitoringSettings,
  validateProjectOverride,
  validateProviderProfile,
  validateSelection,
  validateSettings,
  validateWorkerSettings,
} from './validate.js';

/**
 * The conversation policy every run follows, frozen into each task snapshot.
 *
 * One sentence, in the task record, so a finished task can explain itself without
 * the reader consulting a setting: a new submission is a new conversation, and a
 * follow-up continues the thread named by `continueFromTaskId`.
 */
export const CONVERSATION_POLICY = 'per-task';

/**
 * Canonical key for one project path.
 *
 * The single source of truth is `canonicalProjectKey` in `validate.js`: the key
 * persisted with a project override and the key used to look one up must be the
 * same value produced by the same function, otherwise `C:/Work/Proj/`,
 * `c:\work\proj` and `C:\Work\Proj` become three keys of which only one applies.
 * @param {string} projectPath - absolute project path.
 * @returns {{ key: string, display: string }} canonical lookup key and normalized display form.
 */
export function projectKey(projectPath) {
  return canonicalProjectKey(projectPath);
}

/**
 * Index of canonical project key -> override block for one `projectOverrides`
 * map.
 *
 * Validated documents already store canonical display keys, but a document
 * written by an older build may hold a non-canonical spelling, so every key is
 * canonicalized on the way into the index. Validation refuses two spellings of
 * one project, so at most one block can land on a key. The cache is keyed by the
 * (frozen) map itself, so it cannot go stale.
 */
const PROJECT_INDEX = new WeakMap();

function projectOverrideIndex(projectOverrides) {
  if (projectOverrides === null || typeof projectOverrides !== 'object') return new Map();
  const cached = PROJECT_INDEX.get(projectOverrides);
  if (cached !== undefined) return cached;
  const index = new Map();
  for (const [projectPath, block] of Object.entries(projectOverrides)) {
    let key = projectPath;
    try {
      key = canonicalProjectKey(projectPath, 'projectOverrides key').key;
    } catch {
      // Unreachable for a validated document; keeping the raw key means a
      // lookup still works instead of throwing from a read path.
    }
    index.set(key, block);
  }
  PROJECT_INDEX.set(projectOverrides, index);
  return index;
}

export function resolveWorkerSandboxMode(settings, projectPath) {
  const project = projectPath == null ? null
    : projectOverrideIndex(settings.projectOverrides).get(projectKey(projectPath).key);
  return project?.sandboxMode ?? settings.execution?.sandboxMode ?? DEFAULT_WORKER_SANDBOX_MODE;
}

/**
 * Resolve the effective workspace isolation mode for a source repository root.
 * Precedence: project `isolation` → global `worker.isolation` → default (`isolated`).
 * @param {object | null | undefined} settings - validated settings snapshot.
 * @param {string | null | undefined} projectPath - source repository root.
 * @returns {'isolated' | 'shared'} effective isolation mode.
 */
export function resolveWorkerIsolation(settings, projectPath) {
  if (settings === null || settings === undefined || typeof settings !== 'object') {
    return DEFAULT_ISOLATION;
  }
  const project = projectPath == null ? null
    : projectOverrideIndex(settings.projectOverrides).get(projectKey(projectPath).key);
  return isolationForProject(settings, project);
}

function isolationForProject(settings, project) {
  const mode = project?.isolation ?? settings.worker?.isolation ?? DEFAULT_ISOLATION;
  return mode === 'isolated' ? 'isolated' : 'shared';
}

/**
 * Resolve effective isolated-placement configuration for a source repository root.
 * Per-project `carryPaths`, `setupCommand`, and `maxSlotsPerRepo` override global defaults when specified.
 * @param {object | null | undefined} settings - validated settings snapshot.
 * @param {string | null | undefined} projectPath - source repository root.
 * @returns {object}
 */
export function resolveIsolationConfig(settings, projectPath = null) {
  const defaults = defaultIsolationSettings();
  const globalIso = settings?.isolation && typeof settings.isolation === 'object'
    ? { ...defaults, ...settings.isolation }
    : defaults;
  let project = null;
  if (projectPath != null && settings?.projectOverrides) {
    try {
      project = projectOverrideIndex(settings.projectOverrides).get(projectKey(projectPath).key) ?? null;
    } catch {
      project = null;
    }
  }
  const carryPaths = project?.carryPaths !== undefined
    ? structuredClone(project.carryPaths)
    : structuredClone(globalIso.carryPaths ?? []);
  const setupCommand = project?.setupCommand !== undefined
    ? project.setupCommand
    : (globalIso.setupCommand ?? null);
  const maxSlotsPerRepo = project?.maxSlotsPerRepo !== undefined
    ? project.maxSlotsPerRepo
    : (globalIso.maxSlotsPerRepo ?? DEFAULT_ISOLATION_LIMITS.maxSlotsPerRepo);
  return {
    slotRoot: globalIso.slotRoot ?? null,
    maxSlotsPerRepo,
    carryPaths,
    carryPathStrings: extractCarryPathStrings(carryPaths),
    setupCommand,
    maxUntrackedFileBytes: globalIso.maxUntrackedFileBytes ?? DEFAULT_ISOLATION_LIMITS.maxUntrackedFileBytes,
    maxUntrackedTotalBytes: globalIso.maxUntrackedTotalBytes ?? DEFAULT_ISOLATION_LIMITS.maxUntrackedTotalBytes,
    reverifyOnSourceDrift: globalIso.reverifyOnSourceDrift === true,
  };
}

/**
 * Compose the effective execution snapshot for one job.
 *
 * Precedence, highest first: per-job override, project override, global
 * settings. Every field in the result is either explicitly configured or a
 * documented constant default; nothing reads an ambient harness default. The
 * returned object is deep-frozen and is the value a job records as its immutable
 * effective configuration.
 * @param {object} settings - validated settings.
 * @param {object} options - `projectPath` and `overrides`.
 * @returns {object} frozen effective snapshot with its provenance.
 */
export function resolveEffectiveConfig(settings, { projectPath = null, overrides = {}, continuationWorker = null } = {}) {
  const applied = [];
  let worker = { ...settings.worker };
  const canonical = projectPath === null || projectPath === undefined ? null : projectKey(projectPath);
  const projectBlock = canonical === null ? undefined : projectOverrideIndex(settings.projectOverrides).get(canonical.key);

  if (projectBlock?.worker !== undefined) {
    worker = mergeWorker(worker, { maxParallelism: projectBlock.worker.maxParallelism });
    applied.push('project:worker');
  }
  if (projectBlock?.isolation !== undefined) {
    applied.push('project:isolation');
  }
  if (projectBlock?.sandboxMode !== undefined) applied.push('project:sandboxMode');
  if (projectBlock?.carryPaths !== undefined) applied.push('project:carryPaths');
  if (projectBlock?.setupCommand !== undefined) applied.push('project:setupCommand');
  if (projectBlock?.maxSlotsPerRepo !== undefined) applied.push('project:maxSlotsPerRepo');

  const normalizedOverrides = validateJobOverrides(overrides, settings.providers);
  if (Object.keys(normalizedOverrides).length > 0) {
    worker = mergeWorker(worker, normalizedOverrides);
    applied.push('job:worker');
  }

  // The three-layer merge is complete; re-validate the composed triple so a
  // project block cannot leave a provider/model pair that global settings once
  // made legal and a later edit invalidated.
  const selection = validateSelection(worker, settings.providers, 'effective.worker');
  // A preset, stored project block or MCP caller cannot silently route a
  // new task through a different account. A continuation is bound by the engine.
  const selected = continuationWorker ?? settings.worker;
  if (['providerId', 'model', 'reasoningEffort'].some(key => (selection[key] ?? null) !== (selected[key] ?? null))) {
    throw new ConfigError('SELECTION_OPERATOR_REQUIRED', 'Select the execution model and reasoning effort in TaskBridge settings', {});
  }
  const isolationConfig = resolveIsolationConfig(settings, canonical?.display ?? null);

  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    worker: {
      providerId: selection.providerId,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      // LEGACY, reported verbatim so a reader can see what the stored document
      // still says. It is NOT a run budget: nothing bounds an ordinary task by it.
      timeoutSeconds: worker.timeoutSeconds,
      // The budget the RUN actually gets. `null` is the documented state: an
      // ordinary delegated task has no total execution deadline — silence is
      // reported by the monitoring block, never turned into a failure. A number
      // appears only when the caller explicitly asked for a per-job cap through
      // `overrides.timeoutSeconds` (the compatibility path the engine still
      // honours), and that number is what the engine applies.
      executionTimeoutSeconds: normalizedOverrides.timeoutSeconds ?? null,
      maxParallelism: worker.maxParallelism,
      isolation: isolationForProject(settings, projectBlock),
      sandboxMode: projectBlock?.sandboxMode ?? settings.execution?.sandboxMode ?? DEFAULT_WORKER_SANDBOX_MODE,
      // Explicit placeholder for the native provider route. In this stage the
      // route id is the profile id; the wire protocol and endpoint stay
      // server-side facts resolved at call time. The later routing step freezes
      // its decision against this field rather than re-deriving it.
      providerRoute: selection.providerId,
    },
    isolation: {
      slotRoot: isolationConfig.slotRoot,
      maxSlotsPerRepo: isolationConfig.maxSlotsPerRepo,
      carryPaths: isolationConfig.carryPaths,
      setupCommand: isolationConfig.setupCommand,
      maxUntrackedFileBytes: isolationConfig.maxUntrackedFileBytes,
      maxUntrackedTotalBytes: isolationConfig.maxUntrackedTotalBytes,
      reverifyOnSourceDrift: isolationConfig.reverifyOnSourceDrift,
    },
    // The conversation rule is frozen with the task. The monitoring thresholds
    // apply to new tasks when settings change.
    conversation: { policy: CONVERSATION_POLICY },
    provenance: {
      // Canonical, not the caller's spelling: a recorded snapshot must compare
      // equal to the key its override is stored under.
      projectPath: canonical === null ? null : canonical.display,
      projectKey: canonical === null ? null : canonical.key,
      applied,
    },
    // Frozen verbatim, `0` included: `0` means "this reminder is off", which is a
    // decision a running task must keep and must not be re-read out of a settings
    // document that has since changed. Stated LAST so this single block is the one
    // definition of the monitoring snapshot.
    monitoring: {
      selfCheckSeconds: settings.monitoring.selfCheckSeconds,
      attentionSeconds: settings.monitoring.attentionSeconds,
      repeatFailureThreshold: settings.monitoring.repeatFailureThreshold,
    },
  });
}

function mergeWorker(base, patch) {
  const next = { ...base };
  // `timeoutSeconds` is deliberately NOT merged. It is a retired field: a project
  // override that still carries one must not be able to turn it into a run budget,
  // and an operator who set it years ago must not silently cap new tasks through a
  // layer they cannot see in the settings page. The effective snapshot publishes the
  // GLOBAL stored value as `worker.timeoutSeconds` (read-only, for readers of the
  // document) and the actual budget as `worker.executionTimeoutSeconds`, which only
  // an explicit per-job override can set.
  for (const key of ['providerId', 'model', 'reasoningEffort', 'maxParallelism']) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  return next;
}

/**
 * Project one preset without any field that could carry a secret.
 * @param {object} preset - validated preset.
 * @returns {object} projection.
 */
function publicPreset(preset) {
  return {
    id: preset.id,
    name: preset.name,
    worker: { ...preset.worker },
  };
}

/**
 * Public, secret-free projection of settings for a settings surface or export.
 *
 * This is also the export shape: a preset holds only provider ids and
 * worker settings, so exporting presets exports no endpoint and no
 * credential. A credential *reference* is included because it is a name, not a
 * value; the value never enters this document.
 * @param {object} settings - validated settings.
 * @returns {object} deep-frozen projection containing no credential value at all.
 */
export function publicSettings(settings) {
  const presets = Array.isArray(settings.presets) ? settings.presets : [];
  return deepFreeze({
    schemaVersion: settings.schemaVersion,
    delegationEnabled: settings.delegationEnabled === true,
    providers: settings.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      source: provider.source ?? 'native',
      ...(provider.source === 'native' ? {} : {
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        credentialRef: provider.credentialRef,
      }),
      models: provider.models.map((model) => ({ ...model, efforts: [...model.efforts] })),
    })),
    worker: { ...settings.worker },
    // Included so a settings surface (and an export/import round-trip) sees the
    // actual thresholds a new task will freeze. They are plain bounded integers,
    // never a secret.
    monitoring: { ...validateMonitoringSettings(settings.monitoring) },
    // Included so a settings surface (and an export/import round-trip) sees the
    // actual default a NEW task will freeze. Absent in a stored document it is the
    // documented OFF default, never "on" and never "no choice".
    execution: { ...validateExecutionSettings(settings.execution) },
    projectOverrides: structuredClone(settings.projectOverrides ?? {}),
    presets: presets.map(publicPreset),
    // Kept in the export for compatibility with documents and clients that read
    // it, but no longer a choice: the value is the retired directory-level mode and
    // is inert. A restored configuration therefore cannot reintroduce implicit
    // conversation reuse.
    conversation: { ...validateConversationSettings(settings.conversation) },
    isolation: structuredClone(validateIsolationSettings(settings.isolation)),
    ...(settings.isolationMigratedAt === undefined ? {} : { isolationMigratedAt: settings.isolationMigratedAt }),
    ...(settings.isolationMigration === undefined ? {} : { isolationMigration: structuredClone(settings.isolationMigration) }),
  });
}

/**
 * Export envelope for settings.
 *
 * Deliberately identical to {@link publicSettings}: one projection, one place
 * where a field could leak, one test surface. Nonsecret presets are included.
 * @param {object} settings - validated settings.
 * @returns {object} deep-frozen export document.
 */
export function exportSettings(settings) {
  return publicSettings(settings);
}

/** Refusal codes surfaced by the settings service. */
export const SETTINGS_CODES = Object.freeze({
  invalid: 'SETTINGS_INVALID',
  noProviders: 'SETTINGS_NO_PROVIDERS',
  // The document was persisted but the post-commit notification hook failed.
  // The write stands; see `details.persisted`.
  changedHookFailed: 'SETTINGS_CHANGED_HOOK_FAILED',
});

/**
 * Settings service owning the validated document and its persistence.
 */
export class SettingsService {
  /**
   * @param {string} dataDir - plugin data directory.
   * @param {object} [options] - lifecycle hooks.
   * @param {(next: object, previous: object) => Promise<void> | void} [options.beforeCommit] -
   *   awaited after validation and before the durable write; throwing aborts the
   *   write, so the store and the cached snapshot keep the previous document.
   * @param {(next: object, previous: object) => Promise<void> | void} [options.onChanged] -
   *   awaited after a successful durable write; the write stands even when it
   *   throws (see docs/config-contract.md).
   */
  constructor(dataDir, { beforeCommit, onChanged } = {}) {
    for (const [name, hook] of [['beforeCommit', beforeCommit], ['onChanged', onChanged]]) {
      if (hook !== undefined && hook !== null && typeof hook !== 'function') {
        throw new TypeError(`SettingsService: ${name} must be a function when provided`);
      }
    }
    this.document = new JsonDocument(dataDir, SETTINGS_FILE, {
      schemaVersion: SCHEMA_VERSION,
      initial: defaultSettings,
    });
    this.beforeCommit = beforeCommit ?? null;
    this.onChanged = onChanged ?? null;
    /** @type {object | null} last known validated, deep-frozen snapshot. */
    this.cached = null;
    /** @type {Promise<object> | null} in-flight first read, shared by concurrent readers. */
    this.loading = null;
    /** @type {Promise<void>} tail of the serial mutation queue. */
    this.queue = Promise.resolve();
  }

  /**
   * Read validated settings, refusing an unusable stored document loudly.
   * A fresh install (absent file) yields the documented empty defaults whose
   * selection fields are null; selection is validated only when a job is opened.
   * Concurrent callers share one physical read and one validation pass.
   * @returns {Promise<object>} validated settings, deep-frozen.
   */
  async read() {
    if (this.cached !== null) return this.cached;
    if (this.loading === null) {
      this.loading = this.snapshot().finally(() => { this.loading = null; });
    }
    return await this.loading;
  }

  get autoApproveFullAccess() {
    return this.cached?.execution?.autoApproveFullAccess === true;
  }

  /**
   * Load and validate the document without queuing.
   *
   * Safe to call from inside a queued operation: it never waits on the queue
   * tail, so it cannot self-lock.
   * @returns {Promise<object>} validated snapshot, deep-frozen.
   */
  async snapshot() {
    if (this.cached !== null) return this.cached;
    const raw = await this.document.load();
    let validated = validateSettings(raw);
    if (this.document.loadedFromDisk === true && raw.isolationMigratedAt === undefined) {
      validated = await this.migrateLegacyIsolationOnce(raw, validated);
    }
    this.cached = deepFreeze(validated);
    return this.cached;
  }

  /**
   * One-time D7 migration when loading a pre-2.0 settings document from disk (Spec §10.4, §14-D7).
   *
   * Never silently escalates a restricted `workspace-write` ceiling:
   *  - Global `execution.sandboxMode === 'workspace-write'` stays `shared` with banner note.
   *  - Global `danger-full-access` switches 1.9.x `shared` to `isolated`, marks every
   *    project override with `sandboxMode === 'workspace-write'` as `isolation: 'shared'`,
   *    arms the one-time UI banner and first-dispatch notice, and stamps `isolationMigratedAt`
   *    so later operator reverts to `shared` are never overwritten.
   * @param {object} raw - unvalidated raw document read from disk.
   * @param {object} validated - validated document.
   * @returns {Promise<object>} migrated validated document.
   */
  async migrateLegacyIsolationOnce(raw, validated) {
    const migratedAt = new Date().toISOString();
    const next = structuredClone(validated);
    next.isolationMigratedAt = migratedAt;

    const globalRestricted = next.execution?.sandboxMode === WORKSPACE_WRITE_SANDBOX_MODE;
    const restrictedProjects = [];
    if (next.projectOverrides && typeof next.projectOverrides === 'object') {
      for (const [projectPath, block] of Object.entries(next.projectOverrides)) {
        if (block?.sandboxMode === WORKSPACE_WRITE_SANDBOX_MODE) {
          restrictedProjects.push(projectPath);
          if (!globalRestricted) {
            block.isolation = 'shared';
          }
        }
      }
    }

    if (globalRestricted) {
      // Preserve explicit workspace-write ceiling; never auto-switch to isolated.
      next.worker.isolation = 'shared';
      next.isolationMigration = {
        outcome: 'kept-shared-restricted',
        bannerDismissed: false,
        noticePending: false,
        restrictedProjects,
        migratedAt,
      };
    } else if (raw?.worker?.isolation !== 'isolated') {
      next.worker.isolation = 'isolated';
      next.isolationMigration = {
        outcome: 'switched-to-isolated',
        bannerDismissed: false,
        noticePending: true,
        restrictedProjects,
        migratedAt,
      };
    } else {
      next.isolationMigration = {
        outcome: 'already-isolated',
        bannerDismissed: true,
        noticePending: false,
        restrictedProjects,
        migratedAt,
      };
    }

    const normalized = validateSettings(next);
    try {
      await this.document.commit(() => structuredClone(normalized));
    } catch {
      // Best effort on read-only storage: keep migrated view in memory.
    }
    return normalized;
  }

  /**
   * Replace the stored document after full validation.
   * @param {unknown} candidate - candidate settings document.
   * @returns {Promise<object>} committed settings.
   */
  async replace(candidate) {
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      return await this.persistWithinQueue(candidate, previous);
    });
  }

  /**
   * Replace ordinary configuration and preserve the separately saved delegation
   * and permission choices, even when an older draft is saved afterward.
   * @param {unknown} candidate - settings-shaped object.
   * @returns {Promise<object>} committed settings.
   */
  async replaceConfiguration(candidate) {
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return await this.persistWithinQueue(candidate, previous);
      }
      // Preserve hidden legacy per-project sandboxMode limits when a simplified UI saves
      // ordinary project overrides without explicitly migrating sandboxMode.
      let mergedOverrides = candidate.projectOverrides;
      if (mergedOverrides !== null && typeof mergedOverrides === 'object' && !Array.isArray(mergedOverrides)
        && previous.projectOverrides !== null && typeof previous.projectOverrides === 'object') {
        const prevIndex = projectOverrideIndex(previous.projectOverrides);
        const preserved = {};
        for (const [rawKey, block] of Object.entries(mergedOverrides)) {
          if (block !== null && typeof block === 'object' && !Array.isArray(block) && block.sandboxMode === undefined) {
            let prevBlock = null;
            try {
              prevBlock = prevIndex.get(projectKey(rawKey).key) ?? null;
            } catch {
              prevBlock = previous.projectOverrides[rawKey] ?? null;
            }
            if (prevBlock?.sandboxMode !== undefined) {
              preserved[rawKey] = { ...block, sandboxMode: prevBlock.sandboxMode };
              continue;
            }
          }
          preserved[rawKey] = block;
        }
        mergedOverrides = preserved;
      }
      const next = {
        ...candidate,
        ...(mergedOverrides === undefined ? {} : { projectOverrides: mergedOverrides }),
        delegationEnabled: previous.delegationEnabled,
        execution: {
          ...validateExecutionSettings(candidate.execution),
          autoApproveFullAccess: previous.execution.autoApproveFullAccess,
          sandboxMode: previous.execution.sandboxMode,
        },
        ...(previous.isolationMigratedAt === undefined ? {} : { isolationMigratedAt: previous.isolationMigratedAt }),
        ...(previous.isolationMigration === undefined ? {} : { isolationMigration: structuredClone(previous.isolationMigration) }),
      };
      return await this.persistWithinQueue(next, previous);
    });
  }

  /**
   * Add or replace one provider profile.
   * @param {unknown} candidate - candidate provider.
   * @returns {Promise<object>} committed settings.
   */
  async upsertProvider(candidate) {
    // Shape validation is pure, so it happens before the turn is queued; the
    // read that depends on current state happens inside it.
    const profile = validateProviderProfile(candidate);
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      const providers = previous.providers.filter((entry) => entry.id !== profile.id);
      providers.push(profile);
      return await this.persistWithinQueue({ ...previous, providers }, previous);
    });
  }

  /**
   * Remove one provider profile. Refuse a provider that the worker or a project override selects.
   * @param {string} providerId - provider to remove.
   * @returns {Promise<object>} committed settings.
   */
  async removeProvider(providerId) {
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      const providers = previous.providers.filter((entry) => entry.id !== providerId);
      if (previous.worker.providerId === providerId) {
        throw new ConfigError('PROVIDER_IN_USE', 'the worker settings select this provider', { providerId, role: 'worker' });
      }
      for (const [projectPath, block] of Object.entries(previous.projectOverrides)) {
        if (block?.worker?.providerId === providerId) {
          throw new ConfigError('PROVIDER_IN_USE', 'a project override selects this provider', { providerId, projectPath });
        }
      }
      if (providers.length === 0) {
        // No provider is left: keeping a selection or a project override would
        // leave a document that cannot run. Presets are combinations of a
        // provider triple, so they go with it.
        return await this.persistWithinQueue({
          ...previous,
          providers,
          worker: defaultSettings().worker,
          projectOverrides: {},
          presets: [],
        }, previous);
      }
      return await this.persistWithinQueue({ ...previous, providers }, previous);
    });
  }

  /**
   * Replace the worker execution settings block.
   * @param {unknown} candidate - candidate worker block.
   * @returns {Promise<object>} committed settings.
   */
  async setWorker(candidate) {
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      const worker = validateWorkerSettings(candidate, previous.providers);
      return await this.persistWithinQueue({ ...previous, worker }, previous);
    });
  }

  /**
   * Refuse to write a conversation block from a settings edit.
   *
   * The directory-level conversation mode has been removed, so there is no longer
   * an operator control for it and no legitimate caller for this mutator. It is
   * kept as a stated refusal rather than deleted so an older client that still
   * posts the block gets an explanation instead of a silent no-op — the failure
   * mode where a page believes it saved a mode that governs runs.
   * @param {unknown} _candidate - ignored.
   * @returns {Promise<never>} never resolves.
   * @throws {ConfigError} always, with `code: CONVERSATION_MODE_REMOVED`.
   */
  async setConversation(_candidate) {
    throw new ConfigError(
      'CONVERSATION_MODE_REMOVED',
      'the directory-level conversation mode has been removed; new submissions always start a new DSH conversation, '
      + 'and a follow-up continues the thread named by continueFromTaskId',
      { field: 'conversation.mode', replacement: 'continueFromTaskId' },
    );
  }

  /**
   * Replace or clear one project override.
   *
   * The path is canonicalized before use, and every stored key that canonicalizes
   * to the same project is replaced or removed, so an override written under an
   * older spelling is still reachable - and clearable - through any spelling.
   * @param {string} projectPath - absolute project path.
   * @param {unknown} block - project block, or null to clear.
   * @returns {Promise<object>} committed settings.
   */
  async setProjectOverride(projectPath, block) {
    const { key, display } = projectKey(projectPath);
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      const projectOverrides = {};
      for (const [storedPath, storedBlock] of Object.entries(previous.projectOverrides)) {
        let storedKey = storedPath;
        try {
          storedKey = projectKey(storedPath).key;
        } catch {
          // Unreachable for a validated document; keep the entry visible instead
          // of failing an unrelated edit.
        }
        if (storedKey !== key) projectOverrides[storedPath] = storedBlock;
      }
      if (block !== null && block !== undefined) {
        projectOverrides[display] = validateProjectOverride(block, previous.providers);
      }
      return await this.persistWithinQueue({ ...previous, projectOverrides }, previous);
    });
  }

  /**
   * Set the single delegation switch through the same serialized write path as
   * every other setting mutation.
   * @param {boolean} enabled - whether the local MCP surface may submit work.
   * @returns {Promise<object>} committed settings.
   */
  async setDelegationEnabled(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new ConfigError('SETTINGS_INVALID', 'delegationEnabled must be a boolean', { field: 'delegationEnabled' });
    }
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      return await this.persistWithinQueue({ ...previous, delegationEnabled: enabled }, previous);
    });
  }

  /**
   * Replace the activity-monitoring block.
   *
   * This is the mutator a later authenticated UI endpoint calls; it is the only
   * write path for these thresholds and for the repeated-failure count, so the
   * bounds and the ordering rule live in exactly one place
   * ({@link validateMonitoringSettings}) and no caller can persist a block the
   * monitor would refuse to run.
   *
   * The write goes through the same serialized queue as every other settings
   * mutation, so it cannot lose a concurrent edit and a fresh task admitted after
   * it freezes the new values. A task already running keeps the snapshot it froze.
   * @param {unknown} candidate - `{ selfCheckSeconds, attentionSeconds, repeatFailureThreshold }`.
   * @returns {Promise<object>} committed settings.
   */
  async setMonitoring(candidate) {
    // Shape validation is pure, so it happens before the turn is queued.
    const monitoring = validateMonitoringSettings(candidate);
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      return await this.persistWithinQueue({ ...previous, monitoring }, previous);
    });
  }

  /**
   * Update operator execution preferences independently of the rest of the document.
   * @param {unknown} candidate - the execution fields to update.
   * @returns {Promise<object>} committed settings.
   */
  async setExecution(candidate) {
    const validated = validateExecutionSettings(candidate);
    const patch = Object.fromEntries(Object.keys(candidate ?? validated).map((key) => [key, validated[key]]));
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      const execution = { ...previous.execution, ...patch };
      return await this.persistWithinQueue({ ...previous, execution }, previous);
    });
  }

  /**
   * Update isolated placement settings independently of the rest of the document.
   * @param {unknown} candidate - isolation settings block.
   * @returns {Promise<object>} committed settings.
   */
  async setIsolation(candidate) {
    const isolation = validateIsolationSettings(candidate);
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      return await this.persistWithinQueue({ ...previous, isolation }, previous);
    });
  }

  /**
   * Apply a user decision from the one-time D7 migration banner (`keep` or `revert-shared`).
   * Keeps `isolationMigratedAt` intact so reverting to `shared` is never overwritten again.
   * @param {'keep' | 'revert-shared'} action
   * @returns {Promise<object>} committed settings.
   */
  async applyIsolationMigrationAction(action) {
    if (action !== 'keep' && action !== 'revert-shared') {
      throw new ConfigError('SETTINGS_INVALID', 'unsupported isolation migration action', {
        field: 'action',
        supported: ['keep', 'revert-shared'],
      });
    }
    return await this.serialize(async () => {
      const previous = await this.snapshot();
      const migratedAt = previous.isolationMigratedAt ?? new Date().toISOString();
      const prevMigration = previous.isolationMigration ?? {
        outcome: previous.worker.isolation === 'isolated' ? 'switched-to-isolated' : 'kept-shared-restricted',
        bannerDismissed: false,
        noticePending: false,
        restrictedProjects: [],
        migratedAt,
      };
      const next = {
        ...previous,
        worker: action === 'revert-shared'
          ? { ...previous.worker, isolation: 'shared' }
          : { ...previous.worker },
        isolationMigratedAt: migratedAt,
        isolationMigration: {
          ...prevMigration,
          bannerDismissed: true,
          noticePending: action === 'revert-shared' ? false : prevMigration.noticePending,
        },
      };
      return await this.persistWithinQueue(next, previous);
    });
  }

  /**
   * Consume the one-time post-migration dispatch notice (`isolation-default-switched`).
   * Zero disk writes when no notice is pending.
   * @returns {Promise<string[]>}
   */
  async consumeIsolationSwitchNotice() {
    const current = await this.read();
    if (current?.isolationMigration?.noticePending !== true) return [];
    let consumed = false;
    await this.serialize(async () => {
      const previous = await this.snapshot();
      if (previous?.isolationMigration?.noticePending !== true) return previous;
      consumed = true;
      const next = {
        ...previous,
        isolationMigration: {
          ...previous.isolationMigration,
          noticePending: false,
        },
      };
      return await this.persistWithinQueue(next, previous);
    });
    return consumed ? ['isolation-default-switched'] : [];
  }

  /**
   * Validate and commit a whole settings-shaped document.
   *
   * Unlike the block mutators this accepts an entire document, which is the path
   * an import or an export round-trip uses. It queues like every other write; it
   * exists as a named entry point rather than as a second write path.
   * @param {object} candidate - settings-shaped object.
   * @returns {Promise<object>} committed settings.
   */
  async replaceValidated(candidate) {
    return await this.replace(candidate);
  }

  /**
   * Run one operation after every operation queued before it.
   *
   * The tail is settled in both outcomes: a rejected operation does not poison
   * the queue for the rest of the process. The caller awaits the operation's own
   * promise, so a failure stays with the caller who caused it.
   * @param {() => Promise<object>} operation - queued operation.
   * @returns {Promise<object>} the operation's result.
   */
  serialize(operation) {
    const run = this.queue.then(() => operation());
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Validate, notify, persist and notify again - only ever called from inside
   * {@link SettingsService#serialize}.
   *
   * Order and failure semantics:
   *  1. `beforeCommit(next, previous)` is awaited. A throw aborts here: nothing
   *     is written and `cached` still holds `previous`.
   *  2. the durable write happens. A throw leaves the store and `cached` on the
   *     previous document.
   *  3. `cached` becomes the persisted snapshot.
   *  4. `onChanged(next, previous)` is awaited. A throw does not roll back the
   *     write; it surfaces as SETTINGS_CHANGED_HOOK_FAILED with
   *     `details.persisted = true` so a caller can tell the two cases apart.
   * @param {unknown} candidate - unvalidated next document.
   * @param {object} previous - validated previous snapshot.
   * @returns {Promise<object>} committed settings.
   */
  async persistWithinQueue(candidate, previous) {
    let stamped = candidate;
    if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const needsMigratedAt = candidate.isolationMigratedAt === undefined;
      const needsMigrationState = candidate.isolationMigration === undefined && previous?.isolationMigration !== undefined;
      if (needsMigratedAt || needsMigrationState) {
        stamped = {
          ...candidate,
          ...(needsMigratedAt ? { isolationMigratedAt: previous?.isolationMigratedAt ?? new Date().toISOString() } : {}),
          ...(needsMigrationState ? { isolationMigration: structuredClone(previous.isolationMigration) } : {}),
        };
      }
    }
    const next = deepFreeze(validateSettings(stamped));

    if (this.beforeCommit !== null) {
      // A throw here is a refusal: no write, no cache change. The hook is what
      // pre-registers a provider with the native registry, and a provider that
      // could not be registered must not be persisted.
      await this.beforeCommit(next, previous);
    }

    const persisted = await this.document.commit(() => structuredClone(next));
    this.cached = persisted;

    if (this.onChanged !== null) {
      try {
        await this.onChanged(persisted, previous);
      } catch (error) {
        throw new ConfigError(
          SETTINGS_CODES.changedHookFailed,
          'the settings document was persisted but the change notification failed',
          {
            persisted: true,
            cause: typeof error?.code === 'string' ? error.code : null,
            detail: typeof error?.message === 'string' ? error.message.slice(0, 300) : null,
          },
        );
      }
    }
    return persisted;
  }
}
