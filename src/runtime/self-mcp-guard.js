// Detect and isolate TaskBridge's own host-control MCP tools when a user has
// imported Codex/Antigravity's MCP config back into DSH Desktop (P1-03).
//
// Invariants:
//  1. Provenance over name similarity: a connector is classified as TaskBridge
//     only when its configured command/args/url point to a TaskBridge MCP entry
//     (`bin/dsh-delegate-mcp.js`, `dsh-delegate-mcp`, `dsh-taskbridge-mcp`, or
//     loopback `/dsh-delegate/x`) OR its registered tools expose TaskBridge's
//     verified `delegate_*` host-control tool catalog. Similar names alone
//     (e.g. `delegate-notes`, `taskbridge-docs`) are never blocked.
//  2. Imported-but-disabled connectors (`enabled: false` / `status.state === 'disabled'`)
//     are distinguished from active callable surfaces and do not block runs.
//  3. Isolation is strictly per-task (`agent.ctx.tools.restrict` + `guard`, plus
//     `subagent/start` propagation to Agent Teams teammates). Global connectors,
//     other DSH conversations, third-party MCP tools, native tools, team tools,
//     and `submit_delivery_report` are never modified or restricted.
//  4. If TaskBridge host-control tools are confirmed exposed to the worker and
//     the runtime cannot isolate them per-agent, the run fails closed BEFORE
//     delivering the first prompt and instructs the operator how to remove/disable
//     the self-imported connector in DSH Settings.

import { createHash } from 'node:crypto';
import { basename, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isOwnedEntryScript } from '../codex/installer.js';
import { EXECUTION_PREFIX } from '../http/execution-plane.js';

export const SELF_MCP_EXPOSED_CODE = 'JOB_RECURSIVE_MCP_EXPOSED';

const INSTALLED_MCP_ENTRY_PATH = fileURLToPath(new URL('../../bin/dsh-delegate-mcp.js', import.meta.url));

/** All MCP host-control raw tool names exposed by `bin/dsh-delegate-mcp.js`. */
export const TASKBRIDGE_HOST_TOOL_RAW_NAMES = Object.freeze([
  'delegate_status',
  'delegate_submit',
  'delegate_result',
  'delegate_wait',
  'delegate_cancel',
  'delegate_permission_decide',
  'delegate_question_answer',
  'delegate_decision',
  'delegate_review',
  'delegate_plan',
  'delegate_preflight',
  'delegate_metrics',
]);

const HOST_TOOL_RAW_SET = new Set(TASKBRIDGE_HOST_TOOL_RAW_NAMES);
const LOADER_RAW_NAME = 'load_tools';

const SHIPPED_BIN_BASENAMES = new Set([
  'dsh-delegate-mcp',
  'dsh-taskbridge-mcp',
]);

const MAX_PUBLIC_NAME_LENGTH = 64;
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const HASH_LENGTH = 12;

/**
 * Deterministic model-facing MCP tool name matching `@deepseek-ai/dsh-mcp-client`.
 * @param {string} serverName - configured MCP server key.
 * @param {string} rawName - upstream MCP tool name.
 * @returns {string} public tool name in `ctx.tools`.
 */
export function dshPublicMcpToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, '_');
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized;
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH);
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

function resolveAccessor(source) {
  if (source === null || source === undefined) return null;
  if (typeof source === 'function') {
    try {
      return source() ?? null;
    } catch {
      return null;
    }
  }
  if (typeof source === 'object' && 'current' in source) {
    try {
      return source.current ?? null;
    } catch {
      return null;
    }
  }
  return typeof source === 'object' ? source : null;
}

function stripExecutableExtension(name) {
  return name.replace(/\.(?:cmd|bat|exe|ps1|sh|mjs|cjs|js)$/iu, '').toLowerCase();
}

function hasLoopbackExecutionUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.pathname.startsWith(EXECUTION_PREFIX);
  } catch {
    return false;
  }
}

