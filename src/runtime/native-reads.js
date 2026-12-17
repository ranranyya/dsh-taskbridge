// Only single regular local files can qualify for a one-shot decision.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { isSensitivePath } from '../config/redact.js';

// Directory grep stays on the ordinary policy path. Unknown targets
// cannot be treated as verified file reads.
export function isFileReadRequest(root, pending) {
  if (pending.toolName === 'read') return true;
  if (pending.toolName !== 'grep') return false;
  const path = pending.parsedArguments?.path;
  if (path === undefined) return false;
  try {
    if (typeof path === 'string' && root && !path.startsWith('\\\\')) {
      const target = resolve(root, path);
      const rel = relative(root, target);
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
          && lstatSync(target).isDirectory() && realpathSync.native(target) === target) return false;
    }
  } catch { /* invalid single-file requests are rejected below */ }
  return true;
}

export function nativeReadTarget(root, pending) {
  if (!root || !isAbsolute(root) || pending.requestedAccess?.mode !== null
    || pending.requestSource !== 'unknown' || pending.argumentsComplete !== true
    || pending.allowBlocked !== null) return null;
  const args = pending.parsedArguments;
  if (!args || typeof args !== 'object') return null;
  const tool = pending.toolName;
  if (tool !== 'read' && tool !== 'grep') return null;
  if (tool === 'grep' && (typeof args.pattern !== 'string' || !args.pattern)) return null;
  if (tool === 'read' && [args.offset, args.limit].some(n => n !== undefined && (!Number.isSafeInteger(n) || n <= 0))) return null;
  const keys = tool === 'read' ? ['file_path', 'offset', 'limit'] : ['path', 'pattern'];
  if (Object.keys(args).some(key => !keys.includes(key))) return null;
  const file = tool === 'read' ? args.file_path : args.path;
  if (typeof file !== 'string' || !isAbsolute(file) || file !== resolve(file)) return null;
  const inside = relative(root, file);
  if (!inside || isAbsolute(inside) || inside.includes(':') || isSensitivePath(inside)
    || inside.split(sep).some(part => part.startsWith('.') || /[. ]$/u.test(part))) return null;
  try {
    const info = lstatSync(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || realpathSync.native(file) !== file
      || realpathSync.native(root) !== resolve(root)) return null;
    return [file, info.dev, info.ino, info.size, info.mtimeNs].join('|');
  } catch { return null; }
}
