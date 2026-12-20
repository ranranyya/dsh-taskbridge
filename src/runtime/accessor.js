export function resolveAccessor(source) {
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
