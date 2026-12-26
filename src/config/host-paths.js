// Pure host path, Node.js executable resolution, Windows directory boundary
// inspection, and TaskBridge MCP entry provenance rules shared by L4 guards
// and L1 host installers.
//
// Living in `src/config/` keeps L4 (`src/runtime/self-mcp-guard.js`) free of
// reverse imports into `src/codex/` or `src/http/`, and keeps host installers
// (`antigravity`, `claude-code`) free of cross-installer coupling to `codex`.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Route prefix owned by the local execution plane. Deliberately not under `/api`. */
export const EXECUTION_PREFIX = '/dsh-delegate/x';

export const PACKAGE_NAME = 'dsh-taskbridge';
export const MCP_BIN_NAME = 'dsh-delegate-mcp';
export const MCP_ENTRY_RELATIVE = join('bin', 'dsh-delegate-mcp.js');
export const DISCOVERY_ENV_VAR = 'DSH_DELEGATE_DISCOVERY_FILE';

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** Environment overrides that may name the Node.js used for the MCP server. */
export const MCP_NODE_ENV_VARS = Object.freeze(['DSH_NODE_PATH', 'DSH_NODE_EXECUTABLE', 'CODEX_MCP_NODE_PATH']);

export function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function packagedNodePath(resourcesRoot) {
  return join(
    resolve(resourcesRoot),
    'runtime',
    'primary-runtime',
    'dependencies',
    'node',
    'bin',
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
}

export function isNodeExecutableName(value) {
  const name = String(value ?? '').replace(/^.*[\\/]/u, '').toLowerCase();
  return name === 'node' || name === 'node.exe' || /^node(?:-[0-9][^/\\]*)?\.exe$/u.test(name);
}

export function hostRuntimeKind({ versions = process.versions, resourcesPath = process.resourcesPath } = {}) {
  const electron = typeof versions?.electron === 'string' ? versions.electron.trim() : '';
  if (electron !== '') return 'electron';
  if (typeof resourcesPath === 'string' && resourcesPath.trim() !== '') return 'electron';
  return 'node';
}

export function resolveNodeExecutable({
  env = process.env,
  execPath = process.execPath,
  resourcesPath = process.resourcesPath,
  versions = process.versions,
  platform = process.platform,
  createError = null,
} = {}) {
  const executablePath = typeof execPath === 'string' && execPath.trim() !== '' && isAbsolute(execPath)
    ? resolve(execPath)
    : '';

  const inspect = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return { reason: 'unset' };
    if (!isAbsolute(value)) return { reason: 'not-absolute' };
    const candidate = resolve(value);
    if (isNodeExecutableName(candidate) === false) return { reason: 'not-a-node-binary' };
    try {
      let info = lstatSync(candidate);
      if (info.isSymbolicLink()) {
        const target = realpathSync(candidate);
        if (!isNodeExecutableName(target)) return { reason: 'not-a-node-binary' };
        info = lstatSync(target);
        if (!info.isFile()) return { reason: 'not-a-regular-file' };
        accessSync(target, constants.X_OK);
        return { path: target };
      }
      if (!info.isFile()) return { reason: 'not-a-regular-file' };
    } catch {
      return { reason: 'missing' };
    }
    return { path: candidate };
  };

  const kind = hostRuntimeKind({ versions, resourcesPath });
  if (kind === 'node' && executablePath !== '' && isNodeExecutableName(executablePath)) {
    const direct = inspect(executablePath);
    if ('path' in direct) return direct.path;
  }

  const resourceRoots = [];
  const addRoot = (value) => {
    if (typeof value !== 'string' || value.trim() === '' || !isAbsolute(value)) return;
    const root = resolve(value);
    if (!resourceRoots.includes(root)) resourceRoots.push(root);
  };
  addRoot(resourcesPath);
  if (executablePath !== '') addRoot(join(dirname(executablePath), 'resources'));

  const rejected = [];
  for (const root of resourceRoots) {
    const candidate = packagedNodePath(root);
    const verdict = inspect(candidate);
    if ('path' in verdict) return verdict.path;
    rejected.push({ source: 'packaged-runtime', path: candidate, reason: verdict.reason });
  }

  for (const key of MCP_NODE_ENV_VARS) {
    const candidate = env?.[key];
    const verdict = inspect(candidate);
    if ('path' in verdict) return verdict.path;
    if (verdict.reason === 'unset') continue;
    rejected.push({
      source: key,
      path: typeof candidate === 'string' && isAbsolute(candidate) ? resolve(candidate) : null,
      reason: verdict.reason,
    });
  }

  const tried = rejected.map((entry) => {
    const value = entry.path === null ? '' : ` (${entry.path})`;
    return `${entry.source}${value}: ${entry.reason}`;
  });
  const message = 'no Node.js executable could be proved for the Codex MCP command; the desktop application executable is never used. '
    + `Set ${MCP_NODE_ENV_VARS[0]} to the absolute path of a node executable. `
    + (tried.length === 0 ? 'No candidate was available to check.' : `Rejected: ${tried.join('; ')}.`);
  const details = {
    host: kind,
    execPath: executablePath === '' ? null : executablePath,
    resourceRoots,
    rejected,
    envVars: [...MCP_NODE_ENV_VARS],
  };
  if (typeof createError === 'function') throw createError('MCP_EXECUTABLE_UNRESOLVED', message, details);
  const error = new Error(message);
  error.code = 'MCP_EXECUTABLE_UNRESOLVED';
  error.details = details;
  throw error;
}

