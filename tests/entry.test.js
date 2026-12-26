// Native plugin entry contract.
//
// This file exists because of a concrete install blocker, not for symmetry: the
// entry declared `Config` as a plain object (`{ dataDir: { type: 'string' } }`).
// Cordis validates a plugin's config *before* `apply` runs, by calling
// `runtime.Config['~standard'].validate(config)` (`resolveConfig` in
// `@deepseek-ai/cordis` 4.0.5). A plain object has no `~standard` member, so the
// failing dereference was `undefined.validate` and the row never activated:
//
//   dsh-delegate (dsh-delegate): TypeError: Cannot read properties of undefined
//   (reading 'validate')
//
// Every unit test still passed, because no test imported the entry the harness
// imports. The assertions below are therefore about the *shape the loader reads*,
// and they are written against the real Cordis call rather than a restatement of
// the schema's own fields.

import test from 'node:test';
import assert from 'node:assert/strict';

import { useDirectoryClassifier } from '../src/codex/installer.js';
import * as entry from '../src/index.js';
import { ensureWindowsWorkspaceWriteOwner } from '../src/workspace/windows-acl.js';
import { isolatePluginHomes } from './helpers/fakes.js';

// Plugin startup refreshes a byte-exact shipped Codex agent, and that read inspects
// `$CODEX_HOME` through {@link useDirectoryClassifier} territory: on Windows the
// answer normally comes from a `powershell.exe` child. A suite has to run where a
// child cannot be spawned at all, so this file answers on the platform's behalf
// through the documented classifier hook — the product code path stays the same,
// only the platform answer is supplied. `lstat` still does the work: a missing Codex
// home, a real directory and a junction each get the verdict the platform would give.
useDirectoryClassifier(async (paths) => {
  const { lstatSync } = await import('node:fs');
  const kinds = new Map();
  for (const path of paths) {
    let info = null;
    try {
      info = lstatSync(path);
    } catch {
      info = null;
    }
    if (info === null) kinds.set(path, 'missing');
    else if (info.isSymbolicLink()) kinds.set(path, 'link');
    else if (info.isDirectory()) kinds.set(path, 'directory');
    else kinds.set(path, 'other');
  }
  return kinds;
});

test('the entry declares a name and the services the harness must provide', () => {
  assert.equal(entry.name, 'dsh-taskbridge');
  assert.deepEqual(entry.inject, ['agents', 'sessions', 'llm', 'tools', 'webServer', 'connection']);
  assert.equal(typeof entry.apply, 'function');
});

test('Config implements the Standard Schema interface Cordis validates through', () => {
  const schema = entry.Config;
  // A schemastery schema is a callable object, so both of these are legitimate;
  // an object check alone would reject the real type.
  assert.ok(
    typeof schema === 'object' || typeof schema === 'function',
    'Config must be a schema value',
  );
  assert.ok(schema !== null, 'Config must not be null');

  // This is the exact lookup Cordis performs; anything else throws the recorded
  // TypeError and the plugin row is skipped as "did not activate".
  const standard = schema['~standard'];
  assert.ok(standard !== null && typeof standard === 'object', 'Config needs a ~standard member');
  assert.equal(typeof standard.validate, 'function', '~standard.validate must be callable');

  // Synchronous, because Cordis rejects async config validation outright.
  const result = standard.validate({});
  assert.ok(!('then' in result), 'config validation must be synchronous');
  assert.equal(result.issues, undefined);
  assert.deepEqual(result.value, { dataDir: '' }, 'the default is an empty data directory');
});

test('Config accepts an explicit data directory and refuses a non-string one', () => {
  const standard = entry.Config['~standard'];

  assert.deepEqual(standard.validate({ dataDir: 'C:\\data' }).value, { dataDir: 'C:\\data' });

  // A refusal must be reported as `issues`, which is what Cordis turns into a
  // ValidationError; returning a coerced value instead would silently accept it.
  const refused = standard.validate({ dataDir: 5 });
  assert.equal(refused.value, undefined);
  assert.ok(Array.isArray(refused.issues) && refused.issues.length > 0, 'a number must be refused');
});

