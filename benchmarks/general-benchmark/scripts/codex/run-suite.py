"""Run Codex v3 benchmark suite serially (default concurrency=1) with live per-task grading and progress."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
from uuid import uuid4

from run_state import exclusive_run, installed_candidate_sha, load, prepare_resume, save

CODEX_SCRIPTS = Path(__file__).resolve().parent
BENCH_ROOT = CODEX_SCRIPTS.parent.parent
BENCH = BENCH_ROOT.parent / 'bench.mjs'
PLUGIN_TASKS = ('G1', 'G2', 'G3', 'S1', 'M1', 'M2', 'L1')
BASELINE_TASKS = ('G3', 'S1', 'M1', 'M2', 'L1')
SHANGHAI = timezone(timedelta(hours=8))
DSH_HOME = Path(os.environ.get('DSH_HOME', '').strip() or (Path.home() / '.dsh'))
SETTINGS = DSH_HOME / 'data/dsh-delegate/settings.json'


def _is_reparse_point(path: Path) -> bool:
    if path.is_symlink():
        return True
    is_junc = getattr(os.path, 'isjunction', None)
    if callable(is_junc) and is_junc(path):
        return True
    try:
        st = os.lstat(path)
        return bool(getattr(st, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0x400))
    except OSError:
        return False


def _remove_tree(path: Path):
    if not path.exists() and not _is_reparse_point(path):
        return

    # Unlink symlinks / Windows NTFS junctions (e.g. croner-s1/node_modules -> runtimes/)
    # BEFORE descending so shared runtime targets are never touched.
    if _is_reparse_point(path):
        try:
            path.rmdir()
        except OSError:
            path.unlink(missing_ok=True)
        return

    for root, dirs, _files in os.walk(path, topdown=True, followlinks=False):
        root_path = Path(root)
        keep_dirs = []
        for d in dirs:
            dp = root_path / d
            if _is_reparse_point(dp):
                try:
                    dp.rmdir()
                except OSError:
                    dp.unlink(missing_ok=True)
            else:
                keep_dirs.append(d)
        dirs[:] = keep_dirs

    def _on_error(func, target, _exc):
        try:
            os.chmod(target, stat.S_IWRITE | stat.S_IREAD)
            func(target)
        except OSError:
            pass

    shutil.rmtree(path, onerror=_on_error)


def _cleanup_archived_fixture(fixtures_dir: Path, evidence: Path, task: str, keep_fixtures: bool):
    if keep_fixtures:
        return
    task_fixture = fixtures_dir / task
    if not task_fixture.exists():
        return
    if task != 'G1':
        eval_file = evidence / 'evaluation.json'
        if not eval_file.is_file():
            return
        try:
            eval_doc = load(eval_file)
        except (OSError, ValueError):
            return
        archive = eval_doc.get('deliveryArchive') or {}
        archive_dir = archive.get('archiveDir')
        if not archive_dir or not Path(archive_dir).is_dir():
            return
    _remove_tree(task_fixture)


def run_and_grade_case(run_dir, fixtures_dir, task, mode, model, effort, slug=None, resume=False, keep_fixtures=False):
    rc = subprocess.run([
        sys.executable, '-u', str(CODEX_SCRIPTS / 'run-codex.py'),
        '--run-dir', str(run_dir),
        '--fixtures', str(fixtures_dir),
        '--mode', mode,
        '--model', model,
        '--effort', effort,
        *(['--resume'] if resume else []),
        task,
    ]).returncode
    if rc != 0:
        return rc, None
    grade_id = uuid4().hex
    eval_cmd = [
        sys.executable, '-u', str(CODEX_SCRIPTS / 'evaluate-codex.py'),
        '--run-dir', str(run_dir),
        '--mode', mode,
        '--skip-reports',
        '--grade-id', grade_id,
    ]
    if slug:
        eval_cmd.extend(['--slug', slug])
    eval_cmd.append(task)
    erc = subprocess.run(eval_cmd).returncode
    evidence = run_dir / 'evidence' / task
    try:
        receipt = load(evidence / 'grade-receipt.json')
        finish = load(evidence / 'finished.json')
    except (OSError, ValueError):
        return rc, None
    if (receipt.get('gradeId'), receipt.get('runId'), receipt.get('task'), receipt.get('finishedAt')) != (
        grade_id, finish.get('runId'), task, finish.get('endAt'),
    ):
        return rc, None
    passed = receipt.get('passed')
    verdict = passed if type(passed) is bool and erc == (0 if passed else 1) else None
    if verdict is not None:
        _cleanup_archived_fixture(fixtures_dir, evidence, task, keep_fixtures)
    return rc, verdict


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir', required=True)
    parser.add_argument('--gen', required=True)
    parser.add_argument('--mode', choices=('plugin', 'baseline'), default='plugin')
    parser.add_argument('--slug', default=None)
    parser.add_argument('--model', default=os.environ.get('TB_BENCHMARK_MODEL', 'gpt-6.2-sol'))
    parser.add_argument('--effort', default=os.environ.get('TB_BENCHMARK_EFFORT', 'xhigh'))
    parser.add_argument('--concurrency', type=int, default=1)
    parser.add_argument('--candidate')
    parser.add_argument('--resume', metavar='TASK')
    parser.add_argument('--keep-fixtures', action='store_true')
    parser.add_argument('tasks', nargs='*')
    args = parser.parse_args()
    if args.concurrency != 1:
        parser.error('Benchmarks run serially (concurrency=1)')

    run_dir = Path(args.run_dir).resolve()
    with exclusive_run(run_dir):
        return execute_suite(args, run_dir)


def execute_suite(args, run_dir):
    fixtures_dir = run_dir / 'fixtures'
    fixtures_dir.mkdir(parents=True, exist_ok=True)

    default_tasks = PLUGIN_TASKS if args.mode == 'plugin' else BASELINE_TASKS
    cases = tuple(args.tasks) if args.tasks else default_tasks
    valid = set(PLUGIN_TASKS if args.mode == 'plugin' else BASELINE_TASKS)
    if not all(case in valid for case in cases) or len(set(cases)) != len(cases):
        raise ValueError(f'Unexpected {args.mode} case list: {cases} (allowed: {sorted(valid)})')

    configured_worker = None
    if args.mode == 'plugin':
        settings = json.loads(SETTINGS.read_text(encoding='utf-8-sig'))
        if not settings.get('delegationEnabled'):
            raise ValueError('TaskBridge delegation is disabled in the installed settings.')
        worker = settings['worker']
        configured_worker = {key: worker[key] for key in ('providerId', 'model', 'reasoningEffort', 'maxParallelism') if key in worker}

    manifest_path = run_dir / 'run.json'
    candidate_sha = installed_candidate_sha(args.candidate) if args.candidate else None
    candidate_file = Path(args.candidate).name if args.candidate else None
    info = {
        'host': 'codex', 'suite': 'generational-outcome-v3', 'mode': args.mode,
        'generation': args.gen, 'slug': args.slug, 'model': args.model, 'effort': args.effort,
        'permissions': 'dangerously-bypass-approvals-and-sandbox', 'concurrency': 1,
        'candidateSha256': candidate_sha, 'configuredWorker': configured_worker, 'waitMode': 'single-cli-turn',
    }
    if manifest_path.exists():
        manifest = load(manifest_path)
        if ('runId' not in manifest
                or any(manifest.get(key) != value for key, value in info.items())
                or ('candidateFile' in manifest and candidate_file is not None and manifest.get('candidateFile') != candidate_file)):
            raise ValueError('Existing run metadata differs; use a new run directory')
        if candidate_file and 'candidateFile' not in manifest:
            manifest['candidateFile'] = candidate_file
    else:
        manifest = {
            **info,
            **({'candidateFile': candidate_file} if candidate_file else {}),
            'runId': uuid4().hex, 'startAt': datetime.now(SHANGHAI).isoformat(timespec='seconds'),
            'tasks': [], 'attempts': [],
        }
    manifest['tasks'] = list(dict.fromkeys([*manifest['tasks'], *cases]))
    save(manifest_path, manifest)
    print(f'Starting Codex {args.mode} run {manifest["runId"]} ({args.model}, {args.effort}): {", ".join(cases)}', flush=True)

    results, passed_map, reason_map = {}, {}, {}
    status_path = run_dir / 'cli-status.json'
    if status_path.exists():
        status = load(status_path)
        results.update(status.get('exitCodes', {}))
        passed_map.update(status.get('passed', {}))
        reason_map.update(status.get('states', {}))
    if args.resume:
        if not args.candidate or args.resume not in cases:
            raise ValueError('--resume requires the original --candidate and a scheduled benchmark case')
        codex_home = Path(os.environ['CODEX_HOME']).resolve(strict=True)
        resumed = prepare_resume(run_dir, manifest, args.resume, codex_home)
        results.pop(args.resume, None)
        passed_map.pop(args.resume, None)
    for idx, task in enumerate(cases, 1):
        if (run_dir / 'pause.json').exists():
            results.setdefault(task, 130)
            break
        if task in results:
            print(f'--- [{idx}/{len(cases)}] {task} already recorded ---', flush=True)
            if results[task] in (75, 130):
                break
            continue
        attempt = {'id': uuid4().hex, 'task': task, 'state': 'running', 'driverPid': os.getpid()}
        if args.resume == task:
            attempt['resumesPauseId'] = resumed['pauseId']
        manifest['attempts'].append(attempt)
        save(manifest_path, manifest)
        print(f'--- [{idx}/{len(cases)}] Running {task} ({args.mode}) ---', flush=True)
        rc, passed = run_and_grade_case(run_dir, fixtures_dir, task, args.mode, args.model, args.effort,
                                       args.slug, resume=args.resume == task,
                                       keep_fixtures=getattr(args, 'keep_fixtures', False))
        results[task], passed_map[task] = rc, passed
        finish = run_dir / 'evidence' / task / 'finished.json'
        stopping = (load(finish).get('stop') or {}).get('reason') if finish.exists() else None
        state = stopping or ('interrupted' if rc != 0 else 'evaluator-error' if passed is None else 'graded')
        reason_map[task] = state
        attempt.update(state=state, exitCode=rc, passed=passed)
        save(manifest_path, manifest)
        save(status_path, {'exitCodes': results, 'passed': passed_map, 'states': reason_map})
        print(f'Progress: {len(results)} recorded ({sum(value is True for value in passed_map.values())} passed), {task}: {state}', flush=True)
        if rc in (75, 130) or (run_dir / 'pause.json').exists():
            break

    report_exit = 0
    if args.mode == 'plugin' and any(type(value) is bool for value in passed_map.values()):
        r1 = subprocess.run(['node', str(BENCH), 'report', '--host', 'codex', '--gen', run_dir.name, '--runs', str(run_dir.parent)]).returncode
        r2 = subprocess.run(['node', str(BENCH), 'compare', '--host', 'codex', '--runs', str(run_dir.parent)]).returncode
        report_exit = int(r1 != 0 or r2 != 0)

    exit_code = int(report_exit != 0 or any(results.get(case) != 0 for case in cases)
                    or any(not passed_map.get(case) for case in cases))
    (run_dir / 'suite.exit.txt').write_text(f'{exit_code}\n', encoding='utf-8')
    return exit_code


if __name__ == '__main__':
    sys.exit(main())
