// Silent Windows workspace root WRITE_OWNER `(WO)` self-heal for DSH's
// `workspace-write` sandbox.
//
// Why this exists
// ---------------
// On Windows non-system drives (e.g. `D:\`, `E:\`), default inherited ACLs grant
// `Authenticated Users:(M)` (Modify) without `WRITE_OWNER` (`WO`). Even when the
// current login user owns the repository directory, Windows does not implicitly
// grant `WRITE_OWNER` to the owner. DSH's local sandbox (`workspace-write`)
// requires `WRITE_OWNER` on the workspace root to set the directory's integrity
// label (`SetNamedSecurityInfoW` / `LABEL_SECURITY_INFORMATION`), failing with
// `Win32 5 (Access Denied)` before `pwsh` can even launch.
//
// The repair adds a non-inheritable WRITE_OWNER ACE on the authorized repository
// root only, after confirming that the current Windows user owns that directory.

import { execFile as execFileCallback } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';

import { diagnostic } from '../config/redact.js';

const execFileAsync = promisify(execFileCallback);

const DEFAULT_TIMEOUT_MS = 5_000;
let cachedCurrentUser = null;

/**
 * Parse the single CSV line emitted by `whoami.exe /user /fo csv /nh`.
 * Example: `"ran\24615","S-1-5-21-1161946936-2776880189-1865766176-1001"`.
 * @param {string} stdout - raw stdout text.
 * @returns {{ account: string, sid: string } | null} parsed identity, or null.
 */
export function parseWhoamiUserCsv(stdout) {
  if (typeof stdout !== 'string') return null;
  const line = stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return null;
  const match = line.match(/^"([^"]+)","(S-1-[0-9-]+)"$/u);
  if (!match) return null;
  const account = match[1].trim();
  const sid = match[2].trim();
  if (!account || !sid) return null;
  return { account, sid };
}

/**
 * Check whether `icacls.exe <dir>` output already shows a non-deny, non-inherit-only
 * ACE for `account` (or `sid`) that includes `F` (Full Control) or `WO` (Write Owner).
 * @param {string} stdout - raw `icacls` stdout.
 * @param {{ account: string, sid: string }} user - current Windows user identity.
 * @returns {boolean} true when the directory itself already grants `WO` or `F`.
 */
export function icaclsOutputGrantsWriteOwner(stdout, user) {
  if (typeof stdout !== 'string' || !user?.account) return false;
  const targets = new Set(
    [user.account, user.sid, `*${user.sid}`]
      .filter((value) => typeof value === 'string' && value.trim() !== '')
      .map((value) => value.trim().toLowerCase()),
  );
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '') continue;
    // Each ACE entry ends with `<Principal>:(flag)(perm)` after the directory path on line 1
    // or leading whitespace on continuation lines.
    const aceMatch = line.match(/([^\s:][^:]*):((?:\([^)]+\))+)\s*$/u);
    if (!aceMatch) continue;
    const rawPrincipal = aceMatch[1].trim();
    const tokens = [...aceMatch[2].matchAll(/\(([^)]+)\)/gu)].map((m) => m[1].trim().toUpperCase());
    if (tokens.length === 0) continue;
    // Strip the leading path on line 1 (`E:\foo\bar ran\24615:(WO)` -> `ran\24615`).
    const candidates = [rawPrincipal.toLowerCase()];
    const lastSpace = rawPrincipal.lastIndexOf(' ');
    if (lastSpace !== -1) candidates.push(rawPrincipal.slice(lastSpace + 1).trim().toLowerCase());
    const matched = candidates.some((candidate) => targets.has(candidate))
      || [...targets].some((target) => rawPrincipal.toLowerCase().endsWith(` ${target}`));
    if (!matched) continue;
    // Ignore deny ACEs and inherit-only ACEs (which do not apply to the directory itself).
    if (tokens.includes('DENY') || tokens.includes('N') || tokens.includes('IO')) continue;
    const grants = tokens.some((token) => {
      if (token === 'F' || token === 'WO') return true;
      return token.split(',').some((part) => {
        const clean = part.trim();
        return clean === 'F' || clean === 'WO';
      });
    });
    if (grants) return true;
  }
  return false;
}

/**
 * Guard against ever touching a drive root or Windows system directory.
 * @param {string} resolvedPath - resolved absolute Windows path.
 * @param {NodeJS.ProcessEnv} [env] - environment variables for system root checks.
 * @returns {boolean} true when the directory is refused as unsafe for ACL modification.
 */
export function isProtectedWindowsRoot(resolvedPath, env = process.env) {
  if (typeof resolvedPath !== 'string' || resolvedPath.trim() === '') return true;
  const trimmed = resolvedPath.replace(/[\\/]+$/u, '');
  const root = win32Path.parse(resolvedPath).root.replace(/[\\/]+$/u, '');
  if (trimmed === '' || trimmed.toLowerCase() === root.toLowerCase()) return true;
  const systemRoot = windowsSystemRoot(env).replace(/[\\/]+$/u, '').toLowerCase();
  const lower = trimmed.toLowerCase();
  if (lower === systemRoot || lower.startsWith(`${systemRoot}\\`)) return true;
  return false;
}