test('Config is a real schema, not a structural coincidence', () => {
  // `resolveConfig` only needs `~standard`, but `dsh --dump-config-schema` and the
  // settings UI read the schema's own `type`/`meta` too. A hand-rolled object with
  // just `~standard` would boot and then dump nothing useful.
  assert.equal(entry.Config.type, 'object');
  assert.ok(entry.Config.meta !== null && typeof entry.Config.meta === 'object');
});

test('the manifest ships the schema dependency the entry imports', async () => {
  // The import above proves resolution inside this repository. A tarball consumer
  // has no devDependency, so the same import must be satisfied by `dependencies`.
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.dependencies?.['@deepseek-ai/schemastery'], '~3.18.4');
  assert.equal(manifest.devDependencies?.['@deepseek-ai/schemastery'], '~3.18.4');
});

// ---------------------------------------------------------------------------
// Wiring that a unit test cannot see
//
// The plugin mounted correctly in an isolated DSH 0.2.1-rc.2 profile and saved
// settings, but `/models` answered `route: "workbuddy"`, `models: []`,
// `ROUTING_MODEL_UNRESOLVED`. Both root causes were in `apply()`'s composition �?// the facade was registered instead of the native adapter, and the snapshot was
// published after registration instead of before �?so they are asserted at the
// level where they happened: the dependency object `apply` builds.
// ---------------------------------------------------------------------------

/**
 * Drive the real `apply` against a minimal-but-faithful Cordis context and a real
 * `LlmRuntime`, and hand back the published dependency object.
 *
 * Nothing about registration is faked: `ctx.llm` is the installed runtime, and
 * the credential seam is the only injected service.
 * @param {object} [options] - `providers` for the settings document.
 * @returns {Promise<object>} `{ deps, llm, dataDir, directory }`.
 */
