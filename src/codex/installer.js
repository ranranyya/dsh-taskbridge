// Codex integration: install the native Codex skill (`skills/dsh-taskbridge/SKILL.md`)
// and register this package's stdio MCP server in Codex.
//
// Scope, stated once and enforced below
// -------------------------------------
// This module owns exactly two active targets in a Codex home:
//
//   1. `$CODEX_HOME/skills/dsh-taskbridge/SKILL.md` — a *managed copy* of the shipped
//      template `integrations/targets/codex/skills/dsh-taskbridge/SKILL.md` and the reference it links to.
//      Ownership is proved by content,
//      never by the file name or a version marker alone:
//        * a file that is the same text as the template this build would write is
//          `installed` (and removable). "Same text" admits exactly one difference: CRLF
//          versus LF line terminators (including a mixed spelling of the same lines).
//          Nothing else is normalized — a version line, a comment, a blank line, a
//          trailing space, a tab, a BOM or a lone CR all still make a file different;
//        * a file that is the same text as one of the *known prior shipped templates* in
//          {@link KNOWN_SKILL_TEMPLATES} (1.9.x formal releases) — as published, or with
//          the terminators spelled the other way per line — or matches the recorded
//          skill ownership digest is `outdated` (refreshable and removable);
//        * anything else is `modified`/`conflict`: never overwritten, never removed.
//      The tolerant comparison is for CLASSIFICATION only. Every write and delete re-proves
//      the exact bytes it read, so a file edited between the read and the write is kept.
//      A first install is *exclusive* (`wx`), so a file that appears between the
//      status read and the write is reported as a conflict instead of replaced.
//   2. the `mcp_servers.dsh-delegate` table in `$CODEX_HOME/config.toml`, and only
//      when it carries the plugin's marker comment AND the single stdio command
//      this plugin writes (`command = "<node>"`,
//      `args = ["<installed>/bin/dsh-delegate-mcp.js"]`). An unmarked same-name
//      entry is the operator's — even when its values happen to be identical — and
//      is reported as a conflict and left byte-identical. Any other difference
//      (another command, an added `env` key, a `url`, extra arguments) is a
//      conflict too.
//
// Every other byte of `config.toml` is preserved verbatim, including comments,
// table order and CRLF line endings (see `src/codex/toml.js`). Nothing here writes on
// package install: install/repair/remove are operator actions reached through the
// settings page, and `status` only reads.
//
// What CAN write without a click is {@link refreshKnownAgentTemplate}, which plugin
// startup calls as the installed-integration check. It has two halves and neither is an
// install:
//
//   * the agent file, when its complete bytes still match a published template;
//   * an ALREADY INSTALLED `mcp_servers.dsh-delegate` entry that this plugin can prove it
//     wrote (marker + its own Node command + THIS installation's exact entry script) and
//     that is merely stale — a missing `tool_timeout_sec`. A recorded script path that
//     names a DIFFERENT location is never upgraded here: only an explicit install/repair
//     may adopt it, after the filesystem package-identity proof. The write is gated by
//     {@link isOwnedStaleEntry}, re-proved against the exact config digest the plan was
//     made from, and preceded by a backup copy whose whole ancestor chain is proved.
//
// It never creates a missing agent or a missing MCP entry, and never rewrites anything
// it cannot prove is its own.
//
// The write sets do not overlap by accident: `install` writes both targets, `repair`
// writes the MCP entry and nothing else (never creating, refreshing or deleting the
// agent file), and `remove` deletes only what it can still prove is its own.
//
// Where those paths may physically lead
// -------------------------------------
// The Codex home itself, and the `agents` directory below it, are boundaries and not
// just path strings: `lstat` on the final file would happily report "missing" while
// `mkdir`/`open` walked through a directory junction to a directory somewhere else.
// Both are therefore inspected without following the link (`lstat`, and a native
// reparse-point check for the Windows junction `lstat` reports as an ordinary
// directory), and a link at either one is a stable `conflict` diagnosis that
// install, repair and remove all refuse. A node_modules-style real directory — the
// normal case — is unaffected.
//
// Removal re-proves ownership at the last moment: the file is read again immediately
// before it is unlinked and has to be a regular file whose bytes are still exactly
// the managed content the status read reported, so a file rewritten in between is
// kept and reported instead of deleted.
//
// What it deliberately does NOT do
// --------------------------------
// It does not enable the DSH local-call switch, does not edit unrelated Codex
// settings, and claims no `@`-selection capability for any Codex surface: the agent
// file's instructions describe the exact dispatch conditions, and the status notes
// say what the file can and cannot guarantee.

import { link, lstat, mkdir, open, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DISCOVERY_ENV_VAR,
  MCP_ENTRY_RELATIVE,
  MCP_NODE_ENV_VARS,
  PACKAGE_NAME,
  digest,
  hostRuntimeKind,
  inspectDirectories,
  inspectDirectory,
  isNodeExecutableName,
  isOwnedEntryScript,
  packageEntryRoot,
  packagedNodePath,
  parseDirectoryVerdict,
  resolveMcpScript,
  resolveNodeExecutable as resolveSharedNodeExecutable,
  samePlatformPath,
  useDirectoryClassifier,
} from '../config/host-paths.js';
import { writeFileAtomic } from '../config/store.js';

export {
  DISCOVERY_ENV_VAR,
  MCP_ENTRY_RELATIVE,
  MCP_NODE_ENV_VARS,
  digest,
  hostRuntimeKind,
  inspectDirectories,
  inspectDirectory,
  isNodeExecutableName,
  isOwnedEntryScript,
  packageEntryRoot,
  packagedNodePath,
  parseDirectoryVerdict,
  resolveMcpScript,
  samePlatformPath,
  useDirectoryClassifier,
};
import {
  chainPathsOf,
  recallSkillTemplateDigest,
  rememberSkillTemplateDigest,
  skillOwnershipRecordPath,
  digestLf,
} from './agent-ownership.js';
import {
  TomlDocument,
  TomlSyntaxError,
  renderKey,
  renderString,
  renderStringArray,
  samePath,
  tomlValueType,
} from './toml.js';

/** Native Codex skill directory and file name inside `$CODEX_HOME/skills`. */
export const SKILL_DIR_NAME = 'dsh-taskbridge';
export const SKILL_FILENAME = 'SKILL.md';

/** MCP server entry name inside Codex's `mcp_servers` table. */
export const MCP_SERVER_NAME = 'dsh-delegate';

/** Marker line written above the MCP entry so an operator can find it later. */
export const MCP_MARKER = '# dsh-delegate: managed by the DSH Delegate plugin settings page';

/** Actions the status/action route accepts. */
export const CODEX_ACTIONS = Object.freeze(['status', 'install', 'repair', 'remove']);

/**
 * Exact shipped `skills/dsh-taskbridge/SKILL.md` files of earlier published 1.9+ formal releases (SHA-256).
 *
 * Intentionally mutable (not frozen) so unit tests can temporarily push a synthetic entry
 * without shipping fake release hashes in product code.
 */
export const KNOWN_SKILL_TEMPLATES = [
  // One digest per published LF template.
  { version: '1.9.0', sha256: '203e686fe12ee4827ea9c5bab404997f641a8f45d45daa37efc776b7e9620d71' },
  { version: '1.9.1', sha256: 'a6459641eab745f7494976559f6da6e6b4d3431e41183cf0100ff86092797433' },
  { version: '1.9.2', sha256: '5ffe75f582a48ea393611811cc74f3f313074ed9390a4681b1fcb6e023a60376' },
  { version: '1.9.3', sha256: '2b195109056f36b38b0797e196f71832b9f45ed211ecc5ec48339ed8a60104ac' },
  { version: '1.9.4', sha256: '5d98f8f7cd8addf81882057d5ac4bb9607912c811483e5fec30f795469214db0' },
  { version: '1.9.5', sha256: '784fd11f8bf5abd75f259879fa0d0baf08448c9b9acf6a6f6857b6eb11e31c45' },
  { version: '1.9.6', sha256: 'f28e42307c1748dd0c35b4c2a2726092ff7d484ee96543e232161021a7668098' },
  { version: '1.9.7', sha256: 'c5974591d31f02bb937467545439d6e7ca1cf818d3ed87ac4f18f2b41243e04b' },
  { version: '1.9.8', sha256: 'bc7fadeadd39c78e19fa72e8f3f7620429d663968ed23767180e98a5404c0f85' },
  { version: '2.0.0', sha256: '7956a921a1793e04defa3bf8af459014f3eca55e50ddb8f4ea30a81d1ba61cc7' },
];

/** The version provenance comment line inside a shipped Markdown Codex skill file. */
const SKILL_VERSION_LINE = /^<!-- dsh-taskbridge-version: ([^>\r\n]+) -->\r?$/mu;

/**
 * Read agent text with CRLF terminators folded to LF.
 *
 * The shipped template is stored with CRLF terminators while {@link renderAgentFile} writes
 * the managed file with LF, so the terminator spelling alone is not a content difference.
 * Only `\r\n` is folded: a BOM, a lone `\r`, a tab, a trailing space, a blank line, a comment
 * and the version line all stay exactly as they are, so every one of them still makes a file
 * a different text. A `\r\r\n` therefore keeps the extra `\r` and stays different too.
 * Classification may use this fold; every write and delete still re-proves the exact bytes it
 * read (`agent.expect`).
 * @param {string} text - agent file or template text.
 * @returns {string} the text with CRLF folded to LF.
 */
function normalizeLineEndings(text) {
  return text.replace(/\r\n/gu, '\n');
}

/**
 * The normalization above applied to BOTH texts, i.e. "is this the same text?".
 * @param {string} contents - text read from an agent file.
 * @param {string} template - text this build would write.
 * @returns {boolean} true when the two texts differ at most in CRLF/LF spelling.
 */
function sameAgentText(contents, template) {
  if (contents === template) return true;
  return normalizeLineEndings(contents) === normalizeLineEndings(template);
}

// Normalize only line separators. A remaining CR, BOM or whitespace edit is user content.
export function isKnownPriorTemplate(contents) {
  if (typeof contents !== 'string') return false;
  const lf = normalizeLineEndings(contents);
  if (lf.includes('\r')) return false;
  const hash = digest(lf);
  return KNOWN_SKILL_TEMPLATES.some(entry => entry.sha256 === hash);
}

/** Stable states reported for the agent file. */
export const AGENT_STATES = Object.freeze({
  missing: 'not-installed',
  installed: 'installed',
  outdated: 'outdated',
  modified: 'modified',
  conflict: 'conflict',
});

/** Stable states reported for the MCP entry. */
export const MCP_STATES = Object.freeze({
  missing: 'not-configured',
  configured: 'configured',
  outdated: 'outdated',
  conflict: 'conflict',
  unreadable: 'unreadable',
});

/**
 * States in which an MCP definition may be written: absent, already ours, or a stale
 * copy of ours. Anything else — including an unmarked same-name entry — is refused.
 */
const MANAGEABLE_MCP_STATES = new Set([MCP_STATES.missing, MCP_STATES.configured, MCP_STATES.outdated]);
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE_PATH = join(PACKAGE_ROOT, 'integrations', 'targets', 'codex', 'skills', SKILL_DIR_NAME, SKILL_FILENAME);
const SKILL_COMPANION_LINKS = /\]\(((?:rules-reference|shared|isolated)-([0-9a-f]{64})\.md)\)/gu;
const PACKAGE_MANIFEST_PATH = join(PACKAGE_ROOT, 'package.json');

/** Bound on a Codex config document this module is willing to edit. */
const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * The non-enumerable key carrying a status read's environment to the installer's write paths.
 *
 * It is a SYMBOL, not a property name: `JSON.stringify`, object spread, `{...status}` and any
 * transport copy of the document drop it, so `DSH_HOME` — and anything else in the host
 * environment — can never travel in a status response. Only the installer's own write path
 * reads it, and only to locate the plugin data directory.
 * @type {symbol}
 */
const INTERNAL_ENV = Symbol('dsh-delegate.codex.status.env');

/**
 * Refusal raised by the installer. Carries a stable code so the settings page can
 * explain *why* rather than only *that* something failed.
 */
