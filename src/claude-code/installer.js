// Personal Claude Code integration. Never run claude, write project settings,
// return a config document, or adopt a server merely because its name matches.
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { lstat, readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../config/store.js';
import { resolveMcpScript, resolveNodeExecutable } from '../codex/installer.js';

const template = fileURLToPath(new URL('../../integrations/targets/claude-code/skills/dsh-taskbridge/SKILL.md', import.meta.url));
const key = 'dsh-delegate';
const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const queues = new Map();
const refuse = code => Object.assign(new Error(code), { code });

async function info(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function load(path) {
  const meta = await info(path);
  if (!meta) return null;
  if (!meta.isFile() || meta.nlink !== 1 || meta.size > 16 * 1024 * 1024) throw refuse('CLAUDE_PATH_CONFLICT');
  return await readFile(path, 'utf8');
}

function parse(raw) {
  if (raw === null) return {};
  let value;
  try { value = JSON.parse(raw.replace(/^\uFEFF/u, '')); } catch { /* refuse below */ }
  if (!object(value)) throw refuse('CLAUDE_CONFIG_INVALID');
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
}

const digest = value => value === undefined ? null : hash(JSON.stringify(canonical(value)));

function stateOf(actual, desired, previous) {
  if (actual === null) return 'missing';
  if (actual !== previous) return 'custom';
  return actual === desired ? 'current' : 'managed-outdated';
}

export function createClaudeCodeIntegration({ discoveryFile, env = process.env, home = homedir() }) {
  const root = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const dir = join(root, 'skills', 'dsh-taskbridge');
  const skill = join(dir, 'SKILL.md');
  const ledger = join(dirname(discoveryFile), 'claude-code-ownership', hash(resolve(root)) + '.json');

  async function inspect() {
    if (!isAbsolute(root)) throw refuse('CLAUDE_HOME_INVALID');
    for (const path of [root, dirname(dir), dir, dirname(ledger)]) {
      const meta = await info(path);
      if (meta && !meta.isDirectory()) throw refuse('CLAUDE_PATH_CONFLICT');
    }
    const inside = join(root, '.claude.json');
    const config = (env.CLAUDE_CONFIG_DIR?.trim() || await info(inside)) ? inside : join(home, '.claude.json');
    const raw = await load(config);
    const doc = parse(raw);
    if (Object.hasOwn(doc, 'mcpServers') && !object(doc.mcpServers)) throw refuse('CLAUDE_CONFIG_INVALID');
    const entry = doc.mcpServers?.[key];
    const bytes = await load(skill);
    const desired = await readFile(template, 'utf8');
    const script = await resolveMcpScript();
    if (!script.exists) throw refuse('CLAUDE_ENTRY_MISSING');
    const server = {
      type: 'stdio', command: resolveNodeExecutable({ env }), args: [script.script],
      env: { DSH_DELEGATE_HOST: 'claude-code', DSH_DELEGATE_DISCOVERY_FILE: discoveryFile, DSH_DELEGATE_BASE_URL: '' },
    };
    const owned = parse(await load(ledger));
    const actual = bytes === null ? null : hash(bytes.replaceAll('\r\n', '\n'));
    const target = hash(desired.replaceAll('\r\n', '\n'));
    const skillState = stateOf(actual, target, owned.skill);
    const mcpState = stateOf(digest(entry), digest(server), owned.config === config ? owned.mcp : null);
    const status = {
      config, skill, skillState, mcpState,
      ready: skillState === 'current' && mcpState === 'current',
    };
    return { raw, bytes, desired, target, server, doc, config, owned, status };
  }

  async function apply(action) {
    if (!['status', 'install', 'repair', 'remove'].includes(action)) throw refuse('CLAUDE_ACTION_INVALID');
    const { raw, bytes, desired, target, server, doc, config, owned, status } = await inspect();
    const changed = [];
    const refused = [];
    if (action !== 'status') {
      const remove = action === 'remove';
      for (const part of action === 'repair' ? ['mcp'] : ['skill', 'mcp']) {
        const state = status[part + 'State'];
        if (state === 'custom') {
          refused.push({ target: part, code: 'CLAUDE_CUSTOM_PRESERVED' });
          continue;
        }
        if (remove ? state === 'missing' : state === 'current') continue;
        if (part === 'skill') {
          if (await load(skill) !== bytes) throw refuse('CLAUDE_CONFIG_CHANGED');
          if (remove) await unlink(skill);
          else await writeFileAtomic(skill, desired);
          owned.skill = remove ? null : target;
        } else {
          doc.mcpServers ??= {};
          if (remove) delete doc.mcpServers[key];
          else doc.mcpServers[key] = server;
          // Recheck after skill writes; Claude may be persisting unrelated state.
          if (await load(config) !== raw) throw refuse('CLAUDE_CONFIG_CHANGED');
          await writeFileAtomic(config, JSON.stringify(doc, null, 2) + '\n');
          owned.config = config;
          owned.mcp = remove ? null : digest(server);
        }
        await writeFileAtomic(ledger, JSON.stringify(owned) + '\n');
        changed.push(part);
      }
    }
    return { action, changed, refused, claudeCode: changed.length ? (await inspect()).status : status };
  }

  return {
    async run(action) {
      // Serialize concurrent UI actions even across an in-process plugin reload.
      const id = resolve(root);
      const next = (queues.get(id) ?? Promise.resolve()).then(() => apply(action));
      const settled = next.catch(() => {});
      queues.set(id, settled);
      try { return await next; }
      finally { if (queues.get(id) === settled) queues.delete(id); }
    },
  };
}