async function matchesTaskBridgeCommandEntry(entry) {
  if (!entry || typeof entry !== 'object') return { matched: false, evidence: null };
  if (entry.transport === 'streamable-http' || (typeof entry.url === 'string' && entry.url.trim() !== '')) {
    if (hasLoopbackExecutionUrl(entry.url)) {
      return { matched: true, evidence: 'execution-plane-url' };
    }
  }
  const command = typeof entry.command === 'string' ? entry.command.trim() : '';
  const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : [];
  const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() !== '' && isAbsolute(entry.cwd.trim())
    ? entry.cwd.trim()
    : null;

  if (command !== '') {
    const cmdBase = stripExecutableExtension(basename(command));
    if (SHIPPED_BIN_BASENAMES.has(cmdBase)) {
      return { matched: true, evidence: 'shipped-mcp-binary' };
    }
    const candidateCmd = !isAbsolute(command) && cwd !== null ? resolve(cwd, command) : command;
    if (isAbsolute(candidateCmd) && await isOwnedEntryScript(candidateCmd, INSTALLED_MCP_ENTRY_PATH)) {
      return { matched: true, evidence: 'owned-entry-script' };
    }
  }

  for (const rawArg of args) {
    const trimmed = rawArg.trim();
    if (trimmed === '') continue;
    const candidate = !isAbsolute(trimmed) && cwd !== null ? resolve(cwd, trimmed) : trimmed;
    if (isAbsolute(candidate)) {
      if (await isOwnedEntryScript(candidate, INSTALLED_MCP_ENTRY_PATH)) {
        return { matched: true, evidence: 'owned-entry-script' };
      }
      const normalized = candidate.replace(/\\/gu, '/').toLowerCase();
      if (normalized.endsWith('/dsh-taskbridge/bin/dsh-delegate-mcp.js')
        || normalized.endsWith('/dsh-delegate/bin/dsh-delegate-mcp.js')) {
        return { matched: true, evidence: 'package-bin-script' };
      }
    } else {
      const normalizedRel = trimmed.replace(/\\/gu, '/').toLowerCase();
      if (normalizedRel === 'bin/dsh-delegate-mcp.js'
        || normalizedRel.endsWith('/dsh-taskbridge/bin/dsh-delegate-mcp.js')
        || normalizedRel.endsWith('/dsh-delegate/bin/dsh-delegate-mcp.js')) {
        return { matched: true, evidence: 'relative-entry-script' };
      }
    }
    const argBase = stripExecutableExtension(basename(trimmed));
    if (SHIPPED_BIN_BASENAMES.has(argBase)) {
      return { matched: true, evidence: 'shipped-mcp-binary-arg' };
    }
  }

  return { matched: false, evidence: null };
}

function matchesTaskBridgeToolSchema(rawName, definition) {
  if (!definition || typeof definition !== 'object') return false;
  const props = definition.parameters?.properties ?? definition.inputSchema?.properties ?? null;
  const desc = typeof definition.description === 'string' ? definition.description : '';
  if (rawName === 'delegate_submit') {
    return Boolean(props && 'workspacePath' in props && 'prompt' in props);
  }
  if (rawName === 'delegate_permission_decide') {
    return Boolean(props && 'taskId' in props && 'requestId' in props && 'decision' in props && 'fingerprint' in props);
  }
  if (rawName === 'delegate_question_answer') {
    return Boolean(props && 'taskId' in props && 'requestId' in props && 'answers' in props);
  }
  if (rawName === 'delegate_review') {
    return Boolean(props && 'taskId' in props && 'decision' in props && 'note' in props);
  }
  if (rawName === 'delegate_wait') {
    return Boolean(props && 'taskId' in props && ('waitSeconds' in props || /delegate_wait|DSH/iu.test(desc)));
  }
  return /DSH|delegate_submit|delegate_wait|TaskBridge/iu.test(desc);
}

