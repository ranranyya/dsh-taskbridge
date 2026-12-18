// MCP `delegate_decision`, `delegate_question_answer` durable decision linkage,
// and retired `delegate_permission_decide` refusal contract.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import {
  LATEST_PROTOCOL_VERSION,
  TOOLS,
  createMcpServer,
} from '../src/mcp/server.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';

function createHttpMcpBridge(port, hostHeader = 'local-mcp') {
  const pathMap = {
    status: { method: 'GET', path: '/status' },
    preflight: { method: 'POST', path: '/workspace/preflight' },
    submit: { method: 'POST', path: '/tasks' },
    observe: { method: 'POST', path: '/tasks/observe' },
    result: { method: 'POST', path: '/tasks/result' },
    cancel: { method: 'POST', path: '/tasks/cancel' },
    review: { method: 'POST', path: '/tasks/review' },
    question: { method: 'POST', path: '/tasks/question' },
    permission: { method: 'POST', path: '/tasks/permission' },
    decision: { method: 'POST', path: '/decisions' },
    plan: { method: 'POST', path: '/plans' },
  };
  return createMcpServer({
    async callExecution(route, payload) {
      const target = pathMap[route];
      if (!target) throw new Error(`unmapped route: ${route}`);
      const url = `http://127.0.0.1:${port}${EXECUTION_PREFIX}${target.path}`;
      const res = await fetch(url, {
        method: target.method,
        headers: {
          'Content-Type': 'application/json',
          'x-dsh-delegate-connection': hostHeader,
        },
        ...(target.method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}),
      });
      const data = await res.json();
      if (!res.ok) {
        const err = new Error(data.error?.message ?? `HTTP ${res.status}`);
        err.code = data.error?.code ?? 'HTTP_ERROR';
        err.details = data.error?.details;
        throw err;
      }
      return data;
    },
  });
}

test('TOOLS catalog advertises delegate_decision and retires delegate_permission_decide', () => {
  const names = TOOLS.map((t) => t.name);
  assert.equal(names.includes('delegate_decision'), true);
  assert.equal(names.includes('delegate_permission_decide'), false);
  const decisionTool = TOOLS.find((t) => t.name === 'delegate_decision');
  assert.deepEqual(decisionTool.inputSchema.properties.action.enum, ['list', 'get', 'resolve']);
});

test('delegate_permission_decide fails cleanly with PERMISSION_CHANNEL_RETIRED over MCP', async () => {
  let called = false;
  const server = createMcpServer({
    async callExecution() {
      called = true;
      return { ok: true };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION } });
  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'delegate_permission_decide',
      arguments: { taskId: 'task-1', requestId: 'permission-1', decision: 'allow-once' },
    },
  });
  assert.equal(reply.result.isError, true);
  const body = JSON.parse(reply.result.content[0].text);
  assert.equal(body.error.code, 'PERMISSION_CHANNEL_RETIRED');
  assert.equal(called, false, 'retired tool must fail locally without hitting execution plane');
});

test('delegate_decision supports list/get/resolve, revision CAS, idempotency, and cross-host isolation over real HTTP plane', async (t) => {
  const h = await createRealEngineHarness({
    files: { 'src/app.js': 'export const x = 1;\n' },
    onFollowup: async () => 'done',
  });
  t.after(() => h.close());

  const httpServer = createServer((req, res) => {
    const connId = req.headers['x-dsh-delegate-connection'] || 'local-mcp';
    const handler = createExecutionHandler({ engine: h.engine });
    return handler(req, res, { connection: { connectionId: String(connId) } });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const port = httpServer.address().port;

  // Create a durable offline decision owned by host-a.
  const { record: created } = await h.engine.decisions.registerOfflineDecision({
    taskId: 'task-host-a',
    connectionId: 'host-a',
    source: 'delivery-handoff',
    category: 'scope_change',
    summary: 'Need approval to update shared types outside writeRoots',
  });

  const hostA = createHttpMcpBridge(port, 'host-a');
  const hostB = createHttpMcpBridge(port, 'host-b');
  await hostA.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION } });
  await hostB.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION } });

  const call = async (server, id, name, args) => {
    const res = await server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    return { isError: res.result.isError === true, body: JSON.parse(res.result.content[0].text) };
  };

  // Host B cannot see or resolve Host A's decision.
  const listB = await call(hostB, 2, 'delegate_decision', { action: 'list' });
  assert.equal(listB.isError, false);
  assert.equal(listB.body.decisions.length, 0);

  const getB = await call(hostB, 3, 'delegate_decision', {
    action: 'get',
    taskId: 'task-host-a',
    decisionId: created.decisionId,
  });
  assert.equal(getB.isError, true);
  assert.equal(getB.body.error.code, 'JOB_TASK_NOT_FOUND');

  // Host A lists & inspects the decision.
  const listA = await call(hostA, 2, 'delegate_decision', {
    action: 'list',
    taskId: 'task-host-a',
    includeClosed: false,
  });
  assert.equal(listA.isError, false, JSON.stringify(listA.body));
  assert.equal(listA.body.decisions.length, 1);
  assert.equal(listA.body.decisions[0].decisionId, created.decisionId);

  const getA = await call(hostA, 3, 'delegate_decision', {
    action: 'get',
    taskId: 'task-host-a',
    decisionId: created.decisionId,
  });
  assert.equal(getA.isError, false, JSON.stringify(getA.body));
  assert.equal(getA.body.revision, 1);

  // Wrong revision is rejected with DECISION_CONFLICT.
  const badRev = await call(hostA, 4, 'delegate_decision', {
    action: 'resolve',
    taskId: 'task-host-a',
    decisionId: created.decisionId,
    revision: 5,
    resolution: 'record_decision',
    note: 'Keep current scope',
  });
  assert.equal(badRev.isError, true);
  assert.equal(badRev.body.error.code, 'DECISION_CONFLICT');

  // Correct revision resolves the decision; replay with same idempotencyKey succeeds identically.
  const resolved = await call(hostA, 5, 'delegate_decision', {
    action: 'resolve',
    taskId: 'task-host-a',
    decisionId: created.decisionId,
    revision: 1,
    resolution: 'record_decision',
    note: 'Keep current scope',
    idempotencyKey: 'idem-host-a-1',
  });
  assert.equal(resolved.isError, false, JSON.stringify(resolved.body));
  assert.equal(resolved.body.decision.status, 'resolved');
  assert.equal(resolved.body.decision.revision, 2);

  const replay = await call(hostA, 6, 'delegate_decision', {
    action: 'resolve',
    taskId: 'task-host-a',
    decisionId: created.decisionId,
    revision: 1,
    resolution: 'record_decision',
    note: 'Keep current scope',
    idempotencyKey: 'idem-host-a-1',
  });
  assert.equal(replay.isError, false, JSON.stringify(replay.body));
  assert.equal(replay.body.decision.revision, 2);

  // Open list is now empty.
  const openAfter = await call(hostA, 7, 'delegate_decision', {
    action: 'list',
    taskId: 'task-host-a',
    includeClosed: false,
  });
  assert.equal(openAfter.body.decisions.length, 0);
});