export class CodexInstallError extends Error {
  /**
   * @param {string} code - stable machine code.
   * @param {string} message - explanation, already free of secrets.
   * @param {object} [details] - bounded details.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CodexInstallError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Resolve the Codex home.
 *
 * `CODEX_HOME` wins when set (Codex's own precedence), otherwise `~/.codex`. A
 * relative override is refused rather than resolved against the DSH working
 * directory, which would write a Codex file into the harness's cwd.
 * @param {object} [options] - `env`, `homeDirectory`.
 * @returns {string} absolute Codex home directory.
 * @throws {CodexInstallError} `CODEX_HOME_INVALID` for a relative override.
 */
export function resolveCodexHome({ env = process.env, homeDirectory = homedir() } = {}) {
  const configured = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (configured === '') return resolve(join(homeDirectory, '.codex'));
  if (!isAbsolute(configured)) {
    throw new CodexInstallError('CODEX_HOME_INVALID', 'CODEX_HOME must be an absolute path');
  }
  return resolve(configured);
}

/**
 * Normalize an explicit Codex home, refusing a relative one.
 *
 * An explicit path may come from a caller rather than the environment (the seam
 * resolves `CODEX_HOME` for the settings page), and resolving a relative path
 * against the harness's working directory would report on, or write to, a
 * directory the operator never named.
 * @param {string} codexHome - caller-supplied absolute path.
 * @returns {string} absolute path.
 * @throws {CodexInstallError} `CODEX_HOME_INVALID`.
 */
export function requireCodexHome(codexHome) {
  if (typeof codexHome !== 'string' || codexHome.trim() === '' || !isAbsolute(codexHome)) {
    throw new CodexInstallError('CODEX_HOME_INVALID', 'the Codex home must be an absolute path');
  }
  return resolve(codexHome);
}

/**
 * Resolve the SELECTED Codex home to the REAL directory it names, pinning it once.
 *
 * Why this exists: a migrated machine commonly keeps `~/.codex` as a junction (Windows) or
 * symlink pointing at the real store (for example `E:\Codex\Data\.codex`). That root link
 * is the operator's own layout, not a hostile indirection: refusing it made every update
 * report a false conflict and forced a manual fix. So the ROOT may be a link — it is
 * resolved ONCE here and every later read, classification, write, repair, refresh and
 * removal uses the resolved target, which means an alias retargeted mid-operation can
 * never redirect a write to a new place.
 *
 * What is NOT relaxed:
 *   * `<home>/agents`, the agent file and `config.toml` are still inspected and refused
 *     when THEY are links (see {@link inspectCodexBoundary});
 *   * a target that is missing, not a directory, or unreadable is refused with a clear
 *     reason rather than created or followed further;
 *   * the root link itself is never deleted, moved or rewritten.
 * @param {string} selected - the selected home (already absolute; may be a link).
 * @returns {Promise<{ selected: string, real: string, linked: boolean, linkTarget: string | null,
 *   error: null | { code: string, reason: string, message: string } }>} pinned home facts.
 */
async function pinCodexHome(selected) {
  const selectedPath = selected;
  const linkedInfo = await inspectDirectory(selectedPath).catch(() => ({ kind: 'unknown' }));
  // A missing root is the ordinary first-install case: it is created by the writer, and
  // its parent is what must be a real directory.
  if (linkedInfo.kind === 'missing') {
    return { selected: selectedPath, real: selectedPath, linked: false, linkTarget: null, error: null };
  }
  if (linkedInfo.kind === 'unknown') {
    // The platform could not classify the root. That is NOT "unusable": it is the
    // existing `boundary-unverified` diagnosis, which the boundary inspection below owns.
    // Pinning leaves the path alone and lets that check report the refusal.
    return { selected: selectedPath, real: selectedPath, linked: false, linkTarget: null, error: null };
  }
  if (linkedInfo.kind !== 'link') {
    // A real directory (including a junction that `lstat`/attributes prove is one is
    // handled by the link branch below): nothing to resolve.
    if (linkedInfo.kind === 'directory') {
      return { selected: selectedPath, real: selectedPath, linked: false, linkTarget: null, error: null };
    }
    // A DANGLING Windows junction is the awkward case: `lstat` reports an ordinary
    // directory (the target is never reached), so it lands here as `directory`-less and
    // `realpath` fails. Resolve it as a link attempt: if `realpath` cannot answer, the
    // selected root exists but does not lead to a usable directory, and nothing may be
    // created at the alias.
    let dangling = null;
    try {
      dangling = await realpath(selectedPath);
    } catch {
      dangling = null;
    }
    if (dangling === null) {
      return {
        selected: selectedPath,
        real: selectedPath,
        linked: false,
        linkTarget: null,
        error: {
          code: 'CODEX_HOME_UNUSABLE',
          reason: 'codex-home-link-unresolvable',
          message: 'the Codex home cannot be resolved to a real directory (its target is missing)',
        },
      };
    }
    return {
      selected: selectedPath,
      real: selectedPath,
      linked: false,
      linkTarget: null,
      error: {
        code: 'CODEX_HOME_UNUSABLE',
        reason: 'codex-home-not-a-directory',
        message: 'the Codex home exists but is not a directory, so nothing was read or written',
      },
    };
  }
  // The ROOT is a link/junction: resolve it once and classify what it really names.
  let resolved;
  try {
    resolved = await realpath(selectedPath);
  } catch {
    return {
      selected: selectedPath,
      real: selectedPath,
      linked: true,
      linkTarget: null,
      error: {
        code: 'CODEX_HOME_UNUSABLE',
        reason: 'codex-home-link-unresolvable',
        message: 'the Codex home is a link whose target cannot be resolved (missing or dangling)',
      },
    };
  }
  const realInfo = await inspectDirectory(resolved).catch(() => ({ kind: 'unknown' }));
  if (realInfo.kind !== 'directory') {
    return {
      selected: selectedPath,
      real: resolved,
      linked: true,
      linkTarget: linkedInfo.target ?? null,
      error: {
        code: 'CODEX_HOME_UNUSABLE',
        reason: 'codex-home-target-not-a-directory',
        message: 'the Codex home link does not point at a real directory, so nothing was read or written',
      },
    };
  }
  return {
    selected: selectedPath,
    real: resolved,
    linked: true,
    linkTarget: linkedInfo.target ?? null,
    error: null,
  };
}

/**
 * Read the shipped agent template.
 * @returns {Promise<string>} template text exactly as published.
 */
export async function readAgentTemplate() {
  return await readFile(TEMPLATE_PATH, 'utf8');
}

/**
 * Read this package's version from its own manifest.
 * @returns {Promise<string>} version string, or `''` when the manifest is unreadable.
 */
async function readPackageVersion() {
  try {
    const manifest = JSON.parse(await readFile(PACKAGE_MANIFEST_PATH, 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : '';
  } catch {
    return '';
  }
}

/**
 * Read this package's version, requiring that it is reachable.
 * @returns {Promise<string>} version string.
 */
export async function packageVersion() {
  return await readPackageVersion();
}

export function resolveNodeExecutable(options = {}) {
  return resolveSharedNodeExecutable({
    ...options,
    createError: (code, message, details) => new CodexInstallError(code, message, details),
  });
}

async function inspectFile(path) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (info.isSymbolicLink()) return { kind: 'other' };
  if (!info.isFile()) return { kind: 'other' };
  if (info.size > MAX_CONFIG_BYTES) return { kind: 'other' };
  return { kind: 'file', contents: await readFile(path, 'utf8') };
}

/**
 * Compare the installed agent file with the template this build would write.
 *
 * The order matters. Content equality is checked first, so a file that is the same text
 * as the template is `installed` no matter what its version line says; "the same text"
 * includes the CRLF/LF spelling, because the shipped template's terminators are not part
 * of its content (see {@link normalizeLineEndings}). Only then is the exact known-template
 * list consulted, and only a match to a published build is `outdated`. Everything else is
 * `modified`: a body edit, a stray byte, a tampered or invented version line, or a file
 * that merely looks like ours.
 *
 * `contents` is always the text EXACTLY as read, and `expect` (the status field derived
 * from it) is what the write and delete paths re-prove against, so a file rewritten
 * between the read and the write is still detected even though this classification is
 * line-ending tolerant.
 *
 * A file whose LF-normalized digest equals the template digest this plugin recorded for THIS
 * Codex home is `outdated` too — that is how a release whose byte form was never enumerated on
 * its own still upgrades itself instead of flipping to "somebody else's file" (see
 * `agent-ownership.js`). One changed character changes the digest, so an edited file still
 * falls through to the rule below.
 * @param {string} path - agent file path.
 * @param {string} template - template text this build would write.
 * @param {string | null} [recordedDigest] - the LF digest this plugin recorded for this home.
 * @returns {Promise<{ state: string, present: boolean, reason: string | null, contents: string | null, recorded?: boolean }>} agent state and the exact bytes it was derived from.
 */
async function readAgentState(path, template, recordedDigest = null) {
  const existing = await inspectFile(path);
  if (existing.kind === 'missing') return { state: AGENT_STATES.missing, present: false, reason: null, contents: null };
  if (existing.kind === 'other') return { state: AGENT_STATES.conflict, present: true, reason: 'not-a-regular-file', contents: null };
  const contents = existing.contents;
  const current = sameAgentText(contents, template);
  const known = !current && isKnownPriorTemplate(contents);
  const recorded = !current && !known && recordedDigest !== null && digestLf(contents) === recordedDigest;
  if (current || known || recorded) {
    const references = skillReferences(path, contents);
    for (const reference of references) {
      const installed = await inspectFile(reference.path);
      if (installed.kind === 'missing' && current) {
        return { state: AGENT_STATES.outdated, present: true, reason: 'reference-missing', contents };
      }
      if (referenceConflicts(reference, installed)) {
        return { state: AGENT_STATES.modified, present: true, reason: 'reference-operator-owned', contents };
      }
    }
    const state = current ? AGENT_STATES.installed : AGENT_STATES.outdated;
    return { state, present: true, reason: null, contents, recorded };
  }
  const normalizedContents = normalizeLineEndings(contents);
  const normalizedTemplate = normalizeLineEndings(template);
  const sameBodyDifferentVersion = !normalizedContents.includes('\r')
    && normalizedContents.replace(SKILL_VERSION_LINE, '<!-- dsh-taskbridge-version: \u0000 -->')
      === normalizedTemplate.replace(SKILL_VERSION_LINE, '<!-- dsh-taskbridge-version: \u0000 -->');
  return {
    state: AGENT_STATES.modified,
    present: true,
    reason: sameBodyDifferentVersion ? 'edited' : 'unknown-content',
    contents,
  };
}

function createBatchedKindClassifier(cache = new Map()) {
  const classifyMany = async (paths) => {
    const missing = [];
    for (const path of paths) {
      if (typeof path === 'string' && path !== '' && !cache.has(path)) missing.push(path);
    }
    if (missing.length > 0) {
      const inspected = await inspectDirectories(missing);
      for (const [path, info] of inspected.entries()) {
        cache.set(path, info.kind);
      }
    }
    const out = new Map();
    for (const path of paths) out.set(path, cache.get(path) ?? 'unknown');
    return out;
  };
  const classify = async (path) => {
    if (cache.has(path)) return cache.get(path);
    const out = await classifyMany([path]);
    return out.get(path) ?? 'unknown';
  };
  return { classify, classifyMany, cache };
}

/**
 * The template digest this plugin last proved it wrote into one Codex home, or null.
 *
 * Read-only and failure-tolerant by design: an unusable data directory, a link on the way, a
 * damaged record — and every other error — is simply "no record", so it can never change how a
 * file is classified. Nothing is created and nothing is written here.
 * @param {string} home - the REAL, pinned Codex home.
 * @param {Record<string, string | undefined>} env - environment (for `DSH_HOME`).
 * @param {{ classify: Function, classifyMany: Function }} [batch] - optional shared classifier cache.
 * @returns {Promise<string | null>} LF digest, or null.
 */
async function recallRecordedSkillTemplate(home, env, batch = createBatchedKindClassifier()) {
  if (typeof home !== 'string' || home.trim() === '' || !isAbsolute(home)) return null;
  try {
    return await recallSkillTemplateDigest({
      codexHome: home,
      env,
      classify: batch.classify,
      classifyMany: batch.classifyMany,
    });
  } catch {
    return null;
  }
}

/**
 * Record the skill template digest after a write this action just made, proved against the file.
 *
 * Called only from `install` and from the startup `refreshKnownAgentTemplate`, and only after the
 * write reported success: it re-reads the skill file, requires it to be exactly the rendered
 * template, and records the digest of THOSE bytes. `repair`, `remove` and `status` never reach
 * this. A failed record is a lost proof for the next release, never a failed install.
 * @param {object} before - the status the write was planned from.
 * @returns {Promise<void>} resolves after the attempt.
 */
async function recordAgentTemplate(before) {
  const env = before[INTERNAL_ENV];
  if (env === undefined) return;
  try {
    const classify = (path) => inspectDirectory(path).then((info) => info.kind);
    const classifyMany = async (paths) => {
      const inspected = await inspectDirectories(paths);
      const out = new Map();
      for (const path of paths) out.set(path, inspected.get(path)?.kind ?? 'unknown');
      return out;
    };
    await rememberSkillTemplateDigest({
      codexHome: before.codexHome,
      env,
      template: renderAgentFile(await readAgentTemplate(), before.packageVersion),
      skillPath: before.agent.path,
      readFile: async (path) => (await inspectFile(path)).contents,
      writeFileAtomic,
      mkdir,
      classify,
      classifyMany,
    });
  } catch {
    // A proof that cannot be recorded must never fail the install that produced it, and a
    // refused record (a linked ancestor, a damaged file) is no record: the skill file stays
    // classified by its own content.
  }
}

async function isLstatPlainDirectory(path) {
  try {
    const info = await lstat(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

export async function inspectCodexBoundary(home) {
  const skillsPath = join(home, 'skills');
  const skillDirPath = join(skillsPath, SKILL_DIR_NAME);
  const candidates = [home];
  if (await isLstatPlainDirectory(home)) {
    candidates.push(skillsPath);
    if (await isLstatPlainDirectory(skillsPath)) {
      candidates.push(skillDirPath);
    }
  }
  const inspected = await inspectDirectories(candidates);
  const homeInfo = inspected.get(home) ?? { kind: 'unknown' };
  if (homeInfo.kind === 'link') {
    return {
      blocked: true,
      link: 'codex-home',
      unknown: false,
      home: homeInfo,
      skills: { kind: 'unchecked' },
      skillDir: { kind: 'unchecked' },
    };
  }
  const skillsInfo = homeInfo.kind === 'directory'
    ? (inspected.get(skillsPath) ?? { kind: 'unknown' })
    : { kind: 'unchecked' };
  if (skillsInfo.kind === 'link') {
    return {
      blocked: true,
      link: 'skills',
      unknown: false,
      home: homeInfo,
      skills: skillsInfo,
      skillDir: { kind: 'unchecked' },
    };
  }
  const skillDirInfo = skillsInfo.kind === 'directory'
    ? (inspected.get(skillDirPath) ?? { kind: 'unknown' })
    : { kind: 'unchecked' };
  if (skillDirInfo.kind === 'link') {
    return {
      blocked: true,
      link: 'skill-dir',
      unknown: false,
      home: homeInfo,
      skills: skillsInfo,
      skillDir: skillDirInfo,
    };
  }
  if (
    homeInfo.kind === 'unknown'
    || skillsInfo.kind === 'unknown'
    || skillDirInfo.kind === 'unknown'
  ) {
    return {
      blocked: true,
      link: null,
      unknown: true,
      home: homeInfo,
      skills: skillsInfo,
      skillDir: skillDirInfo,
    };
  }
  return {
    blocked: false,
    link: null,
    unknown: false,
    home: homeInfo,
    skills: skillsInfo,
    skillDir: skillDirInfo,
  };
}

function linkedBoundaryRefusal(status) {
  if (status.boundary?.unknown === true) {
    return {
      target: 'agent',
      code: 'AGENT_PATH_CONFLICT',
      message: 'the Codex home or skills directory could not be verified as a real directory and was not written',
      path: join(status.codexHome, 'skills'),
      reason: 'boundary-unverified',
    };
  }
  const linkKind = status.boundary?.link;
  if (linkKind === 'codex-home') {
    return {
      target: 'agent',
      code: 'AGENT_PATH_CONFLICT',
      message: 'the Codex home is a link or reparse point, so nothing below it is written or removed',
      path: status.codexHome,
      reason: 'codex-home-is-link',
    };
  }
  if (linkKind === 'skills') {
    return {
      target: 'agent',
      code: 'AGENT_PATH_CONFLICT',
      message: 'the skills directory is a link or reparse point, so nothing inside it is written or removed',
      path: join(status.codexHome, 'skills'),
      reason: 'skills-dir-is-link',
    };
  }
  return {
    target: 'agent',
    code: 'AGENT_PATH_CONFLICT',
    message: 'the skills/dsh-taskbridge directory is a link or reparse point, so nothing inside it is written or removed',
    path: join(status.codexHome, 'skills', SKILL_DIR_NAME),
    reason: 'skill-dir-is-link',
  };
}

/**
 * Write a file that must not exist yet, atomically and exclusively.
 *
 * `writeFileAtomic` renames a temp file over the target, which silently replaces a
 * file that appeared between the status read and the write (a TOCTOU window). This
 * helper writes the temp file and then *links* it into place: `link` fails with
 * `EEXIST` when the target exists, so a concurrently created file is never
 * overwritten. On the (rare) filesystem without hard links it falls back to an
 * exclusive open, which has the same "fail if it exists" contract.
 * @param {string} path - destination path (must not exist).
 * @param {string} contents - file contents.
 * @returns {Promise<'created' | 'exists'>} outcome; `exists` means nothing was written.
 */
export async function createFileExclusive(path, contents) {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(contents, 'utf8');
  } finally {
    await handle.close();
  }
  try {
    await link(temp, path);
    return 'created';
  } catch (error) {
    if (error?.code === 'EEXIST') return 'exists';
    if (error?.code !== 'EPERM' && error?.code !== 'ENOSYS' && error?.code !== 'EXDEV' && error?.code !== 'EACCES') throw error;
    // No hard links on this volume: an exclusive create is the remaining option.
    const exclusive = await open(path, 'wx', 0o600);
    try {
      await exclusive.writeFile(contents, 'utf8');
    } finally {
      await exclusive.close();
    }
    return 'created';
  } finally {
    await unlink(temp).catch(() => {});
  }
}



/**
 * Environment a Codex-spawned MCP server needs in order to find the same DSH.
 *
 * The discovery file is how the MCP process learns which loopback port DSH is
 * listening on. When DSH runs with a non-default `DSH_HOME`, Codex's spawned child
 * inherits Codex's environment instead, so the resolved path is pinned into the
 * entry. When the path is the default one it is left implicit: writing an absolute
 * default would silently override a later `DSH_HOME` change.
 * @param {object} options - `discoveryFile` (absolute) and `env`.
 * @returns {{ path: string, pin: boolean }} discovery location and whether to write it.
 */
export function discoveryPin(discoveryFile, env = process.env) {
  const configured = typeof env[DISCOVERY_ENV_VAR] === 'string' ? env[DISCOVERY_ENV_VAR].trim() : '';
  if (configured !== '') return { path: resolve(configured), pin: true };
  return { path: resolve(discoveryFile), pin: false };
}

/**
 * How long one `delegate_wait` call asks the client to allow, in seconds.
 *
 * The default wait is 3600 s (60 minutes) and the tool caps it there, so 3660 s is that
 * 3600 s plus a minute of slack for one internal observation slice, JSON overhead and
 * clock skew — never a second wait window. A client that honours the field may let the
 * whole wait run; a client that applies its own default tool timeout (Codex's historical
 * default is 60 s) can still end it early, and that client-side limit is not something
 * this entry can lift. The value is a request, not a guarantee about every client.
 *
 * This is written on THIS server's entry only. It is not a Codex-wide setting and it
 * is never written anywhere else in the operator's config.
 */
export const DELEGATE_TOOL_TIMEOUT_SEC = 3660;

/**
 * The exact stdio command and timeout this plugin owns in Codex.
 * @param {object} options - `node`, `script`, `discoveryFile`, `pinDiscovery`.
 * @returns {{ command: string, args: string[], env: Record<string, string>, toolTimeoutSec: number }} command description.
 */
export function desiredMcpCommand({ node, script, discoveryFile = null, pinDiscovery = false }) {
  return {
    command: node,
    args: [script],
    env: pinDiscovery && discoveryFile !== null ? { DSH_DELEGATE_DISCOVERY_FILE: discoveryFile } : {},
    toolTimeoutSec: DELEGATE_TOOL_TIMEOUT_SEC,
  };
}

/**
 * Where the managed `mcp_servers.dsh-delegate` definitions sit in a document.
 *
 * A definition is owned only when the plugin's marker comment proves it was written
 * by this plugin. The marker must be the comment line directly above the definition
 * (or above a child table of it), so a marker cannot "bless" a table somewhere else.
 * @param {TomlDocument} document - parsed config.
 * @returns {{ inline: object | undefined, headerIndex: number, marker: string | null }} locations.
 */
export function locateMcpDefinition(document) {
  const serverPath = ['mcp_servers', MCP_SERVER_NAME];
  const inline = document.assignmentAt(serverPath);
  const headerIndex = document.entries.findIndex((entry) => entry.kind !== 'assignment' && samePath(entry.path, serverPath));
  /** The header/assignment line the marker has to sit directly above. */
  const anchored = inline !== undefined ? inline : (headerIndex === -1 ? null : document.entries[headerIndex]);
  if (anchored === null) return { inline, headerIndex, marker: null };
  // A definition may be written as `dsh-delegate = { … }` under `[mcp_servers]`, in
  // which case the marker can sit above either the assignment or its parent header —
  // both are the plugin's own line, and the operator cannot have written the
  // assignment without writing (or choosing to keep) the header above it.
  const candidates = [anchored.startLine - 1];
  const parent = document.entries.findIndex(
    (entry) => entry.kind !== 'assignment' && entry.path.length === serverPath.length - 1
      && entry.startLine < anchored.startLine
      && entry.path.every((segment, index) => serverPath[index] === segment),
  );
  if (parent !== -1) candidates.push(document.entries[parent].startLine - 1);
  for (const line of candidates) {
    if (document.isMarkerLine(line, MCP_MARKER)) return { inline, headerIndex, marker: MCP_MARKER };
  }
  return { inline, headerIndex, marker: null };
}

/**
 * Classify the existing `mcp_servers.dsh-delegate` definition.
 *
 * Two independent conditions must hold before the entry is treated as managed:
 * it carries the plugin's marker comment (proof of authorship), and its values are
 * the exact stdio command this plugin writes. An unmarked entry is the operator's
 * even when the values coincide, because "identical values" is not "this plugin
 * wrote it": removing it later would delete a line the operator owns.
 * @param {TomlDocument} document - parsed config.
 * @param {object} desired - value from {@link desiredMcpCommand}.
 * @returns {{ state: string, previous: object | null, reason: string | null, ownedValues: object, marked: boolean }} classification.
 */
export function classifyMcpEntry(document, desired) {
  const serverPath = ['mcp_servers', MCP_SERVER_NAME];
  const { inline, headerIndex, marker } = locateMcpDefinition(document);
  const childAssignments = document.assignmentsUnder(serverPath);

  if (inline === undefined && headerIndex === -1 && childAssignments.length === 0) {
    return { state: MCP_STATES.missing, previous: null, reason: null, ownedValues: {}, marked: false, drift: null };
  }
  if (document.tablesUnder(serverPath).some((entry) => entry.kind === 'array-table')) {
    return { state: MCP_STATES.conflict, previous: null, reason: 'array-table', ownedValues: {}, marked: marker !== null, drift: null };
  }

  /** Gather the definition regardless of the two legal spellings. */
  const values = {};
  if (inline !== undefined) {
    if (tomlValueType(inline.raw) !== 'table') {
      return { state: MCP_STATES.conflict, previous: null, reason: 'not-a-table', ownedValues: {}, marked: marker !== null, drift: null };
    }
    Object.assign(values, parseInlineTable(inline.raw));
  }
  for (const entry of childAssignments) {
    if (samePath(entry.path, serverPath)) continue;
    values[entry.path.slice(serverPath.length).join('.')] = { type: tomlValueType(entry.raw), text: entry.raw };
  }
  const shape = describeEntryShape(values);
  if (shape !== 'stdio') {
    // A URL entry, a mixed entry or an entry with fields this plugin never writes
    // is somebody else's definition of the same name.
    return { state: MCP_STATES.conflict, previous: null, reason: shape, ownedValues: {}, marked: marker !== null, drift: null };
  }
  const command = readStringValue(values.command?.text);
  const args = readArrayValue(values.args?.text);
  const envKeys = Object.keys(values).filter((key) => key.startsWith('env.')).map((key) => key.slice(4));
  /** @type {'missing' | 'different' | null} */
  let timeoutMismatch = null;
  const previous = { command, args, envKeys, toolTimeoutSec: null, discoveryFile: null };
  if (marker === null) {
    // Values that happen to match are still not proof the plugin wrote them; the
    // marker is the only authorship proof this format carries, so any unmarked entry
    // is a conflict and left byte-identical.
    return {
      state: MCP_STATES.conflict,
      previous,
      reason: 'unmanaged-entry',
      ownedValues: {},
      marked: false,
      drift: null,
    };
  }
  // A different *command* is a different program: even if the arguments look like
  // ours, running (or replacing) someone else's wrapper is not this plugin's call.
  if (command !== desired.command) {
    return { state: MCP_STATES.conflict, previous, reason: 'command-not-ours', ownedValues: {}, marked: true, drift: null };
  }
  const mismatched = !sameStrings(args, desired.args);
  const expectedEnvKeys = Object.keys(desired.env);
  const envMismatch = expectedEnvKeys.some((key) => {
    const value = readStringValue(values[`env.${key}`]?.text);
    return value !== desired.env[key];
  });
  const extraEnv = envKeys.filter((key) => !expectedEnvKeys.includes(key));
  const missingEnv = expectedEnvKeys.filter((key) => !envKeys.includes(key));
  if (extraEnv.length > 0) {
    return { state: MCP_STATES.conflict, previous, reason: 'extra-env', ownedValues: { extraEnv }, marked: true, drift: null };
  }
  // The tool timeout is an OWNED fact. A managed entry written by an earlier release
  // has no `tool_timeout_sec` at all, and one an operator (or a future build) changed
  // has a different integer: both are this plugin's entry with a stale value, so they
  // migrate in place instead of being reported as somebody else's definition. A
  // non-integer was already refused by `describeEntryShape`.
  const recordedTimeout = readIntegerValue(values.tool_timeout_sec?.text);
  previous.toolTimeoutSec = recordedTimeout;
  const discoveryEnvKey = DISCOVERY_ENV_VAR;
  const recordedDiscovery = typeof values[`env.${discoveryEnvKey}`]?.text === 'string'
    ? readStringValue(values[`env.${discoveryEnvKey}`].text)
    : null;
  previous.discoveryFile = recordedDiscovery;
  if (recordedTimeout === null) timeoutMismatch = 'missing';
  else if (recordedTimeout !== desired.toolTimeoutSec) timeoutMismatch = 'different';

  // The owned `args[0]` normally names THIS installation's MCP entry point exactly.
  // It may legitimately differ in ONE conservative way: the plugin was upgraded into a
  // new directory, so an older build's absolute path still points at a copy of the SAME
  // package layout. That must be PROVED, not guessed: a basename match alone would let
  // `args = ["/mine/dsh-delegate-mcp.js"]` — an operator's own wrapper that happens to
  // reuse the file name — be silently rewritten by a startup migration.
  //
  // `staleScript` is therefore only a drift LABEL. It never authorizes a write by
  // itself: `isOwnedStaleEntry` (below) decides write eligibility from the complete
  // recorded shape, and anything it cannot prove stays a `conflict` the caller refuses.
  const scriptDiffers = !sameStrings(args, desired.args);
  const extraArgs = scriptDiffers && args.length !== desired.args.length;
  // The classifier is SYNCHRONOUS and can therefore only accept the one proof that needs
  // no I/O: `args[0]` is the exact same absolute path as this installation's script.
  //
  // A DIFFERENT script is a conflict here — never `outdated` — because the only way it
  // could be ours (an older installation of this same package) requires reading that
  // root's `package.json` and resolving the file, and a label computed without that proof
  // must not authorize a write. `isOwnedStaleEntry` performs the real, asynchronous proof
  // for the explicit repair path, which is allowed to adopt a verified moved install.
  const scriptIsThisInstallation = scriptDiffers && isExactInstalledScript(args[0], desired.args[0]);
  const argsShapeNotOurs = extraArgs || (scriptDiffers && !scriptIsThisInstallation);
  if (argsShapeNotOurs) {
    return {
      state: MCP_STATES.conflict,
      previous,
      reason: 'args-shape-not-ours',
      ownedValues: {},
      marked: true,
      drift: null,
    };
  }
  const staleScript = scriptDiffers;
  const envDrift = new Set();
  if (timeoutMismatch !== null) envDrift.add('tool_timeout_sec');
  if (staleScript) envDrift.add('args');
  if (envMismatch) envDrift.add('env');
  if (missingEnv.length > 0) envDrift.add('env');
  const drift = envDrift.size === 0 ? null : [...envDrift];
  if (mismatched || envMismatch || missingEnv.length > 0 || timeoutMismatch !== null) {
    return { state: MCP_STATES.outdated, previous, reason: null, ownedValues: {}, marked: true, drift };
  }
  return {
    state: MCP_STATES.configured,
    previous,
    reason: null,
    ownedValues: {},
    marked: true,
    drift: null,
  };
}

/**
 * Can this recorded entry be REWRITTEN by an automatic migration?
 *
 * This is the write gate, deliberately narrower than "the classifier said `outdated`".
 * An automatic, unreviewed write is only acceptable when the entry is provably the
 * plugin's own in every owned fact:
 *
 *   * it is `outdated` (never `conflict`/`missing`/`configured`);
 *   * the marker proved authorship (the classifier only reports `outdated` for a marked
 *     entry, and this re-checks it);
 *   * the command is exactly this plugin's Node command (or the one recognized 0.1.6
 *     Desktop command, which the classifier already narrowed);
 *   * `args[0]` is either this installation's exact script — the core missing-timeout
 *     case — or a path whose FINAL TWO segments are this package's
 *     `bin/dsh-delegate-mcp.js`, i.e. an older installation of the same layout. A bare
 *     file-name match anywhere on disk is not enough;
 *   * there is exactly ONE argument (no wrapper flags), and the env carries no key this
 *     plugin did not write.
 *
 * Everything else is refused by the caller with an explanation: it keeps the file and
 * tells the operator to use the explicit install/repair button.
 *
 * The script proof is a FILESYSTEM proof (`isOwnedEntryScript`), so this gate is async and
 * is re-run at write time — a label computed from the plan is not enough, because the
 * script could have been replaced between the check and the write.
 * @param {object} classification - value from {@link classifyMcpEntry}.
 * @param {object} desired - value from {@link desiredMcpCommand}.
 * @param {object} [options] - `allowMovedInstall`: accept a DIFFERENT path that is
 *   provably another installation of this package. Only the explicit `repair` path sets
 *   it; the unattended startup migration never does, so it cannot adopt a path it did not
 *   prove in the plan.
 * @returns {Promise<{ owned: true } | { owned: false, reason: string }>} gate verdict.
 */
export async function isOwnedStaleEntry(classification, desired, options = {}) {
  if (classification?.marked !== true) return { owned: false, reason: 'unmarked' };
  const previous = classification.previous ?? null;
  if (previous === null) return { owned: false, reason: 'no-recorded-shape' };
  if (previous.command !== desired.command) {
    return { owned: false, reason: 'command-not-ours' };
  }
  const args = Array.isArray(previous.args) ? previous.args : [];
  if (args.length !== 1) return { owned: false, reason: 'args-shape-not-ours' };
  const recordedEnv = Array.isArray(previous.envKeys) ? previous.envKeys : [];
  const expectedEnv = Object.keys(desired.env);
  if (recordedEnv.some((key) => !expectedEnv.includes(key))) return { owned: false, reason: 'extra-env' };
  // The script proof is a FILESYSTEM proof and runs here, at gate time, so a label
  // computed earlier cannot stand in for it.
  if (isExactInstalledScript(args[0], desired.args[0])) {
    return classification.state === MCP_STATES.outdated
      ? { owned: true }
      : { owned: false, reason: `state-${classification.state}` };
  }
  if (options.allowMovedInstall !== true) return { owned: false, reason: 'script-not-provably-ours' };
  if ((await isOwnedEntryScript(args[0], desired.args[0])) !== true) {
    return { owned: false, reason: 'script-not-provably-ours' };
  }
  return classification.state === MCP_STATES.outdated || classification.state === MCP_STATES.conflict
    ? { owned: true }
    : { owned: false, reason: `state-${classification.state}` };
}

function isExactInstalledScript(candidate, installed) {
  if (typeof candidate !== 'string' || typeof installed !== 'string') return false;
  const recorded = candidate.trim();
  if (recorded === '' || !isAbsolute(recorded)) return false;
  return samePlatformPath(recorded, installed, process.platform);
}


/**
 * Summarize which shape an entry has.
 * @param {Record<string, { type: string }>} values - assignment values keyed by relative path.
 * @returns {'stdio' | 'url' | 'missing-command' | 'unknown-field'} shape name.
 */
function describeEntryShape(values) {
  const keys = Object.keys(values);
  if (keys.some((key) => key === 'url' || key === 'http_url' || key === 'bearer_token_env_var')) return 'url';
  if (values.command === undefined) return 'missing-command';
  if (values.command.type !== 'string') return 'command-not-a-string';
  if (values.args !== undefined && values.args.type !== 'array') return 'args-not-an-array';
  // `tool_timeout_sec` is an owned scalar: this plugin writes it so one
  // `delegate_wait` call can span the default 60-minute wait. A non-integer value is
  // not something this plugin writes, so the entry is somebody else's.
  if (values.tool_timeout_sec !== undefined && values.tool_timeout_sec.type !== 'integer') return 'timeout-not-an-integer';
  // `env` may be a table header (`env.KEY = …`) or an inline table; both unpack to
  // `env.*` keys, so both are accepted. Anything else is a field this plugin does
  // not own and must not silently drop.
  const allowed = new Set(['command', 'args', 'tool_timeout_sec']);
  for (const key of keys) {
    if (allowed.has(key)) continue;
    if (key.startsWith('env.')) continue;
    return 'unknown-field';
  }
  return 'stdio';
}

/**
 * Split an inline table `{ … }` into raw value texts.
 *
 * Only used for classification. The editor never round-trips an inline table: it
 * rewrites the whole owned definition as a `[mcp_servers.dsh-delegate]` block.
 * @param {string} raw - inline table text.
 * @returns {Record<string, { type: string, text: string }>} values keyed by key path.
 */
function parseInlineTable(raw) {
  const text = raw.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return {};
  const body = text.slice(1, -1);
  const values = {};
  let cursor = 0;
  while (cursor < body.length) {
    while (cursor < body.length && /[\s,]/u.test(body[cursor])) cursor += 1;
    if (cursor >= body.length) break;
    let keyText = '';
    if (body[cursor] === '"' || body[cursor] === "'") {
      const quote = body[cursor];
      const end = body.indexOf(quote, cursor + 1);
      if (end === -1) break;
      keyText = body.slice(cursor + 1, end);
      cursor = end + 1;
    } else {
      const start = cursor;
      while (cursor < body.length && /[A-Za-z0-9_.-]/u.test(body[cursor])) cursor += 1;
      keyText = body.slice(start, cursor);
    }
    while (cursor < body.length && (body[cursor] === ' ' || body[cursor] === '\t')) cursor += 1;
    if (body[cursor] !== '=') break;
    cursor += 1;
    while (cursor < body.length && (body[cursor] === ' ' || body[cursor] === '\t')) cursor += 1;
    const valueStart = cursor;
    let depth = 0;
    let quote = null;
    for (; cursor < body.length; cursor += 1) {
      const char = body[cursor];
      if (quote !== null) {
        if (quote === '"' && char === '\\') {
          cursor += 1;
          continue;
        }
        if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") {
        // An inline table may hold a nested table, but never a multi-line string.
        if (body.startsWith(char.repeat(3), cursor)) return values;
        quote = char;
        continue;
      }
      if (char === '[' || char === '{') depth += 1;
      else if (char === ']' || char === '}') depth -= 1;
      else if (char === ',' && depth === 0) break;
    }
    const rawValue = body.slice(valueStart, cursor).trim();
    values[keyText] = { type: tomlValueType(rawValue), text: rawValue };
  }
  return values;
}

/**
 * Decode a TOML integer.
 *
 * Only the plain decimal form this plugin writes is accepted: a hex/octal literal, a
 * float, a quoted value or an expression is `null`, which the classifier treats as
 * "not a value this plugin wrote" rather than as a number it can compare.
 * @param {string | undefined} raw - raw value text.
 * @returns {number | null} the integer, or null.
 */
function readIntegerValue(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!/^[+-]?\d+$/u.test(text)) return null;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

/**
 * Decode a TOML basic or literal string.
 * @param {string | undefined} raw - raw value text.
 * @returns {string | null} decoded string, or null when it is not a string.
 */
function readStringValue(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length < 2) return null;
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text[text.length - 1] !== quote) return null;
  if (text.startsWith(quote.repeat(3))) return null;
  const inner = text.slice(1, -1);
  if (quote === "'") return inner;
  let out = '';
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = inner[index + 1];
    index += 1;
    if (next === 'n') out += '\n';
    else if (next === 't') out += '\t';
    else if (next === 'r') out += '\r';
    else if (next === undefined) out += '\\';
    else out += next;
  }
  return out;
}

/**
 * Decode a single-line TOML array of strings.
 * @param {string | undefined} raw - raw value text.
 * @returns {string[]} decoded strings; non-string elements are returned as `''`.
 */
function readArrayValue(raw) {
  if (typeof raw !== 'string') return [];
  const inner = raw.trim().replace(/^\[/u, '').replace(/\]$/u, '');
  const out = [];
  let cursor = 0;
  while (cursor < inner.length) {
    while (cursor < inner.length && /[\s,]/u.test(inner[cursor])) cursor += 1;
    if (cursor >= inner.length) break;
    if (inner[cursor] === '"' || inner[cursor] === "'") {
      const quote = inner[cursor];
      let end = cursor + 1;
      let escaped = false;
      while (end < inner.length) {
        const char = inner[end];
        if (escaped) {
          escaped = false;
          end += 1;
          continue;
        }
        if (quote === '"' && char === '\\') {
          escaped = true;
          end += 1;
          continue;
        }
        if (char === quote) break;
        end += 1;
      }
      out.push(readStringValue(inner.slice(cursor, end + 1)) ?? '');
      cursor = end + 1;
      continue;
    }
    const start = cursor;
    while (cursor < inner.length && inner[cursor] !== ',') cursor += 1;
    out.push(inner.slice(start, cursor).trim());
  }
  return out;
}

/**
 * Compare two string arrays element by element.
 * @param {string[]} left - first array.
 * @param {string[]} right - second array.
 * @returns {boolean} true when equal.
 */
function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Render the managed `[mcp_servers.dsh-delegate]` block.
 * @param {object} desired - value from {@link desiredMcpCommand}.
 * @returns {string[]} lines.
 */
function renderMcpBlock(desired) {
  const lines = [
    MCP_MARKER,
    `[${renderKey(['mcp_servers', MCP_SERVER_NAME])}]`,
    `command = ${renderString(desired.command)}`,
    `args = ${renderStringArray(desired.args)}`,
    // One `delegate_wait` call may legitimately hold for the 60-minute default, so
    // Codex must allow this entry to run that long. Written on THIS server only.
    `tool_timeout_sec = ${String(desired.toolTimeoutSec)}`,
  ];
  const envKeys = Object.keys(desired.env).sort();
  for (const key of envKeys) {
    lines.push(`env.${renderKey([key])} = ${renderString(desired.env[key])}`);
  }
  return lines;
}

/**
 * Apply the managed MCP entry to a config document, preserving everything else.
 *
 * Two edits are possible and both are minimal:
 *   * the entry is absent — a marked block is appended at the end;
 *   * the entry exists and is *ours* but stale — the `command`/`args`/managed `env`
 *     values are replaced in place, so a user's surrounding layout survives.
 * @param {TomlDocument} document - parsed config.
 * @param {object} desired - desired command.
 * @param {{ state: string }} classification - current state.
 * @returns {string | null} the next document text, or null when the document already
 *   matches what this build would write (so the caller writes nothing).
 */
export function applyMcpEntry(document, desired, classification) {
  const serverPath = ['mcp_servers', MCP_SERVER_NAME];
  const before = document.text;
  if (classification.state === MCP_STATES.missing) {
    document.appendBlock(renderMcpBlock(desired));
    return document.text === before ? null : document.text;
  }
  if (classification.state !== MCP_STATES.configured && classification.state !== MCP_STATES.outdated) {
    // Only a definition proved to be ours is ever rewritten; the caller reports the
    // conflict instead of asking for an edit.
    throw new CodexInstallError(
      'MCP_ENTRY_CONFLICT',
      'the mcp_servers.dsh-delegate entry is not one this plugin manages and was left untouched',
      { reason: classification.reason ?? classification.state },
    );
  }
  // Existing and ours (possibly stale): rewrite the owned values in place, and add
  // anything this build now needs that is absent. A configured entry needs nothing.
  if (classification.state === MCP_STATES.configured) return null;
  const inline = document.assignmentAt(serverPath);
  if (inline !== undefined) {
    // The inline spelling cannot absorb an `env` table header, so the owned
    // definition is rewritten in block form. The marker above it is replaced with a
    // single copy of itself, so the proof of ownership survives exactly once.
    const markerLine = document.isMarkerLine(inline.startLine - 1, MCP_MARKER) ? inline.startLine - 1 : inline.startLine;
    document.replaceLines(markerLine, inline.endLine, renderMcpBlock(desired));
    return document.text;
  }
  const block = renderMcpBlock(desired);
  const blockValue = (key) => {
    const line = block.find((candidate) => candidate.startsWith(`${key} =`));
    return line === undefined ? null : line.slice(line.indexOf('=') + 1).trim();
  };
  for (const key of ['command', 'args', 'tool_timeout_sec']) {
    const value = blockValue(key);
    const entry = document.assignmentAt([...serverPath, key]);
    if (entry !== undefined && value !== null && entry.raw !== value) document.replaceValue(entry, value);
  }
  // An entry written before this field existed has no `tool_timeout_sec` at all, so
  // it is added inside the owned table, directly after the args line when that line
  // is present and otherwise after the header. Never appended at the end of the
  // document, where it could land under a different table.
  if (document.assignmentAt([...serverPath, 'tool_timeout_sec']) === undefined) {
    const line = `tool_timeout_sec = ${String(desired.toolTimeoutSec)}`;
    const argsEntry = document.assignmentAt([...serverPath, 'args']);
    if (argsEntry !== undefined) {
      document.replaceLines(argsEntry.endLine + 1, argsEntry.endLine, [line]);
    } else {
      const headerIndex = document.entries.findIndex(
        (candidate) => candidate.kind !== 'assignment' && samePath(candidate.path, serverPath),
      );
      const insertAt = headerIndex === -1 ? document.lines.length : document.entries[headerIndex].endLine + 1;
      document.replaceLines(insertAt, insertAt - 1, [line]);
    }
  }
  for (const [key, value] of Object.entries(desired.env)) {
    const entry = document.assignmentAt([...serverPath, 'env', key]);
    if (entry === undefined) {
      // Append inside the owned table, directly after its header, so the new line
      // cannot land inside a different table.
      const headerIndex = document.entries.findIndex(
        (candidate) => candidate.kind !== 'assignment' && samePath(candidate.path, serverPath),
      );
      const insertAt = headerIndex === -1 ? document.lines.length : document.entries[headerIndex].endLine + 1;
      document.replaceLines(insertAt, insertAt - 1, [`env.${renderKey([key])} = ${renderString(value)}`]);
    } else {
      document.replaceValue(entry, renderString(value));
    }
  }
  return document.text === before ? null : document.text;
}

/**
 * Remove the managed `mcp_servers.dsh-delegate` definition from a document.
 *
 * Only reachable for a definition the classifier proved is ours. The removed range
 * is the table header, its assignments and its child tables, plus the plugin marker
 * line and nothing else: a comment block the operator wrote above the marker stays,
 * because it may describe their own settings. A blank line left behind by the
 * removal is collapsed by {@link TomlDocument#removeLines}, and the document keeps
 * its original line endings.
 * @param {TomlDocument} document - parsed config.
 * @returns {{ text: string, removed: boolean }} next text and whether anything was removed.
 */
export function removeMcpEntry(document) {
  const { inline, headerIndex, marker } = locateMcpDefinition(document);
  if (marker === null) {
    // Nothing proved as ours: refuse rather than guess by name.
    return { text: document.text, removed: false };
  }
  if (inline !== undefined) {
    const startLine = document.isMarkerLine(inline.startLine - 1, MCP_MARKER) ? inline.startLine - 1 : inline.startLine;
    document.removeLines(startLine, inline.endLine);
    return { text: document.text, removed: true };
  }
  if (headerIndex === -1) return { text: document.text, removed: false };
  const range = document.markedTableRange(headerIndex, MCP_MARKER);
  document.removeLines(range.startLine, range.endLine);
  return { text: document.text, removed: true };
}

/**
 * Render the agent file from the shipped template plus this package's version.
 *
 * The MANAGED file is written with LF terminators, whatever the template's own spelling
 * is: this repository stores `codex/dsh-taskbridge.toml` CRLF, and a renderer that echoed
 * that spelling would make the file it writes depend on the checkout it was built from.
 * Only the terminators are touched — every other byte of the body is copied verbatim
 * (spaces, tabs, blank lines, comments), and {@link readAgentTemplate} still returns the
 * template exactly as shipped, so the source TOML is never rewritten.
 * @param {string} template - shipped template.
 * @param {string} version - package version.
 * @returns {string} file contents, LF-terminated.
 */
export function renderAgentFile(template, version) {
  const text = normalizeLineEndings(template);
  if (SKILL_VERSION_LINE.test(text)) {
    return text.replace(SKILL_VERSION_LINE, `<!-- dsh-taskbridge-version: ${version} -->`);
  }
  if (/^---\n[\s\S]*?\n---\n/u.test(text)) {
    return text.replace(/^(---\n[\s\S]*?\n---\n)/u, `$1<!-- dsh-taskbridge-version: ${version} -->\n`);
  }
  const marker = `version = ${renderString(version)}`;
  if (/^version = ".*"$/mu.test(text)) return text.replace(/^version = ".*"$/mu, marker);
  // Keep the provenance header first, then the version marker, then the rest.
  const lines = text.split('\n');
  const insertAt = lines.findIndex((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
  const resolved = insertAt === -1 ? lines.length : insertAt;
  lines.splice(resolved, 0, marker);
  return lines.join('\n');
}

/**
 * Read and parse the Codex config, or return an empty document.
 * @param {string} configPath - config file path.
 * @returns {Promise<{ document: TomlDocument, exists: boolean, unreadable: boolean }>} parsed config.
 * @throws {CodexInstallError} `CODEX_CONFIG_UNREADABLE`, `CODEX_CONFIG_UNSUPPORTED`, `CODEX_CONFIG_TOO_LARGE`.
 */
async function loadConfig(configPath) {
  const existing = await inspectFile(configPath);
  if (existing.kind === 'missing') return { document: new TomlDocument(''), exists: false, unreadable: false };
  if (existing.kind === 'other') {
    return { document: new TomlDocument(''), exists: true, unreadable: true };
  }
  try {
    return { document: new TomlDocument(existing.contents), exists: true, unreadable: false };
  } catch (error) {
    if (error instanceof TomlSyntaxError) {
      throw new CodexInstallError(
        'CODEX_CONFIG_UNSUPPORTED',
        `Codex config.toml could not be read reliably (${error.message}); nothing was changed`,
        { line: error.line },
      );
    }
    throw error;
  }
}

/**
 * Read the Codex state without writing anything.
 * @param {object} options - `codexHome`, `env`, `discoveryFile`, `version`, `hostNode`.
 *   `hostNode` is an optional object of *host facts* (`execPath`, `resourcesPath`,
 *   `versions`, `platform`) for a host being described rather than the running
 *   process; the action's `env` still supplies `DSH_NODE_PATH` and the other
 *   overrides. It exists so a host integration — and a test proving the desktop
 *   behaviour — can state the process facts instead of mutating them.
 * @returns {Promise<object>} a status report.
 */
export async function readCodexStatus({
  codexHome = null,
  env = process.env,
  discoveryFile,
  version = null,
  hostNode = null,
} = {}) {
  const selected = codexHome === null ? resolveCodexHome({ env }) : requireCodexHome(codexHome);
  // A link/JUNCTION at the ROOT is the operator's own layout and is allowed: it is pinned
  // to its real directory ONCE here, and everything below reads, classifies and writes
  // against that real path.
  const pinned = await pinCodexHome(selected);
  const home = pinned.real;
  const skillPath = join(home, 'skills', SKILL_DIR_NAME, SKILL_FILENAME);
  const configPath = join(home, 'config.toml');
  const packageVersionValue = version ?? await readPackageVersion();
  const template = renderAgentFile(await readAgentTemplate(), packageVersionValue);
  const boundary = pinned.error === null
    ? await inspectCodexBoundary(home)
    : {
      blocked: true,
      link: null,
      unknown: false,
      home: { kind: 'link' },
      skills: { kind: 'unchecked' },
      skillDir: { kind: 'unchecked' },
    };
  const boundaryReason = boundary.unknown === true
    ? 'boundary-unverified'
    : (pinned.error?.reason ?? (
      boundary.link === 'codex-home' ? 'codex-home-is-link'
        : boundary.link === 'skills' ? 'skills-dir-is-link'
          : 'skill-dir-is-link'
    ));
  const skillPathBlocked = !boundary.blocked && (boundary.skills?.kind === 'other' || boundary.skillDir?.kind === 'other');
  const ownershipBatch = createBatchedKindClassifier();
  const needSkillRecord = !boundary.blocked && !skillPathBlocked;
  if (needSkillRecord) {
    const skillRecPath = skillOwnershipRecordPath(home, env);
    if (skillRecPath !== null) {
      await ownershipBatch.classifyMany(chainPathsOf(dirname(skillRecPath)));
    }
  }
  const agent = boundary.blocked
    ? {
      state: AGENT_STATES.conflict,
      present: false,
      reason: boundaryReason,
      contents: null,
    }
    : skillPathBlocked
      ? {
        state: AGENT_STATES.conflict,
        present: true,
        reason: 'not-a-regular-file',
        contents: null,
      }
      : await readAgentState(skillPath, template, await recallRecordedSkillTemplate(home, env, ownershipBatch));
  // A READ never writes: this function classifies the files and records nothing. The template
  // digest is recorded only by `install` and by the startup `refreshKnownAgentTemplate`, after
  // those actions themselves wrote and re-proved the file.
  const script = await resolveMcpScript();
  // A host with no provable Node.js runtime is a *reported* state, not a thrown
  // failure: the status still describes the agent file and the operator needs the
  // diagnosis, while every action refuses the MCP write (`MCP_EXECUTABLE_UNRESOLVED`)
  // instead of writing a command it could not prove.
  let node = null;
  let nodeError = null;
  try {
    // `hostNode` states the *host facts* (`execPath`, `resourcesPath`, `versions`,
    // `platform`) of a host this call is asking about; the environment is never
    // overridden by it, because `DSH_NODE_PATH` and friends are operator data that
    // travel in `env`, exactly like `CODEX_HOME` does.
    node = hostNode === null
      ? resolveNodeExecutable()
      : resolveNodeExecutable({ ...hostNode, env: hostNode.env ?? env });
  } catch (error) {
    if (!(error instanceof CodexInstallError)) throw error;
    nodeError = { code: error.code, message: error.message, details: error.details ?? {} };
  }
  const discovery = discoveryPin(discoveryFile ?? defaultDiscoveryPath(env), env);
  // With no executable there is nothing to register: `desired` is `null`, every
  // classification that needs it is short-circuited below, and install/repair refuse.
  const desired = node === null
    ? null
    : desiredMcpCommand({ node, script: script.script, discoveryFile: discovery.path, pinDiscovery: discovery.pin });

  let mcp = { state: MCP_STATES.unreadable, previous: null, reason: null, ownedValues: {}, marked: false, drift: null };
  let configError = null;
  let configPathInfo = { exists: false };
  /**
   * SHA-256 of the whole config document this status classified, or null.
   *
   * This is the plan's receipt: the automatic upgrade records it and re-checks it before
   * writing, so a file changed between the check and the write is refused instead of
   * overwritten. Only the digest is kept — never the text — so no config content,
   * comment or credential can leave through a status response.
   */
  let configFingerprint = null;
  if (boundary.blocked) {
    mcp = {
      state: MCP_STATES.conflict,
      previous: null,
      reason: boundaryReason,
      ownedValues: {},
      marked: false,
      drift: null,
    };
  } else {
    try {
      const loaded = await loadConfig(configPath);
      configPathInfo = { exists: loaded.exists };
      // The fingerprint of the WHOLE document this plan was derived from. It is what the
      // write path re-checks before replacing the file: re-classifying the entry is not
      // enough, because an owned value can change while the entry still looks stale and
      // managed. Only the digest is kept — never the file text — so no config content or
      // credential can travel in a status response.
      configFingerprint = loaded.unreadable === true ? null : digest(loaded.document.text);
      if (loaded.unreadable) {
        configError = { code: 'CODEX_CONFIG_UNREADABLE', message: 'config.toml is not a regular file this plugin may edit' };
      } else if (desired === null) {
        // The executable is the subject of this read's refusal, so the entry is not
        // classified against a command that does not exist.
        mcp = { state: MCP_STATES.unreadable, previous: null, reason: 'no-executable', ownedValues: {}, marked: false, drift: null };
      } else {
        mcp = classifyMcpEntry(loaded.document, desired);
      }
    } catch (error) {
      configError = {
        code: typeof error?.code === 'string' ? error.code : 'CODEX_CONFIG_UNREADABLE',
        message: error?.message ?? 'the Codex config could not be read',
      };
    }
  }

  const status = buildStatus({
    // The REAL directory every action uses, plus the selected spelling so an operator who
    // configured a junction can recognise it. `codexHome` is always the path actually
    // read and written.
    codexHome: home,
    codexHomeSelected: pinned.selected,
    codexHomeLinked: pinned.linked,
    codexHomeLinkTarget: pinned.linkTarget,
    agentPath: skillPath,
    configPath,
    packageVersionValue,
    agent,
    mcp,
    desired,
    script,
    node,
    nodeError,
    discovery,
    configPathInfo,
    configError,
    boundary,
    configFingerprint,
  });
  // The environment the read was taken WITH, kept beside — never inside — the document: the
  // write paths need it to reach the plugin's own data directory (`DSH_HOME`). A
  // non-enumerable property cannot be serialized, spread or returned by an HTTP transport, so
  // no environment value (and no credential in it) can ever leak through a status response.
  Object.defineProperty(status, INTERNAL_ENV, { value: env, enumerable: false, configurable: true });
  return status;
}

/**
 * The default discovery file, resolved the same way the MCP process resolves it.
 * @param {Record<string, string | undefined>} env - environment.
 * @returns {string} absolute path.
 */
function defaultDiscoveryPath(env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  const dshHome = configured === '' ? join(homedir(), '.dsh') : configured;
  return join(resolve(dshHome), 'data', 'dsh-delegate', 'runtime-endpoint.json');
}

/**
 * Compose the status payload the settings page renders.
 * @param {object} parts - collected facts.
 * @returns {object} plain JSON status document.
 */
function buildStatus({
  codexHome,
  codexHomeSelected = null,
  codexHomeLinked = false,
  codexHomeLinkTarget = null,
  agentPath,
  configPath,
  packageVersionValue,
  agent,
  mcp,
  desired,
  script,
  node,
  nodeError = null,
  discovery,
  configPathInfo,
  configError,
  boundary = null,
  configFingerprint = null,
}) {
  const agentOk = agent.state === AGENT_STATES.installed;
  const mcpOk = mcp.state === MCP_STATES.configured;
  const skillTarget = {
    kind: 'skill',
    path: agentPath,
    state: agent.state,
    installed: agentOk,
    managed: agent.state !== AGENT_STATES.conflict && agent.state !== AGENT_STATES.modified,
    reason: agent.reason ?? null,
    expect: agent.contents ?? null,
    recorded: agent.recorded === true,
  };
  return {
    codexHome,
    codexHomeSelected: codexHomeSelected ?? codexHome,
    codexHomeLinked: codexHomeLinked === true,
    codexHomeLinkTarget,
    packageVersion: packageVersionValue,
    boundary: boundary === null
      ? { blocked: false, link: null, unknown: false, home: 'unknown', skills: 'unknown', skillDir: 'unknown' }
      : {
        blocked: boundary.blocked === true,
        link: boundary.blocked === true ? boundary.link : null,
        unknown: boundary.unknown === true,
        home: boundary.home.kind,
        skills: boundary.skills?.kind ?? 'unknown',
        skillDir: boundary.skillDir?.kind ?? 'unknown',
      },
    skill: skillTarget,
    agent: skillTarget,
    mcp: {
      path: configPath,
      exists: configPathInfo.exists === true,
      serverName: MCP_SERVER_NAME,
      state: mcp.state,
      configured: mcpOk,
      previous: mcp.previous,
      reason: mcp.reason,
      drift: mcp.drift ?? null,
      fingerprint: configFingerprint,
      marked: mcp.marked === true,
      desired,
      node,
      nodeResolved: node !== null,
      nodeError,
      script: script.script,
      scriptExists: script.exists,
      discoveryFile: discovery.path,
      discoveryPinned: discovery.pin,
    },
    config: configError === null
      ? { readable: true, error: null }
      : { readable: false, error: configError },
    ready: agentOk && mcpOk && configError === null && node !== null,
    notes: buildNotes({ agent, mcp, script, configError, nodeError }),
  };
}

function buildNotes({ agent, mcp, script, configError, nodeError = null }) {
  const notes = [];
  if (agent.state === AGENT_STATES.modified) {
    notes.push({
      code: 'AGENT_USER_MODIFIED',
      text: agent.reason === 'reference-operator-owned'
        ? 'Codex 技能的规则附页与发布内容不同。插件将保留入口和附页，由你继续管理。'
        : `已存在内容不同的 skills/${SKILL_DIR_NAME}/${SKILL_FILENAME}，本插件不会覆盖或删除它。`
          + (agent.reason === 'edited'
            ? '它与本插件发布过的某个技能模板只在个别字节上不同（可能只改了版本注释或加了你自己的说明）；改回该发布版本的原样内容后，本插件会自动更新它，否则由你继续管理。'
            : '它不是本插件发布过的技能模板，因此插件不会把它当作自己的文件；由你继续管理即可。'),
    });
  }
  if (agent.state === AGENT_STATES.conflict) {
    const text = agent.reason === 'codex-home-is-link'
      ? `Codex home 本身是链接（符号链接或 Windows reparse point/junction），本插件不会穿过它写入或删除 skills/${SKILL_DIR_NAME}/${SKILL_FILENAME}。`
      : agent.reason === 'skills-dir-is-link'
        ? `skills 目录是链接（符号链接或 Windows reparse point/junction），本插件不会穿过它写入或删除 ${SKILL_DIR_NAME}/${SKILL_FILENAME}。`
        : agent.reason === 'skill-dir-is-link'
          ? `skills/${SKILL_DIR_NAME} 目录是链接（符号链接或 Windows reparse point/junction），本插件不会穿过它写入或删除 ${SKILL_FILENAME}。`
          : agent.reason === 'boundary-unverified'
            ? 'Codex home 或 skills 目录无法确认是真实目录（可能缺少 Windows PowerShell），本插件不会写入或删除任何文件。'
            : `skills/${SKILL_DIR_NAME}/${SKILL_FILENAME} 不是普通文件（可能是链接或目录），本插件不会改动它。`;
    notes.push({ code: 'AGENT_PATH_CONFLICT', text });
  }
  if (agent.state === AGENT_STATES.outdated) {
    notes.push({
      code: 'AGENT_OUTDATED',
      text: agent.reason === 'reference-missing'
        ? 'Codex 技能缺少规则附页。插件启动时会补齐，也可以点「安装 / 更新 TaskBridge 技能」恢复。'
        : '已安装的技能文件是旧版本（与某个已发布版本逐字节相同）。插件下次启动时会自动刷新为当前版本；也可以点「安装 / 更新 TaskBridge 技能」立即更新。',
    });
  }
  if (mcp.state === MCP_STATES.conflict) {
    notes.push({
      code: 'MCP_ENTRY_CONFLICT',
      text: mcp.reason === 'unmanaged-entry'
        ? `config.toml 中已有同名的 mcp_servers.${MCP_SERVER_NAME} 条目，但没有本插件的托管标记注释，视为你自己写的：本插件不会更新或删除它；请自行删除或改名后再点安装。`
        : (mcp.reason === 'args-shape-not-ours'
          ? `config.toml 中已有的 mcp_servers.${MCP_SERVER_NAME} 条目带托管标记，但入口脚本与当前安装不同。若那是本插件的另一处真实安装，点「安装 / 更新 TaskBridge 技能」或「仅修复 MCP 配置」会在证明后采纳；否则本插件不会替换它。`
          : `config.toml 中已有同名的 mcp_servers.${MCP_SERVER_NAME} 条目，但内容不是本插件写入的形态（${mcp.reason ?? 'unknown'}）。本插件不会替换它；请自行删除或改名后再点安装。`),
    });
  }
  if (mcp.state === MCP_STATES.outdated) {
    // Stated per stale owned fact, because "outdated" alone does not tell an operator
    // what will change. A missing `tool_timeout_sec` is the core startup migration. (`args`
    // drift cannot reach this state any more — a differing script is a `conflict` that only
    // an explicit install/repair may adopt — but the branch is kept truthful for any path
    // that still reports it.)
    const drift = Array.isArray(mcp.drift) ? mcp.drift : [];
    const reasons = [];
    if (drift.includes('tool_timeout_sec')) {
      reasons.push(`缺少或不是托管条目应写入的 tool_timeout_sec = ${String(DELEGATE_TOOL_TIMEOUT_SEC)}（客户端可能因此更早结束一次长时间等待；该字段只是请求客户端放宽，客户端自身的超时限制仍然有效）`);
    }
    if (drift.includes('args')) reasons.push('入口脚本路径已不是当前安装位置（需用显式安装/修复证明后采纳；启动自检不会改写）');
    if (drift.includes('env')) reasons.push(`其 env.${DISCOVERY_ENV_VAR} 与当前发现文件不一致`);
    notes.push({
      code: 'MCP_ENTRY_OUTDATED',
      text: `已安装的 mcp_servers.${MCP_SERVER_NAME} 是本插件写入的托管条目，但已经过期：${reasons.length === 0 ? '需要更新' : reasons.join('；')}。插件下次启动时会自动在原地更新它；也可以点「安装 / 更新 TaskBridge 技能」立即更新。`,
    });
  }
  if (configError !== null) {
    notes.push({ code: configError.code, text: `无法安全读取 config.toml：${configError.message}` });
  }
  if (nodeError !== null) {
    // The exact defect this release fixes: the desktop application executable must
    // never become the MCP command, so "no Node runtime" is a stated refusal.
    notes.push({
      code: 'MCP_EXECUTABLE_UNRESOLVED',
      text: '无法确定可用的 Node.js 可执行文件（桌面应用自身的 exe 不会被写入 Codex 配置，裸 node 也不会）。'
        + `请把 ${MCP_NODE_ENV_VARS[0]} 设为 node 可执行文件的绝对路径后重启 DSH；在此之前 MCP 条目不会被写入。`,
    });
  }
  if (!script.exists) {
    notes.push({ code: 'MCP_SCRIPT_MISSING', text: '包内未找到 bin/dsh-delegate-mcp.js，无法注册成可用的 MCP 入口。' });
  }
  return notes;
}

/**
 * Perform one explicit operator action.
 *
 * The four actions have deliberately different write sets, and `repair` is the one an
 * operator reaches for when only the MCP registration looks wrong:
 *
 *   * `status`  — reads only;
 *   * `install` — writes the agent file (when it is absent, or a byte-exact known
 *     prior build of it) **and** the owned MCP entry;
 *   * `repair`  — the MCP entry only. It never creates, refreshes or deletes the
 *     agent file, so a missing or outdated agent is reported by the returned status
 *     and left exactly as it was. This is the contract the settings page's
 *     “仅修复 MCP 配置” button and `docs/codex-integration.md` state;
 *   * `remove`  — deletes only an unchanged managed agent file and only an MCP entry
 *     this plugin still owns.
 *
 * Every action ends by returning a fresh status report, so the page never has to
 * guess what happened.
 * @param {string} action - one of {@link CODEX_ACTIONS}.
 * @param {object} options - `codexHome`, `env`, `discoveryFile`, `version`, `hostNode`.
 * @returns {Promise<{ action: string, changed: string[], refused: object[], status: object }>} outcome.
 * @throws {CodexInstallError} on invalid arguments.
 */
export async function runCodexAction(action, {
  codexHome = null,
  env = process.env,
  discoveryFile,
  version = null,
  hostNode = null,
} = {}) {
  if (!CODEX_ACTIONS.includes(action)) {
    throw new CodexInstallError('CODEX_ACTION_INVALID', `unknown Codex action ${JSON.stringify(action)}`);
  }
  // An explicit home must be absolute; otherwise the environment decides, and a
  // relative `CODEX_HOME` is refused there rather than resolved against the cwd.
  if (codexHome !== null && (typeof codexHome !== 'string' || codexHome.trim() === '' || !isAbsolute(codexHome))) {
    throw new CodexInstallError('CODEX_HOME_INVALID', 'the Codex home must be an absolute path');
  }
  const selected = codexHome === null ? resolveCodexHome({ env }) : requireCodexHome(codexHome);
  // Pin the selected root ONCE, so install, repair and remove all act on the same real
  // directory even if the alias is retargeted while this action runs.
  const pinned = await pinCodexHome(selected);
  const home = pinned.real;
  /**
   * Attach the SELECTED spelling to a status document read from the pinned real path.
   *
   * `readCodexStatus` was handed the real directory, so its own "selected" is that
   * directory; the operator's spelling comes from here.
   * @param {object} status - status read against `home`.
   * @returns {object} the same status, annotated.
   */
  const annotated = (status) => ({
    ...status,
    codexHomeSelected: pinned.selected,
    codexHomeLinked: pinned.linked,
    codexHomeLinkTarget: pinned.linkTarget,
  });
  if (action === 'status') {
    const status = await readCodexStatus({ codexHome: home, env, discoveryFile, version, hostNode });
    return { action, changed: [], refused: [], status: annotated(status) };
  }

  const before = await readCodexStatus({ codexHome: home, env, discoveryFile, version, hostNode });
  /** @type {string[]} */
  const changed = [];
  /** @type {object[]} */
  const refused = [];

  // Re-prove the boundary immediately before writing. The status document was read a
  // moment ago and a link can have replaced the home or `agents/` since; that link is
  // refused here instead of being followed by `mkdir` or the exclusive create below.
  const linked = before.boundary?.blocked === true
    ? linkedBoundaryRefusal(before)
    : null;
  if (linked !== null) {
    refused.push(linked);
    return { action, changed, refused, status: annotated(before) };
  }

  if (action === 'remove') {
    await removeManaged(before, { changed, refused });
  } else if (action === 'repair') {
    // MCP only: the agent file is not touched at all — not created, not refreshed,
    // not deleted. The returned status still reports its real state.
    await installMcpEntry(before, { changed, refused });
  } else {
    await installManaged(before, { changed, refused });
  }

  const status = await readCodexStatus({ codexHome: home, env, discoveryFile, version, hostNode });
  return { action, changed, refused, status: annotated(status) };
}

/**
 * Install the managed files: the agent file, then the MCP entry.
 *
 * Only `install` reaches this. `repair` calls {@link installMcpEntry} directly so it
 * cannot create or refresh an agent as a side effect.
 * @param {object} before - status read before the change.
 * @param {{ changed: string[], refused: object[] }} outcome - mutable outcome.
 * @returns {Promise<void>} resolves after both targets were attempted.
 */
async function installManaged(before, outcome) {
  await installManagedAgent(before, outcome);
  await installMcpEntry(before, outcome);
}

/**
 * Refresh only a skill file whose complete bytes match a known shipped template.
 *
 * This is called during plugin activation so a plugin upgrade can migrate a
 * previously shipped agent automatically. It never creates a missing file and
 * never touches config.toml, unless `refreshMcp` is true; all replacement writes
 * still re-prove the exact bytes immediately before the atomic rename.
 * @param {object} options - same Codex home and version options as the status reader,
 *   plus `refreshMcp`: also upgrade an OUTDATED managed MCP entry (see
 *   {@link refreshManagedIntegration}); `backupDir`: where a pre-write copy is kept;
 *   `plan`: a status document captured EARLIER, used instead of a fresh read. The plan
 *   seam exists so the check-then-write window can be tested deterministically: the
 *   write path must refuse a file that no longer matches the plan's digest.
 * @returns {Promise<{ changed: string[], refused: object[], status: object }>} migration result.
 */
export async function refreshKnownAgentTemplate(options = {}) {
  const {
    codexHome = null, env = process.env, discoveryFile, version = null, hostNode = null, refreshMcp = false,
    backupDir = null, plan = null,
  } = options;
  if (codexHome !== null && (typeof codexHome !== 'string' || codexHome.trim() === '' || !isAbsolute(codexHome))) {
    throw new CodexInstallError('CODEX_HOME_INVALID', 'the Codex home must be an absolute path');
  }
  // A selected ROOT link is allowed and pinned here too, so a startup refresh migrates the
  // same real directory the settings page installs into (and a `plan` captured by the
  // caller was itself read through the same pin).
  const selectedRoot = codexHome === null ? resolveCodexHome({ env }) : requireCodexHome(codexHome);
  const home = (await pinCodexHome(selectedRoot)).real;
  const before = (plan === undefined || plan === null)
    ? await readCodexStatus({ codexHome: home, env, discoveryFile, version, hostNode })
    : plan;
  const changed = [];
  const refused = [];

  if (before.boundary?.blocked === true) {
    // A link (or an unverifiable directory) at `$CODEX_HOME` or `$CODEX_HOME/agents`
    // blocks EVERY write, so the check reports that one refusal and writes nothing. It
    // is reported even when the visible state shows nothing stale: "the boundary cannot
    // be proved" is itself the diagnosis the operator needs, and staying silent here is
    // how a startup migration came to look successful while doing nothing.
    refused.push(linkedBoundaryRefusal(before));
  } else {
    if (before.agent.state === AGENT_STATES.outdated) {
      await installManagedAgent(before, { changed, refused });
    }
    if (refreshMcp === true) {
      // The automatic MCP half: only a provably-owned, merely-stale definition is
      // rewritten, and only after the boundary and the config digest are re-proved. It
      // never CREATES the entry: a home without one is left without one, because a
      // plugin upgrade is not an install.
      if (before.config?.readable === true && before.mcp.state === MCP_STATES.outdated) {
        await upgradeOutdatedMcpEntry(before, { changed, refused }, { backupDir });
      }
    }
  }

  const status = await readCodexStatus({ codexHome: home, env, discoveryFile, version, hostNode });
  return { changed, refused, status };
}

function skillReferences(entryPath, entry) {
  if (typeof entry !== 'string' || entry === '') return [];
  const seen = new Set();
  const list = [];
  for (const match of entry.matchAll(SKILL_COMPANION_LINKS)) {
    const [, name, sha256] = match;
    if (seen.has(name)) continue;
    seen.add(name);
    list.push({ name, sha256, path: join(dirname(entryPath), name) });
  }
  return list;
}

async function firstConflictingReference(entryPath, entry) {
  for (const reference of skillReferences(entryPath, entry)) {
    if (referenceConflicts(reference, await inspectFile(reference.path))) {
      return reference;
    }
  }
  return null;
}

function referenceConflicts(reference, inspected) {
  return inspected.kind !== 'missing'
    && (inspected.kind !== 'file' || digestLf(inspected.contents) !== reference.sha256);
}

function skillReferenceRefusal(path, reason) {
  return {
    target: 'agent',
    code: reason === 'reference-operator-owned' ? 'AGENT_USER_MODIFIED' : 'AGENT_PATH_CONFLICT',
    path,
    reason,
    message: 'the Codex skill reference could not be installed or removed safely',
  };
}

// Publish new companion files alongside any older ones. Replacing the entry switches versions;
// Codex sessions which already loaded the old entry can still read their companions.
async function installSkillReferences(references, outcome) {
  let anyCreated = false;
  for (const reference of references) {
    const packaged = await inspectFile(join(dirname(TEMPLATE_PATH), reference.name));
    if (packaged.kind !== 'file' || digestLf(packaged.contents) !== reference.sha256) {
      outcome.refused.push(skillReferenceRefusal(reference.path,
        packaged.kind === 'missing' ? 'reference-not-packaged' : 'reference-template-mismatch'));
      return 'refused';
    }
    const current = await inspectFile(reference.path);
    if (referenceConflicts(reference, current)) {
      outcome.refused.push(skillReferenceRefusal(reference.path, 'reference-operator-owned'));
      return 'refused';
    }
    if (current.kind === 'file') continue;
    if (await createFileExclusive(reference.path, packaged.contents) === 'created') {
      anyCreated = true;
      continue;
    }
    const raced = await inspectFile(reference.path);
    if (raced.kind === 'file' && !referenceConflicts(reference, raced)) continue;
    outcome.refused.push(skillReferenceRefusal(reference.path, 'reference-created-concurrently'));
    return 'refused';
  }
  return anyCreated ? 'created' : 'unchanged';
}

/**
 * Install or refresh the managed agent file without touching the MCP entry.
 *
 * Both successful writes end with `recordAgentTemplate`, which re-reads the file and records the
 * template digest only when those bytes are exactly what this build renders. A refused write
 * records nothing.
 */
async function installManagedAgent(before, outcome) {
  const { agent } = before;
  if (agent.state === AGENT_STATES.installed) return;
  if (agent.state === AGENT_STATES.modified || agent.state === AGENT_STATES.conflict) {
    if (agent.reason === 'reference-operator-owned') {
      const bad = await firstConflictingReference(agent.path, agent.expect);
      outcome.refused.push(skillReferenceRefusal(bad?.path ?? agent.path, agent.reason));
      return;
    }
    outcome.refused.push({
      target: 'agent',
      code: agent.state === AGENT_STATES.modified ? 'AGENT_USER_MODIFIED' : 'AGENT_PATH_CONFLICT',
      message: 'an agent file with different contents already exists and was left untouched',
      path: agent.path,
    });
    return;
  }

  const boundary = await inspectCodexBoundary(before.codexHome);
  if (boundary.blocked) {
    outcome.refused.push(linkedBoundaryRefusal({ ...before, boundary }));
    return;
  }
  if (boundary.skills.kind === 'other' || boundary.skillDir.kind === 'other') {
    outcome.refused.push(skillReferenceRefusal(agent.path, 'reference-boundary-changed'));
    return;
  }
  if (boundary.skillDir.kind !== 'directory') {
    await mkdir(dirname(agent.path), { recursive: true, mode: 0o700 });
    const liveBoundary = await inspectCodexBoundary(before.codexHome);
    if (liveBoundary.blocked || liveBoundary.skillDir.kind !== 'directory') {
      outcome.refused.push(skillReferenceRefusal(agent.path, 'reference-boundary-changed'));
      return;
    }
  }

  const template = renderAgentFile(await readAgentTemplate(), before.packageVersion);
  const previousConflict = await firstConflictingReference(agent.path, agent.expect);
  const references = await installSkillReferences(skillReferences(agent.path, template), outcome);
  if (references === 'refused') return;

  if (agent.state === AGENT_STATES.missing) {
    const created = await createFileExclusive(agent.path, template);
    if (created === 'exists') {
      outcome.refused.push({
        target: 'agent',
        code: 'AGENT_PATH_CONFLICT',
        message: 'an agent file appeared while installing and was left untouched',
        path: agent.path,
        reason: 'created-concurrently',
      });
      return;
    }
  } else {
    if (previousConflict !== null) {
      outcome.refused.push(skillReferenceRefusal(previousConflict.path, 'reference-operator-owned'));
      return;
    }
    const current = await inspectFile(agent.path);
    if (current.kind !== 'file' || current.contents !== agent.expect) {
      outcome.refused.push({
        target: 'agent',
        code: 'AGENT_USER_MODIFIED',
        message: 'the agent file changed while updating and was left untouched',
        path: agent.path,
      });
      return;
    }
    if (sameAgentText(current.contents, template)) {
      // Restored a missing companion for the current entry. Its ownership record still applies.
      if (references === 'created') outcome.changed.push('agent');
      return;
    }
    await writeFileAtomic(agent.path, template);
  }
  await recordAgentTemplate(before);
  outcome.changed.push('agent');
}

/**
 * Register the owned MCP entry, refusing anything this plugin cannot prove is its own.
 *
 * This is the whole of `repair`, and the second half of `install`. It reads and writes
 * `config.toml` only: the agent file is never inspected for writing here.
 * @param {object} before - status read before the change.
 * @param {{ changed: string[], refused: object[] }} outcome - mutable outcome.
 * @returns {Promise<void>} resolves after the target was attempted.
 */
async function installMcpEntry(before, outcome) {
  const { mcp } = before;
  if (mcp.scriptExists !== true) {
    outcome.refused.push({
      target: 'mcp',
      code: 'MCP_SCRIPT_MISSING',
      message: 'the package MCP entry point is missing, so the Codex entry would not start',
      path: mcp.script,
    });
    return;
  }
  if (mcp.nodeResolved !== true || mcp.desired === null) {
    // Fail closed: an entry whose `command` could not be proved to be a Node.js
    // executable is never written. Writing the desktop application's own path (the
    // pre-0.1.7 behaviour) would make Codex launch a second GUI.
    outcome.refused.push({
      target: 'mcp',
      code: 'MCP_EXECUTABLE_UNRESOLVED',
      message: mcp.nodeError?.message
        ?? 'no Node.js executable could be proved for the Codex MCP command, so no entry was written',
      path: mcp.path,
      details: mcp.nodeError?.details ?? {},
    });
    return;
  }
  if (before.config.readable !== true) {
    outcome.refused.push({
      target: 'mcp',
      code: before.config.error?.code ?? 'CODEX_CONFIG_UNREADABLE',
      message: before.config.error?.message ?? 'the Codex config could not be read',
      path: mcp.path,
    });
    return;
  }
  if (mcp.state === MCP_STATES.conflict) {
    // Explicit install/repair may adopt a marked entry whose script points to another
    // verified installation of this package (moved-install upgrade). Everything else
    // stays refused and byte-identical.
    if (mcp.marked === true && mcp.reason === 'args-shape-not-ours') {
      await upgradeOutdatedMcpEntry(before, outcome, { allowMovedInstall: true, requireBackup: false });
      return;
    }
    outcome.refused.push({
      target: 'mcp',
      code: 'MCP_ENTRY_CONFLICT',
      message: mcp.reason === 'unmanaged-entry'
        ? 'a same-name mcp_servers.dsh-delegate entry without the plugin marker already exists and was left untouched'
        : 'a different mcp_servers.dsh-delegate entry already exists and was left untouched',
      path: mcp.path,
      reason: mcp.reason,
    });
    return;
  }
  if (mcp.state === MCP_STATES.configured) return;

  const loaded = await loadConfig(mcp.path);
  const desired = mcp.desired;
  const classification = classifyMcpEntry(loaded.document, desired);
  if (!MANAGEABLE_MCP_STATES.has(classification.state)) {
    // The file changed between the read and the write; never overwrite a definition
    // that stopped being ours.
    outcome.refused.push({
      target: 'mcp',
      code: 'MCP_ENTRY_CONFLICT',
      message: 'the mcp_servers.dsh-delegate entry changed concurrently and was left untouched',
      path: mcp.path,
      reason: classification.reason ?? classification.state,
    });
    return;
  }
  const next = applyMcpEntry(loaded.document, desired, classification);
  if (next === null) return;
  await mkdir(dirname(mcp.path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(mcp.path, next);
  outcome.changed.push('mcp');
}

/**
 * Re-verify boundary and config digest against the plan before rewriting `config.toml`.
 * @param {object} before - status read before the change.
 * @param {{ changed: string[], refused: object[] }} outcome - mutable outcome.
 * @param {object} [options] - error/message overrides.
 * @returns {Promise<TomlDocument | null>} current document when unchanged, otherwise null.
 */
async function reverifyCodexConfig(before, outcome, {
  changedMessage,
  unreadableCode = 'CODEX_CONFIG_UNREADABLE',
  unsupportedCode = 'CODEX_CONFIG_UNSUPPORTED',
  readErrorMessage = 'the Codex config could not be read',
  conflictCode = 'MCP_ENTRY_CONFLICT',
} = {}) {
  const { mcp } = before;
  const boundary = await inspectCodexBoundary(before.codexHome);
  if (boundary.blocked === true) {
    outcome.refused.push(linkedBoundaryRefusal({ ...before, boundary }));
    return null;
  }
  let loaded;
  try {
    loaded = await loadConfig(mcp.path);
  } catch (error) {
    outcome.refused.push({
      target: 'mcp',
      code: typeof error?.code === 'string' ? error.code : unreadableCode,
      message: typeof error?.message === 'string' ? error.message : readErrorMessage,
      path: mcp.path,
    });
    return null;
  }
  if (loaded.unreadable === true) {
    outcome.refused.push({
      target: 'mcp',
      code: unsupportedCode,
      message: 'the Codex config is not readable as TOML and was left untouched',
      path: mcp.path,
    });
    return null;
  }
  if (typeof mcp.fingerprint !== 'string' || digest(loaded.document.text) !== mcp.fingerprint) {
    outcome.refused.push({
      target: 'mcp',
      code: conflictCode,
      message: changedMessage,
      path: mcp.path,
      reason: 'config-changed',
    });
    return null;
  }
  return loaded.document;
}

async function upgradeOutdatedMcpEntry(before, outcome, options = {}) {
  const { mcp } = before;
  const allowMovedInstall = options.allowMovedInstall === true;
  const requireBackup = options.requireBackup !== false;
  const isMovedInstall = allowMovedInstall && mcp.state === MCP_STATES.conflict && mcp.reason === 'args-shape-not-ours';
  if (mcp.state !== MCP_STATES.outdated && !isMovedInstall) return;
  const refuse = (code, message, extra = {}) => {
    outcome.refused.push({ target: 'mcp', code, message, path: mcp.path, ...extra });
  };
  if (mcp.desired === null || mcp.nodeResolved !== true) {
    refuse('MCP_EXECUTABLE_UNRESOLVED', mcp.nodeError?.message
      ?? 'no Node.js executable could be proved for the Codex MCP command, so the stale entry was left untouched',
    { details: mcp.nodeError?.details ?? {} });
    return;
  }
  if (mcp.scriptExists !== true) {
    outcome.refused.push({
      target: 'mcp',
      code: 'MCP_SCRIPT_MISSING',
      message: 'the package MCP entry point is missing, so the stale Codex entry was left untouched',
      path: mcp.script,
    });
    return;
  }
  if (requireBackup && (typeof options.backupDir !== 'string' || options.backupDir.trim() === '')) {
    refuse('MCP_ENTRY_BACKUP_UNAVAILABLE',
      'no trusted backup location was supplied, so the stale entry was left untouched');
    return;
  }
  const gate = await isOwnedStaleEntry(
    { state: mcp.state, marked: mcp.marked, previous: mcp.previous },
    mcp.desired,
    { allowMovedInstall },
  );
  if (gate.owned !== true) {
    refuse('MCP_ENTRY_CONFLICT',
      'the stale mcp_servers.dsh-delegate entry could not be verified as owned and was left untouched. 安装 / 更新 TaskBridge 技能 can update entries from a verifiable previous installation',
      { reason: gate.reason });
    return;
  }
  const doc = await reverifyCodexConfig(before, outcome, {
    changedMessage: 'config.toml changed after the upgrade was checked, so nothing was written',
    unsupportedCode: 'MCP_ENTRY_CONFLICT',
  });
  if (doc === null) return;
  const classification = classifyMcpEntry(doc, mcp.desired);
  const reGate = await isOwnedStaleEntry(classification, mcp.desired, { allowMovedInstall });
  if (reGate.owned !== true) {
    refuse('MCP_ENTRY_CONFLICT',
      'the mcp_servers.dsh-delegate entry is no longer the stale, provably-owned definition that was checked, so nothing was written',
      { reason: reGate.reason });
    return;
  }
  const originalText = doc.text;
  const asStale = classification.state === MCP_STATES.conflict
    ? { ...classification, state: MCP_STATES.outdated, reason: null }
    : classification;
  const next = applyMcpEntry(doc, mcp.desired, asStale);
  if (next === null) return;
  if (requireBackup) {
    const backup = await backupConfigBeforeWrite(mcp.path, originalText, options.backupDir);
    if (backup.ok !== true) {
      refuse('MCP_ENTRY_BACKUP_FAILED',
        `the config could not be backed up before the upgrade (${backup.reason}), so nothing was written`);
      return;
    }
  }
  await mkdir(dirname(mcp.path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(mcp.path, next);
  outcome.changed.push('mcp');
}

/**
 * Keep a protected copy of `config.toml` before an automatic migration rewrites it.
 *
 * Precondition for unattended upgrades: requires an absolute destination directory,
 * refuses a link or non-directory at the target path, uses a digest-derived filename
 * for idempotency, and writes atomically with owner-only permissions.
 * @param {string} configPath - the file that is about to change (for the record only).
 * @param {string} contents - its current bytes.
 * @param {string} backupDir - trusted destination directory.
 * @returns {Promise<{ ok: true, path: string } | { ok: false, reason: string }>} outcome.
 */
async function backupConfigBeforeWrite(configPath, contents, backupDir) {
  void configPath;
  if (typeof backupDir !== 'string' || backupDir.trim() === '') {
    return { ok: false, reason: 'no-backup-directory' };
  }
  if (!isAbsolute(backupDir)) return { ok: false, reason: 'backup-directory-not-absolute' };
  const targetDir = resolve(backupDir);
  const initial = await inspectDirectory(targetDir);
  if (initial.kind === 'link') return { ok: false, reason: 'backup-directory-is-a-link' };
  if (initial.kind === 'other') return { ok: false, reason: 'backup-directory-not-a-directory' };
  if (initial.kind === 'unknown') return { ok: false, reason: 'backup-directory-unverified' };
  if (initial.kind === 'missing') {
    try {
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
    } catch {
      return { ok: false, reason: 'backup-directory-unwritable' };
    }
    const created = await inspectDirectory(targetDir);
    if (created.kind !== 'directory') return { ok: false, reason: 'backup-directory-not-a-directory' };
  }
  const target = join(targetDir, `codex-config-before-${digest(contents).slice(0, 16)}.toml`);
  let existing;
  try {
    existing = await lstat(target);
  } catch (error) {
    if (error?.code !== 'ENOENT') return { ok: false, reason: 'backup-target-unreadable' };
    existing = null;
  }
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isFile()) return { ok: false, reason: 'backup-target-not-a-regular-file' };
    try {
      const previous = await readFile(target, 'utf8');
      if (previous !== contents) return { ok: false, reason: 'backup-target-differs' };
      return { ok: true, path: target };
    } catch {
      return { ok: false, reason: 'backup-target-unreadable' };
    }
  }
  try {
    await writeFileAtomic(target, contents);
  } catch {
    return { ok: false, reason: 'backup-write-failed' };
  }
  return { ok: true, path: target };
}

/**
 * Delete the managed agent file — but only after re-proving it is still that file.
 *
 * The status read is already stale by the time a removal runs: the operator, an editor
 * or another tool may have rewritten the file after it. Deleting on the strength of the
 * earlier verdict would destroy that file, so ownership is re-proved here, at the last
 * moment, from the file itself: it must still be a *regular* file (not a link, not a
 * directory) whose bytes are exactly the managed content the status derived its verdict
 * from. `agent.expect` is that content, so the comparison is content identity, not a
 * timestamp or a size that a rewrite could accidentally preserve.
 *
 * Exported because it is the smallest unit that implements the guarantee: a test can
 * call it with a status captured earlier and prove that a file rewritten in between
 * survives. Every caller must pass the `agent` block of a status document.
 * @param {{ path: string, expect: string | null }} agent - the agent target of a status read.
 * @returns {Promise<{ code: string | null, target?: string, message?: string, path?: string, reason?: string }>}
 *   `{ code: null }` when the file was deleted; otherwise the refusal to report.
 */
export async function removeManagedAgentFile(agent) {
  const current = await inspectFile(agent.path);
  if (current.kind === 'missing') {
    // Nothing to delete: the file this read classified is already gone. Reported as a
    // refusal rather than a change, so the outcome never overstates what happened.
    return {
      target: 'agent',
      code: 'AGENT_PATH_CONFLICT',
      message: 'the agent file disappeared before it could be removed and nothing was deleted',
      path: agent.path,
      reason: 'missing-before-removal',
    };
  }
  if (current.kind !== 'file') {
    return {
      target: 'agent',
      code: 'AGENT_PATH_CONFLICT',
      message: 'the agent path stopped being a regular file before removal and was left untouched',
      path: agent.path,
      reason: 'not-a-regular-file',
    };
  }
  if (typeof agent.expect !== 'string' || current.contents !== agent.expect) {
    return {
      target: 'agent',
      code: 'AGENT_USER_MODIFIED',
      message: 'the agent file changed after it was inspected and was left untouched',
      path: agent.path,
      reason: 'modified-before-removal',
    };
  }
  try {
    await unlink(agent.path);
    await rmdir(dirname(agent.path)).catch(() => {});
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // Raced away between the read and the unlink; still not a change of ours.
      return {
        target: 'agent',
        code: 'AGENT_PATH_CONFLICT',
        message: 'the agent file disappeared before it could be removed and nothing was deleted',
        path: agent.path,
        reason: 'missing-before-removal',
      };
    }
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY') {
      return {
        target: 'agent',
        code: 'AGENT_PATH_CONFLICT',
        message: 'the agent file could not be removed and was left in place',
        path: agent.path,
        reason: 'unlink-refused',
      };
    }
    throw error;
  }
  return { code: null };
}

/**
 * Remove only what this plugin still owns.
 * @param {object} before - status read before the change.
 * @param {{ changed: string[], refused: object[] }} outcome - mutable outcome.
 * @returns {Promise<void>} resolves after both targets were attempted.
 */
async function removeManaged(before, outcome) {
  const { agent, mcp } = before;
  if (agent.state === AGENT_STATES.installed || agent.state === AGENT_STATES.outdated) {
    const references = skillReferences(agent.path, agent.expect);
    const conflictRef = await firstConflictingReference(agent.path, agent.expect);
    const verdict = conflictRef !== null
      ? skillReferenceRefusal(conflictRef.path, 'reference-operator-owned')
      : await removeManagedAgentFile(agent);
    if (verdict.code === null) {
      outcome.changed.push('agent');
      for (const reference of references) {
        const current = await inspectFile(reference.path);
        if (referenceConflicts(reference, current)) {
          outcome.refused.push(skillReferenceRefusal(reference.path, 'reference-operator-owned'));
        } else if (current.kind === 'file') {
          const removed = await removeManagedAgentFile({ path: reference.path, expect: current.contents });
          if (removed.code !== null) outcome.refused.push(removed);
        }
      }
    } else outcome.refused.push(verdict);
  } else if (agent.state === AGENT_STATES.modified) {
    if (agent.reason === 'reference-operator-owned') {
      const bad = await firstConflictingReference(agent.path, agent.expect);
      outcome.refused.push(skillReferenceRefusal(bad?.path ?? agent.path, agent.reason));
    } else {
      outcome.refused.push({
        target: 'agent',
        code: 'AGENT_USER_MODIFIED',
        message: 'the agent file differs from the managed template and was left untouched',
        path: agent.path,
      });
    }
  } else if (agent.state === AGENT_STATES.conflict) {
    outcome.refused.push({
      target: 'agent',
      code: 'AGENT_PATH_CONFLICT',
      message: 'the agent path is not a regular file managed by this plugin and was left untouched',
      path: agent.path,
    });
  }

  if (before.config.readable !== true) {
    outcome.refused.push({
      target: 'mcp',
      code: before.config.error?.code ?? 'CODEX_CONFIG_UNREADABLE',
      message: before.config.error?.message ?? 'the Codex config could not be read',
      path: mcp.path,
    });
    return;
  }
  if (mcp.state !== MCP_STATES.configured && mcp.state !== MCP_STATES.outdated) {
    if (mcp.state === MCP_STATES.conflict) {
      outcome.refused.push({
        target: 'mcp',
        code: 'MCP_ENTRY_CONFLICT',
        message: 'the mcp_servers.dsh-delegate entry was not written by this plugin and was left untouched',
        path: mcp.path,
        reason: mcp.reason,
      });
    }
    return;
  }

  const loaded = await loadConfig(mcp.path);
  const classification = classifyMcpEntry(loaded.document, mcp.desired);
  if (classification.state !== MCP_STATES.configured && classification.state !== MCP_STATES.outdated) {
    outcome.refused.push({
      target: 'mcp',
      code: 'MCP_ENTRY_CONFLICT',
      message: 'the mcp_servers.dsh-delegate entry stopped being one this plugin manages and was left untouched',
      path: mcp.path,
      reason: classification.reason ?? classification.state,
    });
    return;
  }
  const { removed } = removeMcpEntry(loaded.document);
  if (!removed) return;
  await writeFileAtomic(mcp.path, loaded.document.text);
  outcome.changed.push('mcp');
}

/**
 * The status document without the internal ownership bytes.
 *
 * `agent.expect` carries the exact file a refresh may replace. It is what the
 * installer compares against right before its rename, so it must travel with the
 * status `installManaged` receives — but it is not part of the operator-facing
 * contract and would only bloat every HTTP response, so transports strip it.
 * @param {object} status - a document from {@link readCodexStatus}.
 * @returns {object} a shallow copy with the internal field removed.
 */
export function publicCodexStatus(status) {
  if (status === null || typeof status !== 'object') return status;
  const { expect: _ignored, recorded: _record, ...agent } = status.agent ?? {};
  const { expect: _skillIgnored, recorded: _skillRecord, ...skill } = status.skill ?? agent;
  const { fingerprint: _receipt, ...mcp } = status.mcp ?? {};
  return { ...status, skill, agent, mcp };
}

/** Re-exported for callers that need to render a path list consistently. */
export { delimiter };

