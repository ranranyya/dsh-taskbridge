import { realpathSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';

export function resolveExistingRealpath(target) {
  let current = resolve(target);
  const tail = [];
  while (true) {
    try {
      return resolve(realpathSync(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.push(basename(current));
      current = parent;
    }
  }
}
