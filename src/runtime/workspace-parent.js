// Deliberately separate from the task/slot credentials used for session cleanup.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function receiptFile(dir, id) {
  return join(dir, 'workspace-parents', createHash('sha256').update(id).digest('hex') + '.json');
}

export async function parentReceipt(dir, id) {
  if (!dir) return null;
  try {
    const receipt = JSON.parse(await readFile(receiptFile(dir, id), 'utf8'));
    if (receipt.version === 1 && receipt.workspaceId === id && receipt.path && receipt.title) return receipt;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
  }
  throw new Error('Cannot verify native parent workspace receipt');
}
