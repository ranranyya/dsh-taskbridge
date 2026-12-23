import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { taskTitle } from '../src/jobs/title.js';
import { placeSession } from '../src/runtime/session-placement.js';
import * as codexInstaller from '../src/codex/installer.js';
import { isOwnedEntryScript } from '../src/config/host-paths.js';
import { fakeWorkspaceController, fakeSessionController } from './helpers/fakes.js';

test('titles use the task goal rather than an executor role and preserve Chinese content', () => {
  assert.equal(taskTitle(null, 'You are a delegated implementer.\n目标：制作潘德 G 版装备表\n范围：兵种与装备'), '制作潘德 G 版装备表');
  assert.equal(taskTitle('修复登录错误', 'other instructions'), '修复登录错误');
  assert.equal(taskTitle('', 'You are an executor.\nFix the login error'), 'Fix the login error');
  assert.equal(taskTitle('', 'You are an executor.\n## Goal\n修复授权界面'), '修复授权界面');
  assert.equal(Array.from(taskTitle('中'.repeat(70))).length, 48);
});

test('task titles leave the workspace named for its repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'taskbridge-placement-'));
  const workspaces = fakeWorkspaceController();
  const sessionController = fakeSessionController({ workspaces });
  try {
    const placement = await placeSession(
      { workspaces, sessionController },
      { path: join(root, 'project'), title: '单次共享任务标题', taskId: 'task-789012' },
    );
    assert.equal(placement.workspaceTitle, 'project');
    const next = await placeSession(
      { workspaces, sessionController },
      { path: join(root, 'project'), title: '另一个任务标题', taskId: 'task-789013' },
    );
    assert.equal(next.workspaceId, placement.workspaceId);
    assert.deepEqual(workspaces.renames, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('S2: heuristic uninstalled-sibling migration is retired; ownership stays strictly scoped to installed package entry', async () => {
  assert.equal(typeof codexInstaller.isExplicitlyMigratableScript, 'undefined');
  const root = await mkdtemp(join(tmpdir(), 'taskbridge-removed-'));
  const modules = join(root, 'node_modules');
  const installed = join(modules, 'dsh-taskbridge', 'bin', 'dsh-delegate-mcp.js');
  try {
    await mkdir(join(modules, 'dsh-taskbridge', 'bin'), { recursive: true });
    assert.equal(await isOwnedEntryScript(installed, installed), true);
    assert.equal(await isOwnedEntryScript(join(modules, 'dsh-delegate', 'bin', 'dsh-delegate-mcp.js'), installed), false);
    assert.equal(await isOwnedEntryScript(join(root, 'elsewhere', 'dsh-delegate', 'bin', 'dsh-delegate-mcp.js'), installed), false);
    assert.equal(await isOwnedEntryScript(join(modules, 'custom-wrapper', 'bin', 'dsh-delegate-mcp.js'), installed), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