export async function resolveMcpScript() {
  const script = resolve(PACKAGE_ROOT, MCP_ENTRY_RELATIVE);
  let exists = false;
  try {
    const info = await stat(script);
    exists = info.isFile();
  } catch {
    exists = false;
  }
  let realPath = script;
  try {
    realPath = await realpath(script);
  } catch {
    realPath = script;
  }
  return { script, exists, fromRealPath: realPath };
}

let platformInference = null;

export function useDirectoryClassifier(classify) {
  const previous = platformInference;
  platformInference = typeof classify === 'function' ? classify : null;
  return () => { platformInference = previous; };
}

const KINDS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'if ($env:DSH_DELEGATE_CODEX_PATHS -eq $null) { throw "no paths" }',
  "$targets = $env:DSH_DELEGATE_CODEX_PATHS -split \"`n\"",
  '$verdicts = foreach ($target in $targets) {',
  '  if ($target -eq "") { "error" }',
  '  elseif (-not (Test-Path -LiteralPath $target)) { "missing" }',
  '  else {',
  '    try {',
  '      $attributes = [System.IO.File]::GetAttributes($target)',
  '      $isDirectory = (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0)',
  '      $isLink = (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)',
  '      if (-not $isDirectory) { "other/" + $isLink.ToString().ToLowerInvariant() } else { "dir/" + $isLink.ToString().ToLowerInvariant() }',
  '    } catch { "error" }',
  '  }',
  '}',
  '$verdicts -join ","',
].join('\n');

async function runPowershell(script, env) {
  return await new Promise((resolveAnswer) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 15000, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 },
        (error, stdout) => { resolveAnswer(error === null ? String(stdout) : null); },
      );
    } catch {
      resolveAnswer(null);
    }
  });
}

async function readLinkTarget(path) {
  try {
    return await readlink(path);
  } catch {
    try {
      return await realpath(path);
    } catch {
      return undefined;
    }
  }
}

export function parseDirectoryVerdict(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (text === 'missing') return 'missing';
  if (text === 'dir/true' || text === 'other/true') return 'link';
  if (text === 'dir/false') return 'directory';
  if (text === 'error' || text === '' || text.startsWith('other/')) return 'other';
  return null;
}

export async function windowsDirectoryKinds(paths) {
  const kinds = new Map();
  for (const path of paths) kinds.set(path, 'directory');
  if (process.platform !== 'win32' || paths.length === 0) return kinds;
  if (platformInference !== null) return await platformInference(paths);
  const answers = await runPowershell(KINDS_SCRIPT, { DSH_DELEGATE_CODEX_PATHS: paths.join('\n') });
  if (answers === null) {
    for (const path of paths) kinds.set(path, 'unknown');
    return kinds;
  }
  const verdicts = answers.trimEnd().split(',');
  paths.forEach((path, index) => {
    const verdict = parseDirectoryVerdict(verdicts[index]);
    kinds.set(path, verdict !== null ? verdict : 'other');
  });
  return kinds;
}

export async function inspectDirectories(paths) {
  const unique = [];
  const seen = new Set();
  for (const path of paths) {
    if (typeof path === 'string' && path !== '' && !seen.has(path)) {
      seen.add(path);
      unique.push(path);
    }
  }
  const results = new Map();
  const toCheck = [];
  for (const path of unique) {
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error?.code === 'ENOENT') { results.set(path, { kind: 'missing' }); continue; }
      if (error?.code === 'ENOTDIR') { results.set(path, { kind: 'other' }); continue; }
      throw error;
    }
    if (info.isSymbolicLink()) {
      results.set(path, { kind: 'link', target: await readLinkTarget(path) });
      continue;
    }
    if (!info.isDirectory()) { results.set(path, { kind: 'other' }); continue; }
    toCheck.push(path);
  }
  if (toCheck.length > 0) {
    const kinds = await windowsDirectoryKinds(toCheck);
    for (const path of toCheck) {
      const kind = kinds.get(path);
      if (kind === 'missing') results.set(path, { kind: 'missing' });
      else if (kind === 'unknown') results.set(path, { kind: 'unknown' });
      else if (kind !== 'directory') results.set(path, { kind: 'link', target: await readLinkTarget(path) });
      else results.set(path, { kind: 'directory' });
    }
  }
  return results;
}

