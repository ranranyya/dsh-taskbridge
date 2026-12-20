// Operator-only registration of a real DSH ancestor. Never create a session here.
import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from '../config/store.js';
import { HttpError } from '../http/respond.js';
import { parentReceipt, receiptFile } from '../runtime/workspace-parent.js';
import { readHostWorkspaceSnapshot, resolveWorkspaceController } from '../runtime/workspace-snapshot.js';
import { managedStoreMetadata } from '../workspace/placement/carry-and-env.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const inside = (root, p) => {
  const rel = relative(root, p);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};

async function inspect(root, deps, snapshot, rows, owned) {
  const items = snapshot.items.filter(w => w.path && inside(root, w.path));
  const parents = items.filter(w => !relative(root, w.path));
  const parent = parents[0];
  const children = items.filter(w => relative(root, w.path));
  const entry = {
    path: root, title: parent?.title || 'TaskBridge · 派工', registered: !!parent,
    children: children.map(w => ({ title: w.title, path: w.path, sessions: w.sessionIds?.length ?? null })),
    action: null,
  };
  const blocked = reason => ({ ...entry, reason });
  if (parents.length > 1 || items.some(w => w.path !== resolve(w.path)
    || (w.path !== root && !w.path.startsWith(root + sep))
    || snapshot.items.filter(other => other.workspaceId === w.workspaceId).length !== 1)) {
    return blocked('工作区路径拼写或身份不唯一，请在 DSH 核对。');
  }
  if (parent) {
    const receipt = await parentReceipt(deps.dataDir, parent.workspaceId);
    if (receipt?.path !== root || receipt.title !== parent.title || owned.has(parent.workspaceId)) {
      return blocked('已有父工作区，沿用现状。手动创建或改名的登记请在 DSH 管理。');
    }
    if (parent.sessionIds?.length !== 0 || rows.some(r => r.workspaceId === parent.workspaceId)) {
      return blocked('父工作区关联了会话或任务，不能自动撤销。');
    }
  }
  if (!isAbsolute(root) || parse(root).root === root || inside(root, homedir())
    || inside(root, deps.dataDir) || (await realpath(root)) !== root || !(await lstat(root)).isDirectory()) {
    return blocked('目录范围过大或路径发生重定向。');
  }
  const stores = [];
  const slots = new Map();
  for (const item of await readdir(root, { withFileTypes: true })) {
    const meta = item.isDirectory() && await managedStoreMetadata(join(root, item.name));
    if (!meta || inside(root, meta.sourcePath) || inside(meta.sourcePath, root)) {
      return blocked('含非托管目录或与源仓库重叠，无法核实槽位归属。');
    }
    stores.push(meta.sourcePathDigest);
    for (const slot of Object.values(meta.slots)) slots.set(slot.slotPath, meta.sourcePath);
  }
  if (!stores.length && !parent) return blocked('暂无可核验的隔离存储。');
  for (const w of children) {
    const source = slots.get(w.path);
    if (!source || !w.sessionIds || (!w.sessionIds.length && !owned.has(w.workspaceId))
      || !w.sessionIds.every(id => rows.some(r => r.sessionId === id && r.workspaceId === w.workspaceId
        && r.isolation === 'isolated' && r.executionPath === w.path && r.sourcePath === source))
      || !(await lstat(w.path)).isDirectory() || await realpath(w.path) !== w.path) {
      return blocked('子工作区或会话归属不完整，可能混有普通会话。');
    }
  }
  entry.stores = stores.length;
  if (parent) entry.identity = digest([parent.workspaceId]);
  entry.action = parent ? 'remove' : 'register';
  const membership = items.map(w => [w.workspaceId, w.path, w.title, [...(w.sessionIds ?? [])].sort()])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  entry.key = digest([root, entry.action, stores.sort(), membership]);
  return entry;
}

