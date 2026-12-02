/**
 * Build the delegation prompt for one task.
 * @param {object} input - `taskId`, `prompt`, `workspacePath`, `isolation`, `diff`, `baseline`,
 *   optional `continuation` (true ONLY when continuing an existing DSH session via `continueFromTaskId`,
 *   never for a fresh-session `reuseWorktreeFromTaskId` subtask) and `continueFromTaskId`.
 * @returns {string} assembled prompt.
 */
export function buildWorkerPrompt(input) {
  const isContinuation = input.continuation === true;
  const continueFromTaskId = typeof input.continueFromTaskId === 'string' && input.continueFromTaskId.trim() !== ''
    ? input.continueFromTaskId.trim()
    : null;
  const lines = [];
  lines.push(isContinuation
    ? 'Continue as the delegated worker in this session.'
    : 'You are a delegated worker.');
  lines.push('');
  lines.push(`Task id: ${input.taskId}`);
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
  lines.push('## Working rules');
  lines.push('- Follow the assigned plan. Make routine choices within the packet. '
    + 'If a premise conflicts with the project, report what you verified and the affected step to the host before changing course.');
  lines.push('- You may modify files only inside the workspace above.');
  if (input.isolation === 'shared' || (!isContinuation && input.baseline?.dirtyBaseline === true)) {
    lines.push('- Preserve existing uncommitted changes and unrelated files in this checkout.');
  }
  lines.push('- Do not commit, push, tag, or rewrite git history.');
  lines.push('- Do not read or print credentials, tokens, or .env contents.');
  lines.push('- Do not install packages or make external network requests (`Invoke-WebRequest`, `curl`, `wget`, etc.) unless the task explicitly requires it.');
  if (isContinuation) {
    lines.push('- Keep earlier tool, sandbox, and permission rules in force: prefer native file/search/edit tools, do not leave untracked temporary files, and never mark required tests as skipped/ignored or weaken assertions.');
    lines.push('');
  } else {
    lines.push('');
    lines.push('## Checks and extra permissions');
    lines.push('- Always prefer native file/search/edit tools for files, search, and logs. '
      + 'Use shell commands only for tests, builds, typechecks, and Git inspection.');
    lines.push('- Run each test command directly and read the existing result. For pytest use -q --tb=short '
      + 'and the relevant test paths or case selectors. Keep output filters, redirects to files, other commands, '
      + 'and edits out of the test invocation.');
    lines.push('- Read ordinary files and logs with the normal file tools and the ordinary workspace permission. '
      + 'Do not ask for elevated access merely to read a log, and do not use a sandbox escape as a substitute for '
      + 'a file tool.');
    lines.push('- Run tests under the ordinary permission first. If a test fails for a CONCRETE environment reason '
      + '(a missing module, a denied pipe, an absent binary), keep that error text and report it rather than retrying '
      + 'the same command with more access.');
    lines.push('- Ask for extra permission only for the one complete, bounded command that genuinely needs it, and say '
      + 'which error it resolves. Routine workspace test/typecheck/lint/read-only git commands may be auto-approved '
      + 'by the local gate, and a permission grant never widens the sandbox permanently (standing sandbox stays '
      + 'workspace-write).');
    lines.push('- Complete and verify your assigned in-scope edits and new/mandated tests FIRST. '
      + 'Handle ordinary in-scope implementation, test failures and recovery locally. '
      + 'If an unverified or legacy test suite fails because of substantial missing or broken code OUTSIDE your assigned scope, '
      + 'STOP expanding edits into out-of-scope modules — keep your in-scope implementation and unit tests clean, '
      + 'and report the verified scope conflict and exact failing checks plainly to the host instead of rewriting unrelated subsystems.');
    lines.push('- If the workspace sandbox blocks shell commands from starting (e.g. a directory ACL or pipe error), '
      + 'complete all code inspection, search, and edits using native file tools. Never request elevated shell access '
      + 'for ad-hoc inline probes (`python -c`, `node -e`), out-of-workspace redirections, or temp log dumps; use '
      + 'bounded workspace test/typecheck commands (targeted single-test runs such as `pytest path::test_case` are fine '
      + 'when diagnosing a concrete failure) followed by one combined acceptance build/test command before delivery.');
    lines.push('- Run one combined test command (on Windows prefer `node --test` or `npm.cmd test` over `npm.ps1`; if a '
      + 'multi-process test runner hits a sandbox pipe/IPC error, prefer its built-in single-process/in-process mode such '
      + 'as `--runInBand` or `--test-isolation=none`; if pytest or another runner hits a `PermissionError` writing to the '
      + 'system Temp directory under the sandbox, pass a workspace-local temp dir such as `pytest --basetemp=.pytest_tmp` '
      + 'and remove it before finishing) and '
      + 'read its stdout/stderr and real exit code directly. Do NOT create `.cache/` or temporary log files inside the '
      + 'workspace; if any temporary probe file is ever created, remove those untracked temporary files before finishing '
      + 'so the delivery diff contains only intended task changes. Do not re-run a test merely to change a filter, a '
      + '`Select-String` pattern or a `Select-Object -First N`.');
    lines.push('- A missing dependency is a fact to verify, not a reason to re-run the suite: check whether the module '
      + 'exists before concluding the test failed, and never use extra permission to paper over a module-not-found '
      + 'error.');
    lines.push('- Fix a failing test before running the suite again. Never mark required tests as skipped/ignored or '
      + 'weaken assertions to hide a sandbox or environment failure; if a check cannot run under the ordinary sandbox, '
      + 'request one bounded permission for the combined suite or report the unexecuted check plainly in your summary. '
      + 'Report the tests you actually ran, their exit '
      + 'codes and their counts; if the worktree cannot provide a dependency, say so plainly instead of retrying.');
    lines.push('');
  }
  lines.push('## Completion');
  lines.push('- Before delivery, do one self-review. For implementation tasks, review your diff, new files, and test results '
    + 'for missed requirements, out-of-scope edits, and gaps in required checks. '
    + 'Fix concrete in-scope issues and rerun affected checks. On a follow-up continuation, confirm your fixes did not '
    + 'break previously passing interfaces, input validation, or tests.');
  lines.push('- For verification-only tasks, check findings against the evidence and keep the work read-only.');
  lines.push('- Before ending your turn, call `submit_delivery_report({ completed, checks, problems, needsHostDecision })` '
    + '(if available; otherwise end with `## Completed`, `## Checks`, `## Problems`, `## Needs Host Decision`) '
    + 'to report verified results, actual checks run, unresolved problems/blockers, and items needing host decision. Do not claim checks you did not run.');
  lines.push('You cannot approve your own work; the host decides acceptance.');
  if (!isContinuation && input.baseline !== undefined && input.baseline !== null) {
    lines.push('');
    lines.push(`## Starting state: ${input.baseline.dirtyBaseline === true ? 'the workspace already had uncommitted changes' : 'the workspace was clean'}`);
  }
  return lines.join('\n');
}