function windowsSystemRoot(env) {
  const systemRoot = typeof env?.SystemRoot === 'string' ? env.SystemRoot.trim() : '';
  return win32Path.resolve(systemRoot || 'C:\\Windows');
}

async function resolveCurrentWindowsUser(execFile, systemDir, execOptions) {
  if (cachedCurrentUser !== null) return cachedCurrentUser;
  const { stdout } = await execFile(win32Path.join(systemDir, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], execOptions);
  const parsed = parseWhoamiUserCsv(stdout);
  if (parsed !== null) cachedCurrentUser = parsed;
  return parsed;
}

/**
 * Reset module-level caches (intended for tests).
 * @returns {void}
 */
export function resetWindowsAclCache() {
  cachedCurrentUser = null;
}

/**
 * Ensure the authorized Windows workspace root grants `WRITE_OWNER` (`(WO)`) to
 * the current user so DSH's `workspace-write` sandbox can initialize without
 * hitting `SetNamedSecurityInfoW failed (Win32 5)`.
 *
 * Fail-open by design: never throws and never blocks task execution if the
 * directory is owned by another principal (e.g. Administrators) or ACL tooling
 * is unavailable.
 *
 * @param {string} workspacePath - authorized Git repository root path.
 * @param {object} [options] - optional overrides for platform, DI and logging.
 * @returns {Promise<object>} bounded diagnostic outcome.
 */
export async function ensureWindowsWorkspaceWriteOwner(workspacePath, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { status: 'skipped', reason: 'not-windows' };
  }
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') {
    return { status: 'skipped', reason: 'empty-path' };
  }
  const resolved = win32Path.resolve(workspacePath.trim());
  if (isProtectedWindowsRoot(resolved, options.env)) {
    return { status: 'skipped', reason: 'protected-root', path: resolved };
  }
  const checkExists = options.isDirectory ?? ((target) => {
    try {
      return lstatSync(target).isDirectory();
    } catch {
      return false;
    }
  });
  if (!checkExists(resolved)) {
    return { status: 'skipped', reason: 'not-directory', path: resolved };
  }

  const execFile = options.execFile ?? execFileAsync;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const signal = options.signal ?? null;
  const logger = options.logger ?? null;
  const systemDir = win32Path.join(windowsSystemRoot(options.env ?? process.env), 'System32');
  const icacls = win32Path.join(systemDir, 'icacls.exe');
  const execOptions = { windowsHide: true, timeout: timeoutMs, ...(signal ? { signal } : {}) };
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }

  try {
    const user = options.currentUser ?? await resolveCurrentWindowsUser(execFile, systemDir, execOptions);
    if (!user) {
      return { status: 'skipped', reason: 'user-unknown', path: resolved };
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const inspect = await execFile(icacls, [resolved], execOptions);
    if (icaclsOutputGrantsWriteOwner(inspect?.stdout ?? '', user)) {
      return { status: 'already-granted', path: resolved, account: user.account, sid: user.sid };
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const powershell = win32Path.join(systemDir, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const readOwner = "$ErrorActionPreference = 'Stop'; "
      + '([System.IO.Directory]::GetAccessControl($env:TASKBRIDGE_WORKSPACE_ACL_PATH, '
      + '[System.Security.AccessControl.AccessControlSections]::Owner))'
      + '.GetOwner([System.Security.Principal.SecurityIdentifier]).Value';
    const owner = await execFile(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', readOwner,
    ], { ...execOptions, env: { ...process.env, TASKBRIDGE_WORKSPACE_ACL_PATH: resolved } });
    const ownerSid = owner.stdout.trim();
    if (!/^S-1-[\d-]+$/u.test(ownerSid)) throw new Error('the workspace owner SID could not be read');
    if (ownerSid !== user.sid) {
      logger?.warn?.(`dsh-delegate: skipped Windows (WO) on ${resolved} because the workspace belongs to another Windows principal`);
      return { status: 'skipped', reason: 'owner-mismatch', path: resolved };
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    await execFile(icacls, [resolved, '/grant', `*${user.sid}:(WO)`], execOptions);
    logger?.info?.(`dsh-delegate: granted Windows (WO) sandbox permission on workspace root ${resolved}`);
    return { status: 'granted', path: resolved, account: user.account, sid: user.sid };
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      throw error;
    }
    const message = diagnostic(error?.stderr || error?.message || error, 200);
    logger?.warn?.(`dsh-delegate: could not auto-grant Windows (WO) on ${resolved} (${message})`);
    return { status: 'failed', path: resolved, error: message };
  }
}
