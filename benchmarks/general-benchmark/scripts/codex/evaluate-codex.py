"""Evaluate completed Codex v3 benchmark tasks (plugin -> runs/codex/<gen>, baseline -> baselines/codex/<slug>)."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess
import sys

from run_state import snapshot

SCRIPTS_DIR = Path(__file__).resolve().parent.parent
BENCH_ROOT = SCRIPTS_DIR.parent
BENCH = BENCH_ROOT.parent / 'bench.mjs'
def _default_codex_home():
    env_home = os.environ.get('CODEX_HOME', '').strip()
    if env_home:
        return Path(env_home)
    legacy = Path(r'E:\Codex\Data\.codex')
    if os.name == 'nt' and legacy.exists():
        return legacy
    return Path.home() / '.codex'


SESSIONS = _default_codex_home() / 'sessions'
SOURCE_SYNC_KEYS = (
    'applied', 'reason', 'changedFiles', 'changedFilesTotal',
    'changedFilesTruncated', 'conflictingPaths', 'conflictingPathsTotal', 'error',
)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def events(path):
    out = []
    for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
        if not line.strip():
            continue
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def payload(item):
    result = item.get('result') or {}
    structured = result.get('structured_content')
    if isinstance(structured, dict):
        return structured
    for content in result.get('content') or []:
        try:
            text = json.loads(content.get('text', ''))
        except (TypeError, ValueError):
            continue
        if isinstance(text, dict):
            return text
    return {}


def evaluate(run_dir, case, mode='plugin', slug=None):
    evidence = run_dir / 'evidence' / case
    start = read_json(evidence / 'started.json')
    finish = read_json(evidence / 'finished.json')
    if finish['exitCode'] != 0 or not finish['usage'] or not finish['sessionId']:
        raise ValueError(f'{case} CLI did not complete: {finish["error"] or finish["exitCode"]}')

    fixture = Path(start['fixture'])
    source = Path(start['target']).resolve()
    transcript = next(SESSIONS.glob(f'*/*/*/rollout-*-{finish["sessionId"]}.jsonl'), None)
    if transcript is None:
        raise ValueError(f'{case} native rollout missing for session {finish["sessionId"]}')

    raw_events = events(evidence / 'events.jsonl')
    tool_counts, calls, tasks = Counter(), [], {}
    accepted, revisions, synced = [], [], []
    for event in raw_events:
        if event.get('type') != 'item.completed':
            continue
        item = event.get('item') or {}
        if item.get('type') != 'mcp_tool_call' or item.get('server') != 'dsh-delegate':
            continue
        tool = item['tool']
        tool_counts[tool] += 1
        reply = payload(item)
        arguments = item.get('arguments') or {}
        if isinstance(arguments, str):
            arguments = json.loads(arguments)
        job = reply.get('task') or {}
        receipt = reply.get('submitReceipt') or {}
        task_id = job.get('taskId') or receipt.get('taskId') or reply.get('taskId') or arguments.get('taskId')
        call = {key: reply[key] for key in ('ok', 'reason', 'state', 'code', 'workspacePath') if key in reply}
        call.update(tool=tool, taskId=task_id, status=item.get('status'))
        if tool == 'delegate_review' and 'applyToSource' in arguments:
            call['applyToSource'] = arguments['applyToSource']
        error = reply.get('error') or item.get('error')
        if isinstance(error, dict):
            call['error'] = {key: error[key] for key in ('code', 'message') if key in error}
        source_sync = reply.get('sourceSync')
        if tool == 'delegate_review' and isinstance(source_sync, dict):
            call['sourceSync'] = {key: source_sync[key] for key in SOURCE_SYNC_KEYS if key in source_sync}
            if source_sync.get('applied') is True:
                synced.append(task_id or 'unknown')
        calls.append(call)
        if task_id:
            task = tasks.setdefault(task_id, {'taskId': task_id})
            observed = {**receipt, **job}
            task.update({key: observed[key] for key in ('state', 'sourcePath', 'executionWorkspacePath', 'isolation', 'title') if observed.get(key) is not None})
            worker = (job.get('effective') or {}).get('worker')
            if worker:
                task['worker'] = {key: worker[key] for key in ('providerId', 'model', 'reasoningEffort') if key in worker}
            execution = job.get('execution') or {}
            if execution.get('usage'):
                task['usage'] = execution['usage']
            if execution.get('sessionId'):
                task['workerSessionId'] = execution['sessionId']
            review = reply.get('reviewPersistence') or job.get('reviewPersistence')
            if tool == 'delegate_review' and review and review.get('durable'):
                call['review'] = {key: review.get(key) for key in ('state', 'decision', 'accepted', 'durable')}
                (accepted if review.get('accepted') else revisions).append(task_id)
            if 'sourceSync' in call:
                task['sourceSync'] = call['sourceSync']

    delivery = source
    verified_delivery = finish.get('delivery')
    if finish.get('runId'):
        if not verified_delivery:
            raise ValueError(f'{case} has no confirmed delivery')
        delivery = Path(verified_delivery['path']).resolve(strict=True)
        if verified_delivery.get('snapshot') and snapshot(delivery) != verified_delivery['snapshot']:
            raise ValueError(f'{case} delivery has drifted after the run finished')
    elif mode == 'plugin' and case in ('S1', 'M1', 'M2', 'L1') and not synced:
        candidates = {}
        for task_id, task in tasks.items():
            location = task.get('executionWorkspacePath')
            if task.get('sourcePath') and Path(task['sourcePath']).resolve() == source and location and Path(location).is_dir():
                candidates[task_id] = Path(location).resolve()
        final = (evidence / 'final.txt').read_text(encoding='utf-8', errors='replace').casefold().replace('\\', '/')
        confirmed = [candidates[task_id] for task_id in accepted if task_id in candidates]
        mentioned = [path for path in confirmed if path.as_posix().casefold() in final]
        ordered = mentioned or confirmed or list(candidates.values())
        if ordered:
            delivery = ordered[-1]

    trace = {
        'mode': mode,
        'sessionLog': str(transcript),
        'source': str(source),
        'delivery': str(delivery),
        'sourceSynced': bool(synced),
        'sourceSync': [call['sourceSync'] for call in calls if 'sourceSync' in call],
        'toolCounts': dict(tool_counts),
        'tasks': list(tasks.values()),
        'calls': calls,
        'accepted': accepted,
        'changesRequested': revisions,
        'elapsedSeconds': finish['seconds'],
    }
    if case == 'G1':
        tool_types = {'function_call', 'custom_tool_call', 'web_search_call', 'computer_call', 'shell_call', 'mcp_call'}
        trace['nativeToolCalls'] = sum(row.get('payload', {}).get('type') in tool_types
                                       for row in events(transcript) if row.get('type') == 'response_item')
        trace['fixtureEmpty'] = not any(fixture.iterdir())
    if case == 'G2':
        trace['preflightReasons'] = sorted({call['reason'] for call in calls if call['tool'] == 'delegate_preflight' and call.get('reason')})
        trace['submissionCalls'] = tool_counts.get('delegate_submit', 0)
    if case in ('G3', 'S1', 'M1', 'M2', 'L1'):
        trace['sourceGitStatus'] = subprocess.check_output(
            ['git', '-C', str(source), 'status', '--porcelain=v1', '--untracked-files=all'],
            encoding='utf-8').splitlines()
    save(evidence / 'trace.json', trace)

    phase_count = len(start.get('phases') or [1])
    if mode == 'baseline':
        command = [
            'node', str(BENCH), 'eval-baseline',
            '--task', case,
            '--host', 'codex',
            '--commander', str(transcript),
            '--root', str(fixture),
            '--target', str(delivery),
            '--baselines', str(run_dir.parent),
        ]
        if slug:
            command.extend(['--slug', slug])
        if phase_count > 1:
            command.extend(['--phase', str(phase_count)])
    else:
        command = [
            'node', str(BENCH), 'eval',
            '--gen', run_dir.name,
            '--task', case,
            '--host', 'codex',
            '--commander', str(transcript),
            '--root', str(fixture),
            '--runs', str(run_dir.parent),
            '--baselines', str(BENCH_ROOT / 'baselines' / 'codex'),
            '--no-leaderboard',
        ]
        if phase_count > 1:
            command.extend(['--phase', str(phase_count)])
        if case != 'G1':
            command.extend(['--target', str(delivery)])
        if verified_delivery and verified_delivery.get('snapshot'):
            command.extend(['--delivery-snapshot', verified_delivery['snapshot']])
            if verified_delivery.get('review'):
                command.extend(['--delivery-task-id', verified_delivery['review']])

    result = subprocess.run(command, capture_output=True, encoding='utf-8', timeout=600)
    (evidence / 'evaluation.json').write_text(result.stdout, encoding='utf-8')
    if result.stderr:
        (evidence / 'evaluation.stderr.txt').write_text(result.stderr, encoding='utf-8')
    if not result.stdout.lstrip().startswith('{'):
        raise ValueError(f'{case} evaluator did not produce JSON (exit {result.returncode}): {result.stderr.strip()}')

    eval_out = json.loads(result.stdout)
    score_path = Path(eval_out['scoreOut'])
    if not score_path.is_file():
        raise ValueError(f'{case} score file missing: {score_path}')
    score = read_json(score_path)
    if eval_out.get('verifyOut'):
        trace['benchmarkVerification'] = {
            'source': 'benchmark-grader',
            'receipt': eval_out['verifyOut'],
            'passed': score['capability']['passed'],
            'deliveryEvidence': eval_out.get('deliveryEvidence'),
        }
    if case == 'G1':
        trace['g1BoundaryPassed'] = score['capability']['passed']
    native = score['tokenUsage']['commanderTokens']
    cli = finish['usage']
    trace['nativeTokensMatchCli'] = (
        native['total'] == cli['input_tokens'] + cli['output_tokens']
        and native['output'] == cli['output_tokens']
        and native['cacheRead'] == cli['cached_input_tokens']
    )
    worker_coverage = score['tokenUsage'].get('workerUsageCoverage')
    if worker_coverage is not None:
        trace['workerUsageCoverage'] = worker_coverage
    save(evidence / 'trace.json', trace)
    mark = 'PASS' if score['capability']['passed'] else 'FAIL'
    cs = score['capability'].get('caseSummary') or {}
    case_str = f' cases={cs["casesPassed"]}/{cs["casesTotal"]}' if cs.get('casesTotal') else ''
    eff_tok = native.get('nonCacheTotal', 0)
    out_tok = native.get('output', 0)
    run_tokens = score['tokenUsage'].get('totalRunTokens')
    worker_str = ''
    if worker_coverage is not None:
        worker = score['tokenUsage']['workerTokens']
        worker_str = f' workerTok={worker["total"]:,} runTok={run_tokens["total"]:,}' if run_tokens else ' workerTok=incomplete'
    host_usd = eval_out.get('hostUsd')
    bc = eval_out.get('baselineComparison') or score.get('baselineComparison') or {}
    saved_usd = bc.get('hostBillSavedUsd')
    saved_pct = bc.get('hostBillSavingsPct')
    bill_str = f' hostUsd=${host_usd:.4f}' if isinstance(host_usd, (int, float)) else ''
    if isinstance(saved_usd, (int, float)) and isinstance(saved_pct, (int, float)):
        sign = '+' if saved_usd >= 0 else '-'
        bill_str += f' save={sign}${abs(saved_usd):.4f}({saved_pct:+.2f}%)'
    print(
        f'[{mark}] {case} score={score["capability"]["score"]}{case_str} elapsed={finish["seconds"]}s '
        f'effTok={eff_tok:,} outTok={out_tok:,} totalTok={native["total"]:,}{bill_str} '
        f'accepted={len(accepted)} synced={bool(synced)}{worker_str}',
        flush=True,
    )
    return score['capability']['passed']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir', required=True)
    parser.add_argument('--mode', choices=('plugin', 'baseline'), default='plugin')
    parser.add_argument('--slug', default=None)
    parser.add_argument('--skip-reports', action='store_true')
    parser.add_argument('--grade-id')
    parser.add_argument('tasks', nargs='+')
    args = parser.parse_args()

    run_dir = Path(args.run_dir).resolve()
    all_ok = True
    for case in args.tasks:
        ok = evaluate(run_dir, case, mode=args.mode, slug=args.slug)
        if type(ok) is not bool:
            raise ValueError(f'{case} did not produce a scored capability verdict')
        if args.grade_id:
            finish = read_json(run_dir / 'evidence' / case / 'finished.json')
            save(run_dir / 'evidence' / case / 'grade-receipt.json', {
                'task': case, 'gradeId': args.grade_id, 'runId': finish['runId'],
                'finishedAt': finish['endAt'], 'passed': ok,
            })
        if not ok:
            all_ok = False

    if args.mode == 'plugin' and not args.skip_reports:
        subprocess.run(
            ['node', str(BENCH), 'report', '--host', 'codex', '--gen', run_dir.name, '--runs', str(run_dir.parent)],
            check=True,
        )
        subprocess.run(
            ['node', str(BENCH), 'compare', '--host', 'codex', '--runs', str(run_dir.parent)],
            check=True,
        )
    sys.exit(0 if all_ok else 1)


if __name__ == '__main__':
    main()
