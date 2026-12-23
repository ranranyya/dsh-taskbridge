// Personal Claude Code integration. Never run claude, write project settings,
// return a config document, or adopt a server merely because its name matches.
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { lstat, readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../config/store.js';
import { digest as hash, resolveMcpScript, resolveNodeExecutable } from '../config/host-paths.js';

const TEMPLATE_DIR = fileURLToPath(new URL('../../integrations/targets/claude-code/skills/dsh-taskbridge', import.meta.url));
const SKILL_FILES = Object.freeze(['SKILL.md', 'shared.md', 'isolated.md']);
const key = 'dsh-delegate';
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

function aggregateSkillState(fileEntries) {
  if (fileEntries.some((f) => f.state === 'custom')) return 'custom';
  if (fileEntries.every((f) => f.state === 'current')) return 'current';
  if (fileEntries.every((f) => f.state === 'missing')) return 'missing';
  return 'managed-outdated';
}

export function createClaudeCodeIntegration({ discoveryFile, env = process.env, home = homedir(), write = writeFileAtomic }) {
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
    const script = await resolveMcpScript();
    if (!script.exists) throw refuse('CLAUDE_ENTRY_MISSING');
    const server = {
      type: 'stdio', command: resolveNodeExecutable({ env }), args: [script.script],
      env: { DSH_DELEGATE_HOST: 'claude-code', DSH_DELEGATE_DISCOVERY_FILE: discoveryFile, DSH_DELEGATE_BASE_URL: '' },
    };
    const ledgerBytes = await load(ledger);
    const owned = parse(ledgerBytes);
    const ownedFiles = object(owned.files) ? owned.files : {};

    const skillFiles = [];
    for (const name of SKILL_FILES) {
      const filePath = join(dir, name);
      const bytes = await load(filePath);
      const desired = await readFile(join(TEMPLATE_DIR, name), 'utf8');
      const actual = bytes === null ? null : hash(bytes.replaceAll('\r\n', '\n'));
      const target = hash(desired.replaceAll('\r\n', '\n'));
      // Backward-compatible fallback: legacy ledgers stored scalar `owned.skill` for SKILL.md.
      const previous = ownedFiles[name] ?? (name === 'SKILL.md' ? owned.skill : null) ?? null;
      const state = stateOf(actual, target, previous);
      skillFiles.push({ name, path: filePath, bytes, desired, target, state });
    }

    const skillState = aggregateSkillState(skillFiles);
    const mcpState = stateOf(digest(entry), digest(server), owned.config === config ? owned.mcp : null);
    const status = {
      config,
      skill,
      skillFiles: Object.fromEntries(skillFiles.map((f) => [f.name, f.state])),
      skillState,
      mcpState,
      ready: skillState === 'current' && mcpState === 'current',
    };
    return { raw, skillFiles, server, doc, config, ledgerBytes, owned, status };
  }

  async function apply(action) {
    if (!['status', 'install', 'repair', 'remove'].includes(action)) throw refuse('CLAUDE_ACTION_INVALID');
    const { raw, skillFiles, server, doc, config, ledgerBytes, owned, status } = await inspect();
    const changed = [];
    const refused = [];
    const edits = [];
    if (action !== 'status') {
      const remove = action === 'remove';
      for (const part of action === 'repair' ? ['mcp'] : ['skill', 'mcp']) {
        const state = status[part + 'State'];
        if (part === 'skill') {
          if (state === 'custom') {
            refused.push({ target: 'skill', code: 'CLAUDE_CUSTOM_PRESERVED' });
            continue;
          }
          let skillChanged = false;
          const nextOwnedFiles = object(owned.files) ? { ...owned.files } : {};
          for (const file of skillFiles) {
            if (remove ? file.state === 'missing' : file.state === 'current') continue;
            edits.push([file.path, file.bytes, remove ? null : file.desired]);
            nextOwnedFiles[file.name] = remove ? null : file.target;
            if (file.name === 'SKILL.md') owned.skill = remove ? null : file.target;
            skillChanged = true;
          }
          if (skillChanged) {
            owned.files = nextOwnedFiles;
            changed.push('skill');
          }
        } else {
          if (state === 'custom') {
            refused.push({ target: part, code: 'CLAUDE_CUSTOM_PRESERVED' });
            continue;
          }
          if (remove ? state === 'missing' : state === 'current') continue;
          doc.mcpServers ??= {};
          if (remove) delete doc.mcpServers[key];
          else doc.mcpServers[key] = server;
          edits.push([config, raw, JSON.stringify(doc, null, 2) + '\n']);
          owned.config = config;
          owned.mcp = remove ? null : digest(server);
          changed.push(part);
        }
      }
      if (edits.length) edits.push([ledger, ledgerBytes, JSON.stringify(owned) + '\n']);
      const applied = [];
      try {
        for (const edit of edits) {
          const [path, before, after] = edit;
          if (await load(path) !== before) throw refuse('CLAUDE_CONFIG_CHANGED');
          if (after === null) await unlink(path);
          else await write(path, after);
          applied.push(edit);
        }
        for (const [path, , after] of applied) {
          if (await load(path) !== after) throw refuse('CLAUDE_CONFIG_CHANGED');
        }
      } catch (error) {
        let conflict = false;
        for (const [path, before, after] of applied.reverse()) {
          try {
            if (await load(path) !== after) { conflict = true; continue; }
            if (before === null) await unlink(path);
            else await writeFileAtomic(path, before);
          } catch { conflict = true; }
        }
        if (conflict) throw refuse('CLAUDE_ROLLBACK_CONFLICT');
        throw error;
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