export async function previewWorkspaceRoots(deps, discover) {
  const snapshot = await readHostWorkspaceSnapshot(deps);
  if (!snapshot || !deps.dataDir || !deps.sessionStore || snapshot.items.some(w => !w.path || !isAbsolute(w.path))) {
    throw new HttpError(503, 'WORKSPACE_ROOTS_UNAVAILABLE', 'DSH 工作区快照不完整，请稍后重试。');
  }
  const rows = await deps.sessionStore.list();
  const owned = new Set(await deps.sessionStore.listOwnedWorkspaceIds());
  const roots = [];
  for (const root of new Set(await discover())) {
    try {
      roots.push(await inspect(root, deps, snapshot, rows, owned));
    } catch (error) {
      if (error.code !== 'ENOENT' || snapshot.items.some(w => inside(root, w.path))) {
        roots.push({ path: root, children: [], reason: '无法核实目录或登记凭据，请在 DSH 检查。' });
      }
    }
  }
  return { roots };
}

// One queue for all operator windows. A replay must match the fresh snapshot.
let pending = Promise.resolve();
export function changeWorkspaceRoot(deps, discover, body) {
  const work = pending.then(async () => {
    if (body?.confirm !== true || !['register', 'remove'].includes(body.action) || typeof body.key !== 'string'
      || Object.keys(body).some(k => !['action', 'key', 'confirm'].includes(k))) {
      throw new HttpError(400, 'WORKSPACE_ROOT_INVALID', '请先预览，再确认操作。');
    }
    const ws = resolveWorkspaceController(deps.workspaces);
    if (!ws || (body.action === 'remove' ? typeof ws.delete !== 'function'
      : typeof ws.create !== 'function' || typeof ws.rename !== 'function')) {
      throw new HttpError(503, 'WORKSPACE_ROOTS_UNAVAILABLE', 'DSH 工作区管理不可用。');
    }
    const { roots } = await previewWorkspaceRoots({ ...deps, workspaces: ws }, discover);
    const root = roots.find(r => r.key === body.key && r.action === body.action);
    if (!root) throw new HttpError(409, 'WORKSPACE_ROOT_CHANGED', '工作区已变化，请重新预览。');
    if (body.action === 'remove') {
      const fresh = await readHostWorkspaceSnapshot({ workspaces: ws });
      const parent = fresh?.items.find(w => w.path === root.path);
      if (!parent || parent.sessionIds?.length !== 0 || parent.title !== root.title
        || digest([parent.workspaceId]) !== root.identity) {
        throw new HttpError(409, 'WORKSPACE_ROOT_CHANGED', '父工作区已变化，请重新预览。');
      }
      await ws.delete({ workspaceId: parent.workspaceId });
      const current = await readHostWorkspaceSnapshot({ workspaces: ws });
      if (!current || current.items.some(w => w.workspaceId === parent.workspaceId)) {
        throw new HttpError(409, 'WORKSPACE_ROOT_CHANGED', '暂时无法确认已撤销，请重新预览。');
      }
      await unlink(receiptFile(deps.dataDir, parent.workspaceId));
      return { message: '已撤销父登记，子工作区、会话和磁盘文件均保留。' };
    }
    const { created, workspace } = await ws.create({ path: root.path });
    if (created === false) return { message: 'DSH 已有此工作区，沿用原登记。' };
    if (created !== true || !workspace?.workspaceId || workspace.path !== root.path) {
      throw new HttpError(409, 'WORKSPACE_ROOT_CHANGED', 'DSH 返回了其他工作区，请在原生列表核对。');
    }
    const { workspaceId } = workspace;
    const save = title => writeFileAtomic(receiptFile(deps.dataDir, workspaceId),
      JSON.stringify({ version: 1, workspaceId, path: root.path, title }));
    await save(workspace.title);
    for (const title of [root.title, root.title + ' · ' + (parse(root.path).root.match(/^[A-Za-z]/)?.[0] || root.key.slice(0, 6)), root.title + ' · ' + root.key.slice(0, 8)]) {
      try {
        const result = await ws.rename({ workspaceId, title });
        await save(result?.workspace?.title ?? title);
        return { message: '已登记。请在 DSH 侧栏的「视图选项」选择「按工作区树」。' };
      } catch (error) {
        if (error.code !== 'workspace/name-conflict') break;
      }
    }
    return { message: '已登记，未能确认显示名称，请在 DSH 核对。' };
  });
  pending = work.catch(() => {});
  return work;
}