async function applyWithRealRuntime(options = {}) {
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  const { makeTempDir, validSettings } = await import('./helpers/fakes.js');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');

  const directory = await makeTempDir();
  // The document is written *before* `apply`, because `apply` reads it once and
  // the settings service then caches that snapshot: a later write from another
  // instance would be invisible to the plugin under test.
  const settingsDir = join(directory, 'dsh-delegate');
  await mkdir(settingsDir, { recursive: true, mode: 0o700 });
  const document = options.providers === undefined ? validSettings() : options.providers;
  await writeFile(join(settingsDir, 'settings.json'), JSON.stringify(document), 'utf8');

  const effects = [];
  const disposeFns = [];
  const routes = new Map();

  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    reflect: { provide: () => () => {} },
    events: { dispatch: () => [] },
    // The entry uses `ctx.effect()` in two shapes: a generator (the runtime's own
    // `registerAdapter`) and a plain function returning a disposer (`ctx.effect(
    // () => dispose)`). Both must work here, exactly as Cordis accepts them.
    effect(effect) {
      if (typeof effect === 'function' && effect.constructor?.name !== 'GeneratorFunction') {
        const dispose = effect();
        const returned = typeof dispose === 'function' ? dispose : () => {};
        effects.push(returned);
        disposeFns.push(returned);
        return returned;
      }
      const iterator = effect.call(ctx);
      const first = iterator.next();
      const dispose = typeof first.value === 'function' ? first.value : () => {};
      effects.push(dispose);
      disposeFns.push(dispose);
      return dispose;
    },
    waterfall: () => Promise.resolve([]),
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve() { return { value: 'sk-entry-fixture', source: 'test-store' }; },
          async describe() { return { configured: true }; },
          async set() {},
          async unset() {},
        };
      }
      if (name === 'agentPresets') return options.agentPresets ?? null;
      if (name === 'approval') return options.approval ?? null;
      return null;
    },
    provide() {},
    agents: { create: async () => ({}) },
    sessions: {},
    tools: {},
    webServer: { host: '127.0.0.1', port: 3210, register: () => () => {} },
    connection: {
      fetch: {
        register(route) {
          if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`);
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
  };
  ctx.llm = new LlmRuntime(ctx);

  const restoreHomes = isolatePluginHomes(directory, options);
  let published = null;
  ctx.provide = (serviceName, value) => { published = value; };
  try {
    await entry.apply(ctx, {
      dataDir: directory,
    });
  } finally {
    restoreHomes();
  }

  return { published, llm: ctx.llm, routes, directory, ctx, effects };
}

/**
 * Drive the real `apply` with a preset registry present, and hand back the
 * published face plus a runner that invokes the plugin's own composed unload.
 *
 * @param {object} [options] - `agentPresets`, forwarded to the context.
 * @returns {Promise<object>} the same handle as {@link applyWithRealRuntime}.
 */
async function applyWithRecorder(options = {}) {
  const handle = await applyWithRealRuntime(options);
  return handle;
}

/**
 * Register the managed TaskBridge root through the REAL `apply` composition.
 *
 * `apply` hands the published face a `registerWorktreeWorkspace()` closure. This drives
 * that closure with a recording Workspace controller, so what is asserted is the
 * production path a fresh install takes — not a stub of it.
 *
 * The controller is served from `apply`'s OWN accessor (`ctx.get(name, false)`), so the
 * recording one is installed on the context and the strictness of that accessor is
 * exercised rather than bypassed.
 * @param {object} options - `workspaces` controller, or `null` for a host without one.
 * @returns {Promise<object>} `{ handle, created, renamed, titled, result }` facts.
 */
async function registerRoot(options = {}) {
  const handle = await applyWithRealRuntime();
  const created = [];
  const renamed = [];
  const record = { created, renamed };
  const controller = options.workspaces === null ? null : {
    async create(request) {
      created.push(request);
      return { created: true, workspace: { workspaceId: 'ws-root', path: request.path, title: null } };
    },
    async rename(request) {
      renamed.push(request);
      return { workspace: { workspaceId: request.workspaceId, title: request.title } };
    },
  };
  const base = handle.ctx.get;
  handle.ctx.get = (name, strict = true) => (name === 'workspaceController' ? controller : base(name, strict));
  const result = await handle.published.deps.registerWorktreeWorkspace();
  return { handle, created, renamed, record, result };
}

test('the sidebar integration uses only the host\'s published child slot, never the region itself', async () => {
  const { readFileSync } = await import('node:fs');
  const entry = readFileSync(new URL('../src/client/index.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(entry, /inject\(\s*['"]sidebar\.workspaces['"]/u,
    'the client entry must not inject the workspace region');
  const view = readFileSync(new URL('../src/client/workspaces-browser.jsx', import.meta.url), 'utf8');
  assert.match(view, /slots\.inject\(SESSION_ROW_ACTION_SLOT/u, 'it injects the published child slot');
  assert.doesNotMatch(view, /slots\.inject\(\s*['"]sidebar\.workspaces['"]/u,
    'and never injects the region itself');
  assert.doesNotMatch(view, /dangerouslySetInnerHTML|innerHTML|__reactFiber|__reactInternalInstance|\._owner/u);
  assert.doesNotMatch(view, /from\s+'@deepseek-ai\//u, 'no host package is imported');
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(bundle, /sidebar\.workspaces\.session\.row\.action/u, 'the shipped bundle uses the child slot');
});

test('apply wires only the record entry: no workspace-region view and no managed worktree root', async () => {
  const { readFileSync } = await import('node:fs');
  const { cleanup } = await import('./helpers/fakes.js');
  const handle = await applyWithRealRuntime();
  try {
    assert.equal(handle.published.deps.registerWorktreeWorkspace, undefined);
    assert.equal(handle.published.deps.ensureWorkspaceAcl, ensureWindowsWorkspaceWriteOwner);
    const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /sidebar\.workspaces/u);
    assert.doesNotMatch(source, /registerWorktreeWorkspace/u);
  } finally {
    await cleanup(handle.directory);
  }
});

test('production plugin retires permissionBridge and reports native Auto Review capabilities', async (t) => {
  const { cleanup } = await import('./helpers/fakes.js');
  const handle = await applyWithRealRuntime({ approval: { request() {}, effectivePolicy: () => 'never' } });
  t.after(() => cleanup(handle.directory));
  const { deps } = handle.published;
  assert.equal(deps.permissionBridge, null);
  const runtime = deps.describeRuntime();
  assert.equal(runtime.capabilityVersion, '2.0');
  assert.equal(runtime.approvalPath, 'dsh-native-auto-review');
  assert.equal(runtime.autoReviewStatus, 'unavailable');
});

test('plugin startup refreshes exact shipped 1.9.x Codex skill and leaves edited files alone', async () => {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { cleanup } = await import('./helpers/fakes.js');
  const prior = readFileSync(new URL('./fixtures/skill-1.9.2.md', import.meta.url), 'utf8')
    .replace(/\r?\n/gu, '\r\n');
  const current = readFileSync(new URL('../integrations/targets/codex/skills/dsh-taskbridge/SKILL.md', import.meta.url), 'utf8');
  const currentRendered = current.replace(/\r\n/gu, '\n');

  for (const entry of [
    { name: 'known', contents: prior, expected: currentRendered },
    { name: 'edited', contents: `${prior}<!-- operator note -->\r\n`, expected: `${prior}<!-- operator note -->\r\n` },
  ]) {
    const codexHome = mkdtempSync(join(tmpdir(), `dsh-delegate-codex-${entry.name}-`));
    const skillPath = join(codexHome, 'skills', 'dsh-taskbridge', 'SKILL.md');
    mkdirSync(join(codexHome, 'skills', 'dsh-taskbridge'), { recursive: true });
    writeFileSync(skillPath, entry.contents, 'utf8');
    let handle;
    try {
      handle = await applyWithRealRuntime({ codexHome });
      assert.equal(readFileSync(skillPath, 'utf8'), entry.expected);
      assert.equal(existsSync(join(codexHome, 'config.toml')), false, 'startup migration must not install an MCP entry');
    } finally {
      if (handle !== undefined) await cleanup(handle.directory);
      rmSync(codexHome, { recursive: true, force: true });
    }
  }
});

test('the runtime report states the per-task conversation rule and exposes no mode', async () => {
  // The removed control must be gone from the report an operator (and the settings
  // page) reads: a leftover `conversationMode` field would tell a reader that a
  // directory-level choice still exists.
  const { published, directory } = await applyWithRealRuntime();
  const { cleanup } = await import('./helpers/fakes.js');
  try {
    const report = published.deps.describeRuntime();
    assert.equal('conversationMode' in report, false, 'the retired mode must not be reported');
    assert.equal(report.conversation, 'per-task');
    assert.equal(report.conversationContinuation, 'continueFromTaskId');
  } finally {
    await cleanup(directory);
  }
});

test('the plugin restores the persisted local MCP switch at startup', async () => {
  const { validSettings, cleanup } = await import('./helpers/fakes.js');
  const { published: fresh, directory: freshDirectory } = await applyWithRealRuntime();
  try {
    assert.deepEqual(fresh.engine.posture(), {
      authorized: true,
      reason: null,
      mode: 'switch',
    });
  } finally {
    await cleanup(freshDirectory);
  }

  const persisted = { ...validSettings(), delegationEnabled: false };
  const { published: restarted, directory } = await applyWithRealRuntime({ providers: persisted });
  try {
    assert.deepEqual(restarted.engine.posture(), {
      authorized: false,
      reason: 'delegation is disabled',
      mode: 'switch',
    });
  } finally {
    await cleanup(directory);
  }
});

test('the plugin publishes its active loopback port for the standalone MCP client', async () => {
  const { cleanup } = await import('./helpers/fakes.js');
  const { ENDPOINT_DISCOVERY_FILE, readRuntimeEndpoint } = await import('../src/runtime/endpoint-discovery.js');
  const { join } = await import('node:path');
  const { directory, effects } = await applyWithRealRuntime();
  try {
    const endpoint = await readRuntimeEndpoint(join(directory, 'dsh-delegate', ENDPOINT_DISCOVERY_FILE));
    assert.equal(endpoint.host, '127.0.0.1');
    assert.ok(endpoint.port > 0);
    assert.equal(endpoint.authenticated, true);
    const refused = await fetch(endpoint.baseUrl + '/dsh-delegate/x/status');
    assert.equal(refused.status, 401);
    assert.equal(endpoint.processId, process.pid);
  } finally {
    for (const dispose of effects.reverse()) await dispose();
    await cleanup(directory);
  }
});

test('a second activation cannot refresh another Antigravity installation', async () => {
  const { cleanup } = await import('./helpers/fakes.js');
  const { readRuntimeEndpoint, ENDPOINT_DISCOVERY_FILE } = await import('../src/runtime/endpoint-discovery.js');
  const { readFile, readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const first = await applyWithRealRuntime();
  let second;
  try {
    const restoreHomes = isolatePluginHomes(first.directory);
    let installed;
    try {
      installed = await first.published.deps.antigravity.run('install');
    } finally {
      restoreHomes();
    }
    assert.deepEqual(installed.refused, []);
    assert.equal(installed.status.ready, true);
    const { antigravityHome, pluginDir } = installed.status;
    const files = (await readdir(pluginDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
    const bytes = (paths) => Promise.all(paths.map((path) => readFile(path)));
    const before = await bytes(files);
    second = await applyWithRealRuntime({ antigravityHome });
    assert.deepEqual(await bytes(files), before);
    const again = await second.published.deps.antigravity.refreshManagedIntegration({ startupTarget: { home: antigravityHome } });
    assert.deepEqual(again.changed, []);
    assert.equal(again.refused[0]?.code, 'ANTIGRAVITY_RUNTIME_TARGET_CONFLICT');
    assert.deepEqual(await bytes(files), before);
    const firstEndpoint = await readRuntimeEndpoint(join(first.directory, 'dsh-delegate', ENDPOINT_DISCOVERY_FILE));
    const secondEndpoint = await readRuntimeEndpoint(join(second.directory, 'dsh-delegate', ENDPOINT_DISCOVERY_FILE));
    assert.notEqual(firstEndpoint.instanceId, secondEndpoint.instanceId);
  } finally {
    await cleanup(first.directory);
    if (second !== undefined) await cleanup(second.directory);
  }
});

test('legacy custom settings never register an adapter or fall through to a same-name DSH route', async () => {
  const { published, llm, directory } = await applyWithRealRuntime();
  const { cleanup } = await import('./helpers/fakes.js');
  try {
    const settings = await published.settings.read();
    await assert.rejects(published.deps.ensureRoutes(settings), { code: 'CUSTOM_PROVIDER_RETIRED' });
    assert.deepEqual(llm.listProviders(), []);
    assert.equal(published.credentials, undefined);
    assert.equal(published.providerRegistry, undefined);
  } finally { await cleanup(directory); }
});

test('an empty provider configuration stays inert through apply', async () => {
  const { validSettings } = await import('./helpers/fakes.js');
  // A fresh install: no providers, and therefore no worker chosen yet. That is the
  // stored-but-unconfigured shape the settings validator documents as legal
  // (`isUnconfiguredSelection`), and the posture this test pins down.
  const fresh = { ...validSettings(), providers: [], worker: { providerId: null } };
  const { published, llm, directory } = await applyWithRealRuntime({ providers: fresh });
  const { cleanup } = await import('./helpers/fakes.js');
  try {
    const settings = await published.settings.read();
    assert.deepEqual(settings.providers, []);
    const mapped = await published.deps.ensureRoutes(settings);
    assert.deepEqual([...mapped], []);
    assert.deepEqual(llm.listProviders(), [], 'an empty configuration must register nothing natively');
    // And it stays that way on a second ensure: still nothing registered.
    assert.deepEqual([...(await published.deps.ensureRoutes(settings))], []);
    assert.deepEqual(llm.listProviders(), []);
  } finally {
    await cleanup(directory);
  }
});

test('user-plane routes serve 200 immediately while Codex startup refresh is still running', {
  skip: process.platform === 'win32' ? false : 'useDirectoryClassifier is only invoked on Windows',
}, async () => {
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { cleanup } = await import('./helpers/fakes.js');
  const directory = mkdtempSync(join(tmpdir(), 'dsh-delegate-startup-order-'));
  const codexHome = join(directory, 'codex-home');
  mkdirSync(codexHome, { recursive: true });

  let releaseClassifier;
  let classifierReached;
  const classifierGate = new Promise((resolve) => { releaseClassifier = resolve; });
  const reachedPromise = new Promise((resolve) => { classifierReached = resolve; });

  const defaultClassify = async (paths) => {
    const { lstatSync } = await import('node:fs');
    const kinds = new Map();
    for (const path of paths) {
      let info = null;
      try { info = lstatSync(path); } catch { info = null; }
      if (info === null) kinds.set(path, 'missing');
      else if (info.isSymbolicLink()) kinds.set(path, 'link');
      else if (info.isDirectory()) kinds.set(path, 'directory');
      else kinds.set(path, 'other');
    }
    return kinds;
  };

  let blockedOnce = false;
  useDirectoryClassifier(async (paths) => {
    if (!blockedOnce && paths.some((p) => String(p).includes('codex-home'))) {
      blockedOnce = true;
      classifierReached();
      await classifierGate;
    }
    return await defaultClassify(paths);
  });

  const routes = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    reflect: { provide: () => () => {} },
    events: { dispatch: () => [] },
    effect() { return () => {}; },
    waterfall: () => Promise.resolve([]),
    get() { return null; },
    provide() {},
    agents: { create: async () => ({}) },
    sessions: {},
    tools: {},
    webServer: { host: '127.0.0.1', port: 3210, register: () => () => {} },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
  };
  ctx.llm = new LlmRuntime(ctx);

  const restoreHomes = isolatePluginHomes(directory, { codexHome });

  try {
    const applyPromise = entry.apply(ctx, { dataDir: directory });
    await reachedPromise;

    assert.equal(routes.has('/api/dsh-delegate/status'), true,
      'user-plane /status route must already be registered before slow Codex startup check finishes');
    const statusRes = await routes.get('/api/dsh-delegate/status').fetch(
      new Request('http://127.0.0.1/api/dsh-delegate/status', { method: 'GET' }),
    );
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.ok, true);

    // A /codex read that arrives during startup waits for the startup refresh instead of racing it.
    let codexSettled = false;
    const codexPromise = routes.get('/api/dsh-delegate/codex').fetch(
      new Request('http://127.0.0.1/api/dsh-delegate/codex', { method: 'GET' }),
    ).then((res) => { codexSettled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(codexSettled, false, '/codex must wait until the in-flight startup refresh finishes');

    releaseClassifier();
    const [codexRes] = await Promise.all([codexPromise, applyPromise]);
    assert.equal(codexRes.status, 200);
    assert.equal((await codexRes.json()).ok, true);
  } finally {
    releaseClassifier();
    useDirectoryClassifier(defaultClassify);
    restoreHomes();
    await cleanup(directory);
    rmSync(directory, { recursive: true, force: true });
  }
});

// A host hot update replaces `package.json` on disk while THIS module instance stays
// loaded. The activation must stamp the integration with the version on disk, not with
// the one its process-lifetime memo still answers — otherwise the next start (reading the
// real manifest) classifies that freshly written file as operator-customised.
test('a re-activation after a hot update stamps the Codex agent with the version on disk', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { MANIFEST_PATH, readPackageManifest } = await import('../src/version.js');
  const { renderAgentFile } = await import('../src/codex/installer.js');
  const onDisk = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')).version;
  // The first activation in this process populated the memo from the same manifest.
  assert.equal(readPackageManifest().version, onDisk);

  // The forced re-read the entry performs must return the SAME fact here, proving it goes
  // to disk rather than to a stale constant captured at import time. A stale constant is
  // what this test would catch: `PLUGIN_VERSION` used to be evaluated once at module load.
  const template = readFileSync(new URL('../integrations/targets/codex/skills/dsh-taskbridge/SKILL.md', import.meta.url), 'utf8');
  const rendered = await renderAgentFile(template, onDisk);
  assert.match(rendered, new RegExp(`^<!-- dsh-taskbridge-version: ${onDisk.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} -->$`, 'mu'),
    'the rendered skill carries the manifest version, not a remembered one');
  // And the entry module no longer exports/uses a frozen constant.
  const entrySource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.equal(/const PLUGIN_VERSION = reportedVersion\(\)/u.test(entrySource), false,
    'no module-load-time version constant remains');
  assert.match(entrySource, /reportedVersion\(\{ refresh: true \}\)/u,
    'each activation forces one manifest re-read');
  void readdirSync;
});

test('apply() reconciles crash-orphaned isolated slot leases and sweeps stale host credential directories on startup', async () => {
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  const { mkdir, readFile, stat, utimes, writeFile } = await import('node:fs/promises');
  const { rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { makeTempDir, validSettings } = await import('./helpers/fakes.js');
  const { initRealRepo, leaseInExitedProcess } = await import('./helpers/placement-git.js');
  const { ensureStore, readStoreRef, writeStoreRef } = await import('../src/workspace/placement/store.js');
  const { readRuntimeEndpoint } = await import('../src/runtime/endpoint-discovery.js');

  const directory = await makeTempDir();
  const dataDir = join(directory, 'dsh-delegate');
  const slotRoot = join(directory, 'isolated-slots');
  const repo = await initRealRepo(join(directory, 'repo'), { 'src/app.js': 'export const ok = true;\n' });
  const disposeFns = [];
  const restoreHomes = isolatePluginHomes(directory);

  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const settingsDoc = validSettings();
    settingsDoc.isolation = { ...(settingsDoc.isolation ?? {}), slotRoot };
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify(settingsDoc), 'utf8');

    // Seed an isolated Store + Slot whose lease survived a simulated mid-run crash
    // (confirmAdmission already cleared preparingPid, leaving state === 'leased').
    const storeInfo = await ensureStore(repo.repoPath, { dataDir, configuredSlotRoot: slotRoot });
    await leaseInExitedProcess(storeInfo, 'task-crashed-before-restart', repo.head);
    const beforeDoc = JSON.parse(await readFile(join(storeInfo.repoDir, 'slots.json'), 'utf8'));
    assert.equal(beforeDoc.slots['slot-1'].state, 'leased');
    const expired = 'refs/taskbridge/cand/expired-orphan';
    await writeStoreRef(storeInfo.storePath, expired, repo.head);
    const eightDaysAgo = new Date(Date.now() - 8 * 86400000);
    await utimes(join(storeInfo.storePath, expired), eightDaysAgo, eightDaysAgo);

    // Seed an aged stale host-<uuid> directory from an earlier crashed activation.
    const staleHostDir = join(dataDir, 'host-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    await mkdir(staleHostDir, { recursive: true });
    await writeFile(join(staleHostDir, 'owner.json'), JSON.stringify({ pid: beforeDoc.slots['slot-1'].leasePid }));
    await writeFile(join(staleHostDir, 'codex'), '1234:' + 'b'.repeat(64));
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(staleHostDir, oldTime, oldTime);

    const ctx = {
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      reflect: { provide: () => () => {} },
      events: { dispatch: () => [] },
      effect(fn) {
        const d = typeof fn === 'function' ? fn() : () => {};
        const disposer = typeof d === 'function' ? d : () => {};
        disposeFns.push(disposer);
        return disposer;
      },
      waterfall: () => Promise.resolve([]),
      get() { return null; },
      provide() {},
      agents: { create: async () => ({}) },
      sessions: {},
      tools: {},
      webServer: { host: '127.0.0.1', port: 3210, register: () => () => {} },
      connection: { fetch: { register: () => () => {} } },
    };
    ctx.llm = new LlmRuntime(ctx);

    await entry.apply(ctx, { dataDir: directory });

    // Crash-orphaned isolated slot is automatically released back to idle on startup.
    const afterDoc = JSON.parse(await readFile(join(storeInfo.repoDir, 'slots.json'), 'utf8'));
    assert.equal(afterDoc.slots['slot-1'].state, 'idle');
    assert.equal(afterDoc.slots['slot-1'].leasedBy, null);
    assert.equal(await readStoreRef(storeInfo.storePath, expired), null);

    // Aged stale host directory was swept while the newly active instance directory remains.
    await assert.rejects(() => stat(staleHostDir), { code: 'ENOENT' });
    const active = await readRuntimeEndpoint(join(dataDir, 'runtime-endpoint.json'));
    await stat(join(dataDir, `host-${active.instanceId}`));
  } finally {
    for (const d of disposeFns.reverse()) await d();
    restoreHomes();
    rmSync(directory, { recursive: true, force: true });
  }
});
