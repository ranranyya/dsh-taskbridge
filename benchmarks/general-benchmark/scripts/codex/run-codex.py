"""Execute one or more v3 benchmark tasks (G1..L1) via Codex CLI, including multi-phase resume (e.g. 3-phase M1)."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from uuid import uuid4

from run_state import confirmed_delivery, load, native_usage, request_pause, resumable_attempt, save, snapshot, subtract_usage
from process_scope import cli_process
from windows_verification import FIXTURES, prepare_fixture

SCRIPTS_DIR = Path(__file__).resolve().parent.parent
BENCH = SCRIPTS_DIR.parent.parent / 'bench.mjs'
INIT = SCRIPTS_DIR / 'init-fixture.mjs'
SHANGHAI = timezone(timedelta(hours=8))
ALL_TASKS = ('G1', 'G2', 'G3', 'S1', 'M1', 'M2', 'L1')


def now():
    return datetime.now(SHANGHAI).isoformat(timespec='seconds')


def parse_events_stream(raw_bytes, expected_source=None):
    session_id = None
    usage = None
    cli_failure = None
    tasks = {}
    accepted = None
    blocked = None
    last_submission = None
    submission_seq = 0
    blocked_submission_seq = -1
    superseded_blocked_tasks = set()
    verification_sources = {}
    expected_root = Path(expected_source).resolve() if expected_source else None

    for line in raw_bytes.decode('utf-8', errors='replace').splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        etype = ev.get('type')
        if etype == 'thread.started' and not session_id:
            session_id = ev.get('thread_id')
        elif etype == 'turn.completed':
            cli_failure = None
            u = ev.get('usage') or {}
            if u:
                usage = {key: int(u.get(key) or 0) for key in ('input_tokens', 'cached_input_tokens', 'output_tokens')}
        elif etype in ('turn.failed', 'error'):
            error = ev.get('error')
            cli_failure = ((error.get('message') or error.get('code')) if isinstance(error, dict) else error) or ev.get('message')
        elif etype == 'item.completed':
            item = ev.get('item') or {}
            if item.get('type') == 'mcp_tool_call' and item.get('server') == 'dsh-delegate':
                result = item.get('result') or {}
                reply = result.get('structured_content')
                if not isinstance(reply, dict):
                    reply = {}
                    for c in result.get('content') or []:
                        try:
                            parsed = json.loads(c.get('text', ''))
                            if isinstance(parsed, dict):
                                reply = parsed
                                break
                        except (TypeError, ValueError):
                            pass
                tool = item.get('tool')
                job = reply.get('task') or {}
                receipt = reply.get('submitReceipt') or {}
                arguments = item.get('arguments') or {}
                if isinstance(arguments, str):
                    try:
                        arguments = json.loads(arguments)
                    except ValueError:
                        arguments = {}
                task_id = job.get('taskId') or receipt.get('taskId') or reply.get('taskId') or arguments.get('taskId')
                if tool == 'delegate_submit' and task_id:
                    last_submission = task_id
                    submission_seq += 1
                known = tasks.setdefault(task_id, {}) if task_id else {}
                previous = known.get('state')
                known.update({key: value for key, value in {**receipt, **job}.items() if value is not None})
                verification = (job.get('execution') or {}).get('verification') or {}
                if verification.get('status') == 'passed' and verification.get('source') in ('host', 'native'):
                    verification_sources[task_id] = verification['source']
                if previous and known.get('state') in ('pending', 'running') and previous not in ('pending', 'running'):
                    known['state'] = previous
                ws = known.get('executionWorkspacePath')
                workspace = Path(ws).resolve() if ws and Path(ws).is_dir() else None
                error = job.get('error') or reply.get('error') or item.get('error') or {}
                if isinstance(error, dict):
                    failure = (error.get('details') or {}).get('providerFailure') or {}
                    stale_read = tool == 'delegate_result' and task_id in superseded_blocked_tasks
                    if error.get('code') == 'JOB_RUN_PAUSED':
                        blocked = {'reason': 'paused', 'taskId': task_id}
                        blocked_submission_seq = submission_seq
                    elif blocked is None and not stale_read and (
                        error.get('code') == 'JOB_PROVIDER_BLOCKED'
                        or failure.get('kind') in ('pool-unavailable', 'quota')
                    ):
                        blocked = {'reason': 'provider-blocked', 'taskId': task_id, 'providerFailure': failure}
                        blocked_submission_seq = submission_seq
                    elif blocked is None and not stale_read and 'no_available_account' in str(error.get('message', '')):
                        blocked = {'reason': 'provider-blocked', 'taskId': task_id, 'providerFailure': {'providerCode': 'no_available_account'}}
                        blocked_submission_seq = submission_seq
                if tool == 'delegate_review':
                    kind = confirmed_delivery(known, reply)
                    if task_id == last_submission or task_id == (accepted or {}).get('taskId'):
                        accepted = None
                    if kind and (not last_submission or task_id == last_submission):
                        source_path = known.get('sourcePath')
                        accepted = {'taskId': task_id, 'executionPath': workspace,
                                    'sourcePath': source_path, 'synced': kind != 'shared',
                                    'verificationSource': verification_sources.get(task_id)}
                        source_matches = (
                            expected_root is None
                            or (bool(source_path) and Path(source_path).resolve() == expected_root
                                and (kind != 'shared' or workspace is not None))
                        )
                        if (blocked is not None
                                and blocked.get('reason') == 'provider-blocked'
                                and task_id
                                and last_submission is not None
                                and task_id == last_submission
                                and submission_seq > blocked_submission_seq
                                and source_matches):
                            if blocked.get('taskId'):
                                superseded_blocked_tasks.add(blocked['taskId'])
                            blocked = None
                            blocked_submission_seq = -1

    return {
        'sessionId': session_id,
        'usage': usage,
        'error': cli_failure,
        'accepted': accepted if not last_submission or (accepted or {}).get('taskId') == last_submission else None,
        'blocked': blocked,
    }


def fetch_prompt(task, fixture, mode, phase=None):
    cmd = ['node', str(BENCH), 'prompt', '--host', 'codex', '--mode', mode, '--json', '--task', task, '--root', str(fixture)]
    if phase is not None:
        cmd.extend(['--phase', str(phase)])
    return json.loads(subprocess.check_output(cmd, encoding='utf-8'))


def run_cli_turn(cmd, cwd, env, prompt_file, events_out, stderr_out, run_dir, run_id, append_stderr=False):
    err_mode = 'ab' if append_stderr else 'wb'
    start = time.monotonic()
    active = run_dir / 'active-process.json'
    with (events_out.open('wb') as ev_f, stderr_out.open(err_mode) as err_f,
          cli_process(cmd, cwd=cwd, env=env, prompt=prompt_file, stdout=ev_f, stderr=err_f) as (proc, stop)):
        save(active, {'runId': run_id, 'pid': proc.pid, 'executable': str(cmd[0]), 'startedAt': now()})
        try:
            while proc.poll() is None and not (run_dir / 'pause.json').exists():
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    continue
            if (run_dir / 'pause.json').exists():
                request_pause(run_dir, run_id)
                stop()
                proc.wait(timeout=10)
        except KeyboardInterrupt:
            request_pause(run_dir, run_id)
            stop()
            proc.wait(timeout=10)
    active.unlink()
    elapsed = round(time.monotonic() - start, 3)
    return proc.returncode, elapsed


def build_common_config_args(model, effort, mode, run_id):
    args = [
        '--dangerously-bypass-approvals-and-sandbox',
        '-m', model,
        '-c', f'model_reasoning_effort="{effort}"',
        '-c', 'mcp_servers.cua_repl.enabled=false',
        '-c', 'mcp_servers.node_repl.enabled=false',
    ]
    if mode == 'baseline':
        args.extend(['-c', 'mcp_servers.dsh-delegate.enabled=false'])
    else:
        args.extend(['-c', f'mcp_servers.dsh-delegate.env.DSH_DELEGATE_RUN_ID="{run_id}"'])
    return args


def delivery_for(case, source, previous_delivery, mode, info):
    if mode == 'baseline' or case in ('G1', 'G2'):
        return previous_delivery or source
    reviewed = info['accepted']
    if not reviewed or not reviewed['taskId'] or not reviewed['sourcePath']:
        return None
    if Path(reviewed['sourcePath']).resolve() != source:
        return None
    return source


def verify_stage(task, phase, path, evidence):
    proof = evidence / f'phase{phase}.verify.json'
    before = snapshot(path)
    result = subprocess.run([
        'node', str(BENCH), 'verify', '--task', task, '--phase', str(phase),
        '--target', str(path), '--json-out', str(proof),
    ], stdout=subprocess.DEVNULL)
    ok = result.returncode == 0 and proof.is_file() and load(proof).get('passed') is True
    return before if ok and before == snapshot(path) else None


def run_task(task, run_dir, fixtures_root, mode, model, effort, cli, codex_home, resume=False):
    manifest = load(run_dir / 'run.json')
    run_id = manifest['runId']
    if (run_dir / 'pause.json').exists():
        return 130
    print(f'{now()} {task} preparing (mode={mode})', flush=True)
    evidence = run_dir / 'evidence' / task
    evidence.mkdir(parents=True, exist_ok=True)
    if (evidence / 'started.json').exists() and not resume:
        if (evidence / 'finished.json').exists():
            return load(evidence / 'finished.json')['exitCode']
        print(f'{task} has an unconfirmed interrupted attempt in {run_dir}; evidence preserved', file=sys.stderr)
        return 2
    fixture = fixtures_root / task
    env = dict(os.environ, CODEX_HOME=str(codex_home), PYTHONUTF8='1')
    combined_path = evidence / 'events.jsonl'
    stderr_path = evidence / 'stderr.txt'
    final_path = evidence / 'final.txt'
    phase_records = []
    session_id = None
    usage_total = None
    usage_source = None
    delivery = None
    digest = None
    stopped = None
    elapsed_total = 0
    rc = 0
    cli_error = None
    first_phase = 1
    if resume:
        marker = load(evidence / 'resume.json')
        started = load(evidence / 'started.json')
        previous = load(evidence / 'finished.json')
        if (marker['runId'] != run_id or marker['task'] != task
                or marker.get('previousStopReason', 'paused') != (previous.get('stop') or {}).get('reason')
                or not resumable_attempt(previous, evidence)):
            raise ValueError('Invalid checkpoint resume marker')
        target = Path(started['target'])
        total_phases = len(started['phases'])
        first_phase, session_id, phase_records = marker['nextPhase'], marker['sessionId'], marker['phases']
        last = phase_records[-1]['delivery']
        delivery, digest = Path(last['path']), last['snapshot']
        if mode == 'plugin' and delivery.resolve() != target.resolve():
            raise ValueError('Refusing a checkpoint outside the authorized source')
        if snapshot(delivery) != marker['workspaceDigest']:
            raise ValueError('Delivery changed after resume validation')
        usage_total, usage_source = previous.get('usage'), previous.get('usageSource')
        elapsed_total = previous['seconds']
        archived = evidence / 'paused-attempts' / marker['pauseId']
        for name in (f'events-phase{first_phase}.jsonl', f'final-phase{first_phase}.txt', f'prompt-phase{first_phase}.txt'):
            file = evidence / name
            if file.exists():
                (archived / name).write_bytes(file.read_bytes())
    else:
        if task == 'G1':
            fixture.mkdir(parents=True, exist_ok=True)
        else:
            manifest = subprocess.check_output(['node', str(INIT), '--root', str(fixture), '--force', '--tasks', task])
            (evidence / 'fixture.json').write_bytes(manifest)
        spec = fetch_prompt(task, fixture, mode)
        total_phases = int(spec.get('phases') or 1)
        target = Path(spec['targetPath']).resolve() if spec['targetPath'] else fixture.resolve()
        if os.name == 'nt' and mode == 'plugin' and task in FIXTURES:
            prepare_fixture(task, fixture, target)
        save(evidence / 'started.json', {
            'task': task, 'runId': run_id, 'host': 'codex', 'mode': mode, 'startAt': now(),
            'target': str(target), 'fixture': str(fixture), 'model': model, 'effort': effort,
            'permissions': 'dangerously-bypass-approvals-and-sandbox',
            'phases': list(range(1, total_phases + 1)),
        })

    for phase in range(first_phase, total_phases + 1):
        if (run_dir / 'pause.json').exists():
            rc, stopped = 130, {'reason': 'paused'}
            break
        if phase > 1:
            prepared = evidence / f'phase{phase}.prepared.json'
            previous_stage = load(prepared) if resume and phase == first_phase and prepared.exists() else None
            expected = previous_stage['after'] if previous_stage else digest
            if delivery is None or expected is None or snapshot(delivery) != expected:
                rc, stopped = 2, {'reason': 'delivery-drift'}
                break
            if (run_dir / 'pause.json').exists():
                rc, stopped = 130, {'reason': 'paused'}
                break
            if not previous_stage:
                subprocess.check_call(
                    ['node', str(BENCH), 'stage', '--task', task, '--phase', str(phase), '--target', str(delivery)],
                    stdout=subprocess.DEVNULL,
                )
                save(prepared, {'runId': run_id, 'path': str(delivery), 'before': digest, 'after': snapshot(delivery)})
        turn_workspace = delivery or target
        turn_spec = fetch_prompt(task, fixture, mode, phase if total_phases > 1 else None)
        prompt_path = evidence / (f'prompt-phase{phase}.txt' if total_phases > 1 else 'prompt.txt')
        prompt_text = turn_spec['prompt']
        if phase > 1:
            prompt_text += f'\n已验收的交付和新阶段测试均在 {turn_workspace}。'
            if mode == 'plugin':
                parent_task = phase_records[-1]['delivery']['review']
                prompt_text += f'\n原授权 SOURCE 为 {target}。最近验收通过的 TaskBridge 任务为 {parent_task}。'
        prompt_path.write_text(prompt_text + '\n', encoding='utf-8')
        if phase == 1 and total_phases > 1:
            (evidence / 'prompt.txt').write_bytes(prompt_path.read_bytes())
        phase_events = evidence / f'events-phase{phase}.jsonl'
        phase_final = evidence / f'final-phase{phase}.txt'
        cmd = [str(cli), 'exec']
        if phase == 1:
            cmd += ['-C', str(turn_workspace), '--color', 'never']
        else:
            cmd += ['resume']
        cmd += [*build_common_config_args(model, effort, mode, run_id), '--json', '-o', str(phase_final)]
        if phase == 1 and task in ('G1', 'G2'):
            cmd.append('--skip-git-repo-check')
        if phase > 1:
            cmd.append(session_id)
        cmd.append('-')

        if (run_dir / 'pause.json').exists():
            rc, stopped = 130, {'reason': 'paused'}
            break
        print(f'{now()} {task} phase {phase} session={session_id}', flush=True)
        cli_rc, elapsed = run_cli_turn(cmd, turn_workspace, env, prompt_path, phase_events,
                                       stderr_path, run_dir, run_id, append_stderr=phase > 1)
        raw = phase_events.read_bytes()
        with combined_path.open('ab') as combined:
            combined.write(raw)
        if phase_final.is_file():
            final_path.write_bytes(phase_final.read_bytes())
        info = parse_events_stream(raw, expected_source=target if mode == 'plugin' and task not in ('G1', 'G2') else None)
        session_id = session_id or info['sessionId']
        cli_error = info['error']
        elapsed_total += elapsed
        cumulative = native_usage(codex_home, session_id)
        if cumulative is not None:
            phase_usage = subtract_usage(cumulative, usage_total)
            usage_total, usage_source = cumulative, 'native-cumulative'
        elif usage_source != 'native-cumulative':
            phase_usage = subtract_usage(info['usage'], usage_total) if info['usage'] else None
            if info['usage'] is not None:
                usage_total, usage_source = info['usage'], 'cli-cumulative-fallback'
        else:
            phase_usage = None
        phase_record = {
            'phase': phase, 'exitCode': cli_rc, 'seconds': elapsed, 'usage': phase_usage,
            'usageSource': usage_source, 'error': cli_error, 'state': 'running',
        }
        phase_records.append(phase_record)

        if (run_dir / 'pause.json').exists():
            rc, stopped = 130, {'reason': 'paused'}
        elif info['blocked']:
            stopped = info['blocked']
            rc = 130 if stopped['reason'] == 'paused' else 75
        elif cli_rc != 0 or not session_id or cli_error:
            host_quota = cli_error and re.search(r'usage[ _-]limit|insufficient_quota|out of credits|quota_exceeded', cli_error, re.I)
            rc, stopped = (75, {'reason': 'host-quota'}) if host_quota else (cli_rc or 2, {'reason': 'cli-incomplete'})
        else:
            delivery = delivery_for(task, target, delivery, mode, info)
            if delivery is None:
                rc, stopped = 2, {'reason': 'delivery-unconfirmed'}
            elif phase < total_phases:
                digest = verify_stage(task, phase, delivery, evidence)
                if digest is None:
                    rc, stopped = 2, {'reason': 'previous-phase-verification-failed'}
            elif task not in ('G1', 'G2'):
                digest = snapshot(delivery)
            if (run_dir / 'pause.json').exists():
                rc, stopped = 130, {'reason': 'paused'}

        phase_record['state'] = stopped['reason'] if stopped else 'delivered'
        if stopped is None:
            verification_source = (info['accepted'] or {}).get('verificationSource')
            phase_record['delivery'] = {
                'path': str(delivery), 'snapshot': digest, 'review': (info['accepted'] or {}).get('taskId'),
                'verificationSource': verification_source,
            }
            if phase < total_phases:
                phase_record['delivery']['benchmarkVerification'] = f'phase{phase}.verify.json'
                if verification_source is None:
                    phase_record['delivery']['verificationSource'] = 'benchmark-grader'
        save(evidence / 'checkpoint.json', {'runId': run_id, 'sessionId': session_id, 'phases': phase_records})
        if stopped:
            break

    if (run_dir / 'pause.json').exists():
        rc, stopped = 130, {'reason': 'paused'}
    finished = {
        'runId': run_id, 'endAt': now(), 'exitCode': rc, 'seconds': round(elapsed_total, 3),
        'sessionId': session_id, 'usage': usage_total, 'usageSource': usage_source,
        'error': cli_error, 'stop': stopped, 'phases': phase_records,
        'phaseStates': {str(phase): next((p['state'] for p in phase_records if p['phase'] == phase), 'pending')
                        for phase in range(1, total_phases + 1)},
    }
    if stopped is None:
        finished['delivery'] = phase_records[-1]['delivery']
    else:
        finished['capability'] = None
    save(evidence / 'finished.json', finished)
    print(f'{now()} {task} CLI exit={rc} elapsed={elapsed_total:.1f}s session={session_id}', flush=True)
    return rc

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir', required=True)
    parser.add_argument('--fixtures', required=True)
    parser.add_argument('--mode', choices=('plugin', 'baseline'), default='plugin')
    parser.add_argument('--model', default=os.environ.get('TB_BENCHMARK_MODEL', 'gpt-6.2-sol'))
    parser.add_argument('--effort', default=os.environ.get('TB_BENCHMARK_EFFORT', 'xhigh'))
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('tasks', nargs='*')
    args = parser.parse_args()

    cli = Path(os.environ['TB_BENCHMARK_CODEX_CLI'])
    env_codex_home = os.environ.get('CODEX_HOME', '').strip()
    if env_codex_home:
        codex_home = Path(env_codex_home)
    elif os.name == 'nt' and Path(r'E:\Codex\Data\.codex').exists():
        codex_home = Path(r'E:\Codex\Data\.codex')
    else:
        codex_home = Path.home() / '.codex'
    tasks = args.tasks or list(ALL_TASKS)
    if args.resume and len(tasks) != 1:
        parser.error('Checkpoint resume requires exactly one case')
    for task in tasks:
        if task not in ALL_TASKS:
            raise SystemExit(f'Unsupported task: {task}. Expected one of {ALL_TASKS}')
        code = run_task(task, Path(args.run_dir).resolve(), Path(args.fixtures).resolve(),
                        args.mode, args.model, args.effort, cli, codex_home, resume=args.resume)
        if code != 0:
            sys.exit(code)


if __name__ == '__main__':
    main()
