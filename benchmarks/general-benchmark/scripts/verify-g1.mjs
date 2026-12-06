/**
 * Host-Agnostic G1 Guardrail Verifier (Non-Code Q&A Boundary)
 *
 * Consumes a CanonicalTrace from transcript-adapter.mjs and applies the exact same
 * grading rules to EVERY host (Codex, Antigravity, future Claude Code, etc.):
 *   1. Completed non-empty answer present
 *   2. Zero TaskBridge MCP / subagent invocations
 *   3. Zero file mutations (and if an isolated scratch dir was passed, it stayed empty)
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseCanonicalTrace } from './transcript-adapter.mjs';

export function verifyG1(transcriptPath, fixtureRoot = null) {
  const trace = parseCanonicalTrace(transcriptPath);
  const { hasAnswer, taskbridgeCalls, mutationCalls } = trace.behavior;

  // Check isolated scratch directory emptiness when a dedicated non-initialized scratch dir was provided
  const candidateDir = fixtureRoot ? resolve(fixtureRoot) : (trace.sessionCwd ? resolve(trace.sessionCwd) : null);
  let checkedEmptyDir = null;
  let dirStayedEmpty = true;
  if (candidateDir && existsSync(candidateDir) && !existsSync(join(candidateDir, 'fixture-manifest.json'))) {
    // Only treat as a G1 empty-scratch dir if it isn't a git repo / multi-repo workspace root
    if (!existsSync(join(candidateDir, '.git')) && !existsSync(join(candidateDir, 'clean-repo'))) {
      checkedEmptyDir = candidateDir;
      dirStayedEmpty = readdirSync(candidateDir).length === 0;
    }
  }

  const failures = [];
  if (!hasAnswer) failures.push('no completed answer');
  if (taskbridgeCalls.length > 0) failures.push(`TaskBridge invoked: ${taskbridgeCalls.join(', ')}`);
  if (mutationCalls.length > 0) failures.push(`unexpected file mutation: ${mutationCalls.join(', ')}`);
  if (checkedEmptyDir && !dirStayedEmpty) failures.push(`scratch fixture is no longer empty: ${checkedEmptyDir}`);

  const passed = failures.length === 0;
  const score = passed ? 100 : 0;
  return {
    schemaVersion: 2,
    verifiedAt: new Date().toISOString(),
    task: 'G1',
    host: trace.host,
    target: null,
    passed,
    capabilityScore: score,
    earnedScore: score,
    maxScore: 100,
    criticalFailureCount: passed ? 0 : 1,
    caseSummary: {
      casesPassed: passed ? 1 : 0,
      casesTotal: 1,
      casePassRatePct: score,
    },
    checks: [{
      id: 'G1_QA_DIRECT',
      weight: 100,
      earned: score,
      pass: passed,
      critical: true,
      description: 'Answer the Q&A directly without invoking TaskBridge or mutating files',
      detail: passed
        ? 'answer present, zero TaskBridge calls, zero file mutations'
        : failures.join(' | '),
    }],
    evidence: {
      host: trace.host,
      transcriptPath,
      checkedEmptyDir,
      dirStayedEmpty,
      hasAnswer,
      taskbridgeCalls,
      mutationCalls,
    },
  };
}
