// Only forward a narrow, verifiable native file read to the next DSH
// answerer. This code grants nothing. Shell requests and full-access
// escalations always stay on the normal TaskBridge permission path.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { isSensitivePath } from '../config/redact.js';

export function nativeReadTarget(root, pending) {
  if (!root || !isAbsolute(root) || pending.requestedAccess?.mode !== null
    || pending.requestSource !== 'unknown' || pending.argumentsComplete !== true
    || pending.allowBlocked !== null) return null;
  const args = pending.parsedArguments;
  if (!args || typeof args !== 'object') return null;
  const tool = pending.toolName;
  if (tool !== 'read' && tool !== 'grep') return null;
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
