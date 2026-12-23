import { FULL_WORKER_SANDBOX_MODE, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';
import { effectiveReviewPolicyOf } from './sandbox.js';

/**
 * Build the delegation prompt for one task.
 * @param {object} input - `taskId`, `prompt`, `workspacePath`, `isolation`, `diff`, `baseline`,
 *   `sandboxMode`,
 *   optional `continuation` (true ONLY when continuing an existing DSH session via `continueFromTaskId`)
 *   and `continueFromTaskId`.
 * @returns {string} assembled prompt.
 */
export function buildWorkerPrompt(input) {
  const isContinuation = input.continuation === true;
  const sandboxMode = input.sandboxMode ?? WORKSPACE_WRITE_SANDBOX_MODE;
  const reviewPolicy = effectiveReviewPolicyOf({ reviewPolicy: input.reviewPolicy, sandboxMode });
  const continueFromTaskId = typeof input.continueFromTaskId === 'string' && input.continueFromTaskId.trim() !== ''
    ? input.continueFromTaskId.trim()
    : null;
  const title = typeof input.title === 'string'
    ? input.title.replace(/[\r\n]+/gu, ' ').trim()
    : '';
  const lines = [];
  if (isContinuation) {
    lines.push('Continue as the delegated worker in this session.');
  } else {
    if (title !== '') {
      const cleanTitle = title.replace(/^(?:\[(?:tb|taskbridge)\]\s*)+/iu, '').trim() || title;
      lines.push(`[TB] ${cleanTitle}`);
    }
    lines.push('You are a delegated worker.');
  }
  lines.push('');
  lines.push(`Task id: ${input.taskId}`);
  if (isContinuation && title !== '') {
    lines.push(`Task: ${title}`);
  }
  if (isContinuation && continueFromTaskId !== null) {
    lines.push(`Continuing from: ${continueFromTaskId}`);
  }
  if (typeof input.workspacePath === 'string' && input.workspacePath !== '') {
    lines.push(`Workspace: ${input.workspacePath}`);
  }
  lines.push(`Isolation: ${input.isolation ?? 'shared'}`);
  lines.push('');
  lines.push(isContinuation ? '## Follow-up task' : '## Task');
  lines.push(String(input.prompt ?? '').trim());
  lines.push('');
  if (input.taskScope && typeof input.taskScope === 'object') {
    lines.push(`## Machine-checked task scope (revision ${input.taskScope.revision})`);
    if (Array.isArray(input.taskScope.writeRoots) && input.taskScope.writeRoots.length > 0) {
      lines.push(`- Allowed writeRoots: ${input.taskScope.writeRoots.join(', ')}`);
    }
    if (Array.isArray(input.taskScope.protectedPaths) && input.taskScope.protectedPaths.length > 0) {
      lines.push(`- Protected paths (do not modify): ${input.taskScope.protectedPaths.join(', ')}`);
    }
    lines.push('- Pause BEFORE editing outside writeRoots or touching protectedPaths; ask the host or stop and report needsHostDecision.');
    lines.push('');
  }
  lines.push('## Working rules');
  lines.push(`Worker sandbox for this task: ${sandboxMode} (reviewPolicy: ${reviewPolicy}).`);
  if (input.isolation === 'isolated' && typeof input.workspacePath === 'string' && input.workspacePath !== '') {
    const sourceHint = typeof input.sourcePath === 'string' && input.sourcePath !== ''
      ? ` Never read, modify, or run commands inside the source repository \`${input.sourcePath}\` or its git store.`
      : '';
    lines.push(`- Isolated workspace boundary: your working directory is the isolated slot \`${input.workspacePath}\`.${sourceHint}`);
  }
  if (input.isolation === 'isolated' && input.envSetupRequired === true) {
    const changedLocks = Array.isArray(input.changedLockFiles)
      ? input.changedLockFiles.filter((name) => typeof name === 'string' && name !== '')
      : [];
    const reasonText = input.envSetupReason === 'lockfiles-changed' && changedLocks.length > 0
      ? `dependency lockfiles changed (${changedLocks.join(', ')})`
      : 'this isolated slot is being initialized for the first time (or after rebuild)';
    lines.push(
      `- Isolated environment setup: ${reasonText}. Prepare or update project dependencies strictly inside the current isolated working directory only (e.g. local node_modules or .venv), and never modify any project directory outside this isolated slot.`,
    );
  }
  if (input.conflictContext && typeof input.conflictContext === 'object') {
    const conflictPaths = Array.isArray(input.conflictContext.conflictingPaths)
      ? input.conflictContext.conflictingPaths.filter((p) => typeof p === 'string' && p !== '').slice(0, 30)
      : [];
    lines.push(
      `- Conflict resolution continuation: this slot was checked out from the latest source state and overlaid with three-way merge markers${conflictPaths.length > 0 ? ` (${conflictPaths.join(', ')})` : ''}. Resolve all conflict markers while preserving the user's concurrent edits and newly added files.`,
    );
  }
  lines.push('- Follow the plan within scope; pause BEFORE crossing task scope, changing public APIs/plans, or making user choices. Use `ask_user_question` (native fields: concise question, `detail` with impact/recommendation, concrete options) or stop and report via `submit_delivery_report.needsHostDecision`.');
  lines.push('- Never ask for command approval or circumvent a native tool refusal via command rewrites or subprocesses.');
  lines.push('- Prefer native file/search/edit tools and workspace-relative paths. Keep deliverable edits inside the workspace above. Use only a runtime-permitted OS temporary directory for scratch scripts, probes, caches and logs.');
  lines.push('- Keep code reading and search inside the assigned workspace: do not inspect, search, or copy external repos, sibling checkouts, or parent/cache dirs unless explicitly instructed (only use explicitly provided paths or tool binaries).');
  if (process.platform === 'win32' && sandboxMode === WORKSPACE_WRITE_SANDBOX_MODE) {
    lines.push('- Windows workspace-write can deny deleting files you created in the checkout; keep scratch files in `$env:TEMP` or report the blocker.');
  }
  if (input.isolation === 'shared' || (!isContinuation && input.baseline?.dirtyBaseline === true)) {
    lines.push('- Preserve existing uncommitted changes and unrelated files in this checkout.');
  }
  lines.push('- Do not commit, push, tag, or rewrite git history.');
  lines.push('- Do not read or print credentials, tokens, or .env contents.');
  if (input.isolation === 'isolated' && input.envSetupRequired === true) {
    lines.push('- Only install project dependencies required to prepare this isolated environment inside the current directory; do not make unrelated external network requests.');
  } else {
    lines.push('- Do not install packages or make external network requests unless the task explicitly requires it.');
  }
  lines.push('- Never invoke DSH TaskBridge / dsh-delegate host MCP tools (`delegate_*` or their `load_tools` loader) or `dsh-delegate-*` / `dsh-taskbridge-*` CLI commands to recursively dispatch, self-approve, or self-review.');
  lines.push('');
  lines.push('## Checks');
  lines.push('- Run the complete project-native tests, builds, or type checks required. Use targeted checks or scratch probes for failures. Never skip required tests or weaken assertions.');
  lines.push('- Preserve the original test command, output and process exit code. Run final verification as one standalone shell call (no `|`, `;`, `&&`, `Select-Object`, `Write-Output`, or trailing `git status`). Report actual checks, exit codes, counts, errors, and any leftover scratch files.');
  lines.push('- Fix failures within the task scope. Report verified baseline or dependency problems, environment blocks, and native refusals. Avoid unproductive retries.');
  if (reviewPolicy === 'full') {
    lines.push(input.isolation === 'shared'
      ? '- Run checks directly under trusted shared full-access policy; stay strictly within the authorized repository and task scope, and preserve unrelated user changes.'
      : '- Run checks directly under isolated full-access policy; stay strictly within the isolated slot boundary and task scope.');
  } else if (sandboxMode === FULL_WORKER_SANDBOX_MODE) {
    lines.push('- Run checks directly under native DSH review; on denial use an authorized alternative or report the blocker.');
  } else {
    lines.push('- Stay in the workspace-write sandbox (`never` stance; escalations reject). Try single-process mode for pipe/IPC limits or report the blocker.');
  }
  lines.push('');
  lines.push('## Completion');
  lines.push('- Self-review your diff, new files, and test results before delivery for missed requirements, out-of-scope edits, or check gaps; fix in-scope issues and rerun checks. On a follow-up continuation, confirm your fixes did not break previously passing interfaces or tests. Keep verification-only tasks read-only.');
  lines.push('- Before ending, call `submit_delivery_report({ summary, problems, needsHostDecision })` '
    + '(else `## Summary`, `## Problems`, `## Needs Host Decision`): `summary` <= 600 chars starting with actual check commands and pass/fail counts then completed work; `[]` for empty arrays. Do not claim checks you did not run.');
  lines.push('You cannot approve your own work; the host decides acceptance.');
  if (!isContinuation && input.baseline !== undefined && input.baseline !== null) {
    lines.push('');
    lines.push(`## Starting state: ${input.baseline.dirtyBaseline === true ? 'the workspace already had uncommitted changes' : 'the workspace was clean'}`);
  }
  return lines.join('\n');
}