export async function inspectDirectory(path) {
  const results = await inspectDirectories([path]);
  return results.get(path) ?? { kind: 'unknown' };
}

const NATIVE_PATH = Object.freeze({ isAbsolute, basename, dirname, parse });

export function packageEntryRoot(script, pathApi = NATIVE_PATH) {
  if (typeof script !== 'string') return null;
  const value = script.trim();
  if (value === '' || !pathApi.isAbsolute(value)) return null;
  if (pathApi.basename(value) !== 'dsh-delegate-mcp.js') return null;
  const binDir = pathApi.dirname(value);
  if (pathApi.basename(binDir) !== 'bin') return null;
  const root = pathApi.dirname(binDir);
  if (root === binDir || root === '' || root === pathApi.parse(root).root) return null;
  return root;
}

export function samePlatformPath(left, right, platform = process.platform) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const normalize = (value) => {
    const slashed = value.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
    return platform === 'linux' ? slashed : slashed.toLowerCase();
  };
  return normalize(left) === normalize(right);
}

function doesManifestMapEntry(manifest, rootDir) {
  const bin = manifest.bin;
  if (bin === null || typeof bin !== 'object' || Array.isArray(bin)) return false;
  const declared = bin[MCP_BIN_NAME];
  if (typeof declared !== 'string' || declared.trim() === '') return false;
  const slashed = declared.trim().replace(/\\/gu, '/');
  if (slashed.endsWith('/')) return false;
  if (slashed.startsWith('/') || /^[A-Za-z]:/u.test(slashed)) return false;
  const segments = slashed.split('/');
  if (segments.some((segment) => segment === '..')) return false;
  const relative = segments.filter((segment) => segment !== '' && segment !== '.');
  if (relative.length === 0) return false;
  const mapped = resolve(rootDir, ...relative);
  return samePlatformPath(mapped, join(rootDir, MCP_ENTRY_RELATIVE), process.platform);
}

function isOwnPackageManifest(manifest, packageName) {
  if (packageName !== PACKAGE_NAME) return manifest.name === packageName;
  if (!['dsh-taskbridge', 'dsh-taskdispatch', 'dsh-delegate'].includes(manifest.name)) return false;
  const repository = typeof manifest.repository === 'string'
    ? manifest.repository : manifest.repository?.url;
  if (typeof repository !== 'string') return false;
  try {
    const url = new URL(repository.replace(/^git\+/u, ''));
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port
      || url.username || url.password || url.search || url.hash) return false;
    const path = url.pathname.replace(/\/$/u, '').replace(/\.git$/u, '');
    return ['/ranranyya/dsh-delegate', '/ranranyya/dsh-taskdispatch', '/ranranyya/dsh-taskbridge'].includes(path);
  } catch { return false; }
}

async function isOtherInstallationOfThisPackage(script, packageName) {
  if (typeof script !== 'string' || !isAbsolute(script)) return false;
  const normalized = resolve(script);
  const rootDir = packageEntryRoot(normalized);
  if (rootDir === null) return false;
  const binDir = join(rootDir, 'bin');
  const entry = join(binDir, 'dsh-delegate-mcp.js');
  const manifestPath = join(rootDir, 'package.json');
  try {
    const [rootKind, binKind] = await Promise.all([inspectDirectory(rootDir), inspectDirectory(binDir)]);
    if (rootKind.kind !== 'directory' || binKind.kind !== 'directory') return false;
    const [candidateInfo, entryInfo, manifestInfo] = await Promise.all([
      lstat(normalized), lstat(entry), lstat(manifestPath),
    ]);
    if (!candidateInfo.isFile() || candidateInfo.isSymbolicLink()) return false;
    if (!entryInfo.isFile() || entryInfo.isSymbolicLink()) return false;
    if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) return false;
    if (manifestInfo.size > MAX_MANIFEST_BYTES) return false;
    const [realCandidate, realEntry] = await Promise.all([realpath(normalized), realpath(entry)]);
    if (!samePlatformPath(realCandidate, realEntry, process.platform)) return false;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
    if (!isOwnPackageManifest(manifest, packageName)) return false;
    return doesManifestMapEntry(manifest, rootDir);
  } catch {
    return false;
  }
}

export async function isOwnedEntryScript(candidate, installed, options = {}) {
  if (typeof candidate !== 'string' || typeof installed !== 'string') return false;
  const recorded = candidate.trim();
  if (recorded === '' || installed.trim() === '') return false;
  if (!isAbsolute(recorded)) return false;
  if (samePlatformPath(recorded, installed, process.platform)) return true;
  return await isOtherInstallationOfThisPackage(recorded, options.rootPackageName ?? PACKAGE_NAME);
}