function readConfiguredServers(mcpManager) {
  if (!mcpManager || typeof mcpManager !== 'object') return { readable: false, entries: {}, viewsByName: new Map() };
  let entries = null;
  let readable = false;
  try {
    if (typeof mcpManager.config?.servers?.get === 'function') {
      entries = mcpManager.config.servers.get();
      readable = entries !== null && typeof entries === 'object';
    } else if (mcpManager.servers && typeof mcpManager.servers === 'object') {
      entries = mcpManager.servers;
      readable = true;
    }
  } catch {
    entries = null;
  }
  const viewsByName = new Map();
  if (typeof mcpManager.list === 'function') {
    try {
      const views = mcpManager.list();
      if (Array.isArray(views)) {
        readable = true;
        for (const v of views) {
          if (v && typeof v.name === 'string') viewsByName.set(v.name, v);
        }
      }
    } catch {
      // Fall back to config entries or live tool inspection.
    }
  }
  return { readable, entries: entries && typeof entries === 'object' ? entries : {}, viewsByName };
}

function listVisibleTools(toolService, agent) {
  if (!toolService || typeof toolService.getAll !== 'function') return null;
  try {
    const list = agent !== undefined ? toolService.getAll(agent) : toolService.getAll();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function isToolVisibleToAgent(agentTools, rootTools, name, agent) {
  for (const svc of [agentTools, rootTools]) {
    if (!svc) continue;
    if (typeof svc.get === 'function') {
      try {
        return svc.get(name, agent) !== undefined;
      } catch {
        // Try getAll fallback.
      }
    }
    const list = listVisibleTools(svc, agent);
    if (list !== null) {
      return list.some((entry) => entry?.name === name);
    }
  }
  return null;
}

function buildDenyListForServer(serverName) {
  const names = [dshPublicMcpToolName(serverName, LOADER_RAW_NAME)];
  for (const rawName of TASKBRIDGE_HOST_TOOL_RAW_NAMES) {
    names.push(dshPublicMcpToolName(serverName, rawName));
  }
  return names;
}

function applyAgentScopeIsolation(targetCtx, denyNames, denySet) {
  const tools = targetCtx?.tools ?? null;
  if (!tools || typeof tools !== 'object') {
    return { restricted: false, guarded: false, dispose() {} };
  }
  const disposers = [];
  let restricted = false;
  let guarded = false;
  try {
    if (typeof tools.restrict === 'function') {
      const unrestrict = tools.restrict({ deny: denyNames });
      if (typeof unrestrict === 'function') disposers.push(unrestrict);
      restricted = true;
    }
    if (typeof tools.guard === 'function') {
      const unguard = tools.guard((exec) => {
        if (denySet.has(exec?.name)) {
          return 'TaskBridge host control tools are isolated from delegated DSH workers to prevent recursive dispatch and self-approval';
        }
        return undefined;
      });
      if (typeof unguard === 'function') disposers.push(unguard);
      guarded = true;
    }
  } catch (error) {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose(); } catch { /* best-effort rollback */ }
    }
    throw error;
  }
  return {
    restricted,
    guarded,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose(); } catch { /* best-effort cleanup */ }
      }
    },
  };
}

/**
 * Inspect MCP connectors and visible agent tools for self-imported TaskBridge
 * host-control surfaces, apply per-agent + teammate tool isolation when present,
 * and fail closed if confirmed self-imported tools remain exposed.
 * @param {object} input - `agent`, `agentCtx`, `deps`.
 * @returns {Promise<{ ok: true, status: string, servers: object[], isolatedTools: string[], limitation?: string, dispose: () => void }
 *   | { ok: false, code: string, message: string, details: object }>}
 */
export async function isolateRecursiveTaskBridgeTools({ agent, agentCtx, deps }) {
  const mcpManager = resolveAccessor(deps?.mcpManager);
  const agentTools = agentCtx?.tools ?? null;
  const rootTools = deps?.tools ?? null;

  const { readable: managerReadable, entries, viewsByName } = readConfiguredServers(mcpManager);

  /** @type {Array<{ name: string, evidence: string, disabled: boolean, toolLoading: string }>} */
  const matchedServers = [];
  const denySet = new Set();

  const serverNames = new Set([...Object.keys(entries), ...viewsByName.keys()]);
  for (const serverName of serverNames) {
    const entry = entries[serverName] ?? null;
    const view = viewsByName.get(serverName) ?? null;
    const match = await matchesTaskBridgeCommandEntry(entry);
    if (!match.matched) continue;
    const disabled = entry?.enabled === false || view?.status?.state === 'disabled';
    const toolLoading = entry?.toolLoading === 'on-demand' ? 'on-demand' : 'eager';
    matchedServers.push({
      name: serverName,
      evidence: match.evidence,
      disabled,
      toolLoading,
    });
    if (!disabled) {
      for (const toolName of buildDenyListForServer(serverName)) {
        denySet.add(toolName);
      }
    }
  }

  // Also inspect visible tools directly so plugin-contributed or unenumerated servers
  // exposing TaskBridge's `mcp__<server>__delegate_*` host tools are caught too.
  const visibleAgentList = listVisibleTools(agentTools, agent) ?? listVisibleTools(rootTools, agent);
  const visibleGlobalList = visibleAgentList ?? listVisibleTools(rootTools, undefined);
  const toolsEnumerated = visibleAgentList !== null || visibleGlobalList !== null;
  const candidateTools = visibleAgentList ?? visibleGlobalList ?? [];

  /** @type {Map<string, Array<{ publicName: string, rawName: string, schemaMatched: boolean }>>} */
  const byNamespace = new Map();
  for (const def of candidateTools) {
    const publicName = typeof def?.name === 'string' ? def.name : '';
    if (!publicName.startsWith('mcp__')) continue;
    const rest = publicName.slice(5);
    const sepIndex = rest.lastIndexOf('__');
    if (sepIndex <= 0) continue;
    const namespace = rest.slice(0, sepIndex);
    const rawName = rest.slice(sepIndex + 2);
    if (rawName === LOADER_RAW_NAME) {
      let guidanceText = '';
      if (typeof def.guidance?.text === 'string') {
        guidanceText = def.guidance.text;
      } else if (typeof def.guidance?.text === 'function') {
        try {
          guidanceText = String(def.guidance.text([publicName]) ?? '');
        } catch {
          guidanceText = '';
        }
      }
      if (/delegate_submit/u.test(guidanceText) && /delegate_permission_decide/u.test(guidanceText)) {
        for (const toolName of buildDenyListForServer(namespace)) denySet.add(toolName);
        if (!matchedServers.some((s) => s.name === namespace)) {
          matchedServers.push({ name: namespace, evidence: 'on-demand-loader-catalog', disabled: false, toolLoading: 'on-demand' });
        }
      }
      continue;
    }
    if (!HOST_TOOL_RAW_SET.has(rawName)) continue;
    const list = byNamespace.get(namespace) ?? [];
    list.push({
      publicName,
      rawName,
      schemaMatched: matchesTaskBridgeToolSchema(rawName, def),
    });
    byNamespace.set(namespace, list);
  }

  for (const [namespace, found] of byNamespace.entries()) {
    const distinctRaw = new Set(found.map((f) => f.rawName));
    const proven = distinctRaw.size >= 2 || found.some((f) => f.schemaMatched);
    if (!proven) continue;
    for (const toolName of buildDenyListForServer(namespace)) denySet.add(toolName);
    for (const item of found) denySet.add(item.publicName);
    if (!matchedServers.some((s) => s.name === namespace)) {
      matchedServers.push({ name: namespace, evidence: 'tool-catalog-signature', disabled: false, toolLoading: 'eager' });
    }
  }

  const activeServers = matchedServers.filter((s) => !s.disabled);
  if (denySet.size === 0) {
    if (!managerReadable && !toolsEnumerated) {
      return {
        ok: true,
        status: 'unverified',
        servers: matchedServers,
        isolatedTools: [],
        limitation: 'runtime does not expose mcpManager or scoped tool enumeration; advisory worker-prompt guardrail applied (not process isolation)',
        dispose() {},
      };
    }
    return {
      ok: true,
      status: matchedServers.length > 0 ? 'disabled-only' : 'clean',
      servers: matchedServers,
      isolatedTools: [],
      dispose() {},
    };
  }

  const denyNames = [...denySet].sort();
  const disposers = [];
  const cleanupAll = () => {
    for (const fn of disposers.splice(0).reverse()) {
      try { fn(); } catch { /* best-effort cleanup */ }
    }
  };

  let rootIsolation;
  try {
    rootIsolation = applyAgentScopeIsolation(agentCtx, denyNames, denySet);
    disposers.push(() => rootIsolation.dispose());
  } catch {
    cleanupAll();
    return buildExposureRefusal(activeServers, denyNames, 'scoped-tool-restrict-failed');
  }

  // Propagate the exact same restriction + guard to any Agent Teams teammates or
  // in-process child subagents spawned under this root worker's tree.
  if (typeof agentCtx?.on === 'function') {
    const childDisposers = new Map();
    const offStart = agentCtx.on('subagent/start', (info) => {
      const childId = info?.id;
      if (typeof childId !== 'string' || childId === '') return;
      const childAgent = typeof deps?.agents?.get === 'function' ? deps.agents.get(childId) : null;
      if (!childAgent?.ctx) return;
      try {
        const prev = childDisposers.get(childId);
        prev?.();
        const childIso = applyAgentScopeIsolation(childAgent.ctx, denyNames, denySet);
        childDisposers.set(childId, () => childIso.dispose());
      } catch (error) {
        deps?.logger?.warn?.(`dsh-delegate: teammate tool isolation failed for ${childId}: ${String(error?.message ?? error)}`);
      }
    });
    const offEnd = agentCtx.on('subagent/end', (info) => {
      const childId = info?.id;
      if (typeof childId !== 'string') return;
      const disposeChild = childDisposers.get(childId);
      if (disposeChild) {
        childDisposers.delete(childId);
        disposeChild();
      }
    });
    if (typeof offStart === 'function') disposers.push(offStart);
    if (typeof offEnd === 'function') disposers.push(offEnd);
    disposers.push(() => {
      for (const disposeChild of childDisposers.values()) {
        try { disposeChild(); } catch { /* ignore */ }
      }
      childDisposers.clear();
    });
  }

  // Verify isolation: if `restrict` is unavailable, or any denied tool still resolves
  // as visible on this agent after applying `restrict`, refuse before prompting!
  if (!rootIsolation.restricted) {
    cleanupAll();
    return buildExposureRefusal(activeServers, denyNames, 'scoped-tool-restrict-unavailable');
  }

  const stillExposed = [];
  for (const name of denyNames) {
    const visible = isToolVisibleToAgent(agentTools, rootTools, name, agent);
    if (visible === true) stillExposed.push(name);
  }
  if (stillExposed.length > 0) {
    cleanupAll();
    return buildExposureRefusal(activeServers, stillExposed, 'tools-still-visible-after-restrict');
  }

  return {
    ok: true,
    status: 'isolated',
    servers: matchedServers,
    isolatedTools: denyNames,
    dispose: cleanupAll,
  };
}

function buildExposureRefusal(activeServers, exposedTools, reason) {
  const serverList = activeServers.map((s) => s.name);
  const label = serverList.length > 0 ? serverList.join(', ') : 'dsh-delegate / dsh-taskbridge';
  return {
    ok: false,
    code: SELF_MCP_EXPOSED_CODE,
    message: `TaskBridge MCP host-control tools (${label}) are enabled inside DSH Desktop and could not be isolated for this worker (${reason}); `
      + 'disable or remove the imported TaskBridge MCP connector in DSH Settings → Connectors / MCP Servers (keep it configured only in Codex or Antigravity) before dispatching',
    details: {
      reason,
      servers: serverList,
      exposedToolCount: exposedTools.length,
      sampleTools: exposedTools.slice(0, 6),
      recoveryAction: 'remove-or-disable-self-mcp-in-dsh-connectors',
    },
  };
}
