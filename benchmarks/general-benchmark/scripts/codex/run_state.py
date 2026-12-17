"""Persistent run facts shared by the Codex driver, evaluator and pause entry point."""

import hashlib
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from uuid import uuid4
from tarfile import open as open_tar


USAGE_KEYS = ('input_tokens', 'cached_input_tokens', 'output_tokens')
DSH_HOME = Path(os.environ.get('DSH_HOME', '').strip() or (Path.home() / '.dsh'))
DESKTOP_PACKAGE_DIR = DSH_HOME / 'profiles/desktop/node_modules/dsh-taskbridge'
REPO_CONTROL = Path(__file__).resolve().parents[4] / 'bin/dsh-delegate-control.js'
CONTROL = (DESKTOP_PACKAGE_DIR / 'bin/dsh-delegate-control.js') if (DESKTOP_PACKAGE_DIR / 'bin/dsh-delegate-control.js').exists() else REPO_CONTROL


@contextmanager
def exclusive_run(run_dir):
    """The OS releases the writer lock even if the driver crashes."""
    run_dir.mkdir(parents=True, exist_ok=True)
    with (run_dir / '.driver.lock').open('a+b') as lock:
        lock.seek(0)
        if os.name == 'nt':
            import msvcrt
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as error:
                raise RuntimeError(f'Another driver owns {run_dir}') from error
        else:
            import fcntl
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                raise RuntimeError(f'Another driver owns {run_dir}') from error
        yield


def installed_candidate_sha(package):
    package = Path(package).resolve(strict=True)
    installed = Path(os.environ.get('TB_BENCHMARK_INSTALLED_PACKAGE', str(DESKTOP_PACKAGE_DIR)))
    with open_tar(package, 'r:gz') as tgz:
        catalog = sorted(member.name for member in tgz.getmembers() if member.isfile()
                         and member.name.startswith(('package/src/', 'package/bin/', 'package/integrations/targets/')))
        if 'package/src/index.js' not in catalog or 'package/bin/dsh-delegate-mcp.js' not in catalog:
            raise ValueError('Candidate archive lacks the package runtime entries')
        for member in catalog:
            relative = Path(member).relative_to('package')
            if '..' in relative.parts:
                raise ValueError('Invalid path in candidate archive')
            with tgz.extractfile(member) as archived, (installed / relative).open('rb') as local:
                if hashlib.file_digest(archived, 'sha256').digest() != hashlib.file_digest(local, 'sha256').digest():
                    raise ValueError(f'Installed candidate differs from the archive at {relative}')
    with package.open('rb') as artifact:
        return hashlib.file_digest(artifact, 'sha256').hexdigest()


def save(path, data):
    path = Path(path)
    temp = path.with_name(f'.{path.name}.{uuid4().hex}.tmp')
    try:
        with temp.open('x', encoding='utf-8') as out:
            json.dump(data, out, ensure_ascii=False, indent=2)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def load(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def subtract_usage(current, previous):
    if current is None:
        return None
    delta = {key: current[key] - (previous or {}).get(key, 0) for key in USAGE_KEYS}
    if min(delta.values()) < 0:
        raise ValueError('Native cumulative usage went backwards')
    return delta


def native_session_log(codex_home, session_id):
    if not session_id or not re.fullmatch(r'[\w-]{1,128}', session_id):
        return None
    logs = list((codex_home / 'sessions').glob(f'*/*/*/rollout-*-{session_id}.jsonl'))
    return logs[0] if len(logs) == 1 else None


def native_usage(codex_home, session_id):
    path = native_session_log(codex_home, session_id)
    if path is None:
        return None
    latest = None
    with path.open(encoding='utf-8', errors='replace') as log:
        for line in log:
            if 'total_token_usage' not in line:
                continue
            try:
                payload = json.loads(line).get('payload') or {}
            except ValueError:
                continue
            if payload.get('type') != 'token_count':
                continue
            usage = (payload.get('info') or {}).get('total_token_usage')
            if isinstance(usage, dict) and all(isinstance(usage.get(k), int) and usage[k] >= 0 for k in USAGE_KEYS):
                latest = {key: usage[key] for key in USAGE_KEYS}
    return latest


def snapshot(path):
    """Pin Git HEAD, the index and bytes of tracked/non-ignored paths."""
    root = Path(path).resolve(strict=True)
    def git(*args):
        return subprocess.check_output(['git', '-C', str(root), *args])

    actual = Path(git('rev-parse', '--show-toplevel').decode().strip()).resolve()
    if actual != root:
        raise ValueError(f'Delivery is not a Git root: {root}')
    digest = hashlib.sha256()
    for metadata in (git('rev-parse', 'HEAD'), git('ls-files', '--stage', '-z')):
        digest.update(hashlib.sha256(metadata).digest())
    names = git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split(b'\0')
    for name in sorted(set(names) - {b''}):
        file = root / os.fsdecode(name)
        digest.update(hashlib.sha256(name).digest())
        try:
            file_stat = file.lstat()
        except FileNotFoundError:
            digest.update(b'missing')
            continue
        if file.parent.resolve() != file.parent or not file.is_relative_to(root):
            raise ValueError(f'Delivery contains a redirected path: {file}')
        digest.update(str(stat.S_IMODE(file_stat.st_mode)).encode())
        if stat.S_ISLNK(file_stat.st_mode):
            digest.update(hashlib.sha256(os.fsencode(os.readlink(file))).digest())
        elif stat.S_ISREG(file_stat.st_mode):
            with file.open('rb') as stream:
                digest.update(hashlib.file_digest(stream, 'sha256').digest())
        else:
            raise ValueError(f'Unsupported delivery entry: {file}')
    return digest.hexdigest()


def request_pause(run_dir, run_id):
    """Signal the local scheduler before using the authenticated execution control entry point."""
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', run_id):
        raise ValueError('Invalid run ID')
    pause_file = run_dir / 'pause.json'
    save(pause_file, {'runId': run_id, 'requested': True})
    if load(run_dir / 'run.json').get('mode') == 'baseline':
        receipt = {'ok': True, 'stopped': True, 'runId': run_id, 'tasks': []}
        save(run_dir / 'pause-receipt.json', receipt)
        return receipt
    receipt = call_control('pause-run', run_id)
    receipt_path = run_dir / 'pause-receipt.json'
    if not receipt.get('stopped') and receipt_path.exists():
        prior = load(receipt_path)
        if prior.get('runId') == run_id and prior.get('stopped') is True:
            return prior
    save(receipt_path, receipt)
    return receipt


def call_control(*args):
    command = ['node', os.environ.get('TB_BENCHMARK_CONTROL', str(CONTROL)), *args]
    try:
        result = subprocess.run(command, capture_output=True, encoding='utf-8', timeout=20, check=False)
        receipt = json.loads(result.stdout or result.stderr)
        receipt['controlExitCode'] = result.returncode
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        receipt = {'ok': False, 'stopped': False, 'error': str(error)}
    return receipt


def resumable_attempt(finish, evidence):
    reason = (finish.get('stop') or {}).get('reason')
    if reason == 'paused':
        return True
    if reason != 'cli-incomplete' or not finish.get('phases'):
        return False
    last = finish['phases'][-1]
    phase = last.get('phase')
    if phase not in (2, 3) or last.get('exitCode') != 2:
        return False
    # A resume argument parse error never opened a turn. An empty event log alone
    # is insufficient because a launched CLI can also lose its output stream.
    try:
        if (evidence / f'events-phase{phase}.jsonl').stat().st_size != 0:
            return False
        stderr = (evidence / 'stderr.txt').read_text(encoding='utf-8', errors='replace')[-4096:]
    except OSError:
        return False
    return re.search(r"(?m)^error: unexpected argument '[^'\n]+' found\n[\s\S]*?^Usage: codex exec resume\b", stderr) is not None


def prepare_resume(run_dir, manifest, task, codex_home):
    """Resume only a paused case whose latest accepted stage and native stop can be checked."""
    if manifest['mode'] != 'plugin' or not manifest.get('candidateSha256'):
        raise ValueError('Checkpoint resume requires the original installed candidate archive')
    pause_file = run_dir / 'pause.json'
    if not pause_file.exists() or (run_dir / 'active-process.json').exists():
        raise ValueError('Resume requires a paused run and confirmed exit of its local CLI process group')
    run_id = manifest['runId']
    pause_receipt = run_dir / 'pause-receipt.json'
    pause = load(pause_receipt) if pause_receipt.exists() else {}
    if pause.get('runId') != run_id or pause.get('stopped') is not True or not pause.get('pauseId'):
        pause = request_pause(run_dir, run_id)
    if pause.get('runId') != run_id or pause.get('stopped') is not True or not pause.get('pauseId'):
        raise ValueError('No confirmed native worker stop for this run')
    evidence = run_dir / 'evidence' / task
    started = load(evidence / 'started.json')
    checkpoint = load(evidence / 'checkpoint.json')
    finish = load(evidence / 'finished.json')
    if any(item.get('runId') != run_id for item in (started, checkpoint, finish)) or not resumable_attempt(finish, evidence):
        raise ValueError('The checkpoint requires a paused attempt or a confirmed resume-argument rejection')
    if (started.get('task'), started.get('model'), started.get('effort')) != (task, manifest['model'], manifest['effort']):
        raise ValueError('The checkpoint was produced for another case or model')
    fixture = (run_dir / 'fixtures' / task).resolve(strict=True)
    source = Path(started['target']).resolve(strict=True)
    if Path(started['fixture']).resolve(strict=True) != fixture or not source.is_relative_to(fixture):
        raise ValueError('The original SOURCE and fixture could not be confirmed')
    session = checkpoint.get('sessionId')
    if not session or session != finish.get('sessionId') or native_session_log(codex_home, session) is None:
        raise ValueError('The original native Codex session is unavailable')
    stages = [row for row in checkpoint['phases'] if row['state'] == 'delivered']
    if not stages or [row['phase'] for row in stages] != list(range(1, len(stages) + 1)) or len(stages) >= len(started['phases']):
        raise ValueError('No complete accepted stage followed by a pending stage is available')
    last = stages[-1]
    proof = load(evidence / f'phase{last["phase"]}.verify.json')
    delivery = last['delivery']
    if proof.get('passed') is not True or not delivery.get('review') or not delivery.get('snapshot'):
        raise ValueError('The last completed stage has no verified delivery receipt')
    next_phase = last['phase'] + 1
    prepared = evidence / f'phase{next_phase}.prepared.json'
    expected = delivery['snapshot']
    if prepared.exists():
        stage = load(prepared)
        if stage.get('runId') != run_id or stage.get('path') != delivery['path'] or stage.get('before') != expected:
            raise ValueError('The prepared stage does not match the accepted delivery')
        expected = stage['after']
    if snapshot(delivery['path']) != expected:
        raise ValueError('The original delivery has drifted since its checkpoint')
    review = call_control('status', delivery['review'])
    if (review.get('task') or {}).get('taskId') != delivery['review'] or (review.get('task') or {}).get('nativeStopped') is not True:
        raise ValueError('TaskBridge could not confirm the last reviewed task and its native stop')
    history = evidence / 'paused-attempts' / pause['pauseId']
    history.mkdir(parents=True, exist_ok=True)
    for name, document in (('pause.json', load(pause_file)), ('pause-receipt.json', pause),
                           ('checkpoint.json', checkpoint), ('finished.json', finish)):
        save(history / name, document)
    marker = {'runId': run_id, 'pauseId': pause['pauseId'], 'task': task, 'nextPhase': next_phase,
              'sessionId': session, 'workspaceDigest': expected, 'phases': stages,
              'previousStopReason': finish['stop']['reason']}
    save(evidence / 'resume.json', marker)
    result = call_control('resume-run', run_id, pause['pauseId'])
    if result.get('resumed') is not True or result.get('pauseId') != pause['pauseId']:
        raise ValueError('TaskBridge did not reopen this pause')
    (run_dir / 'pause-receipt.json').unlink()
    pause_file.unlink()
    return marker


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description='Pause one TaskBridge benchmark run')
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('run_dir', type=Path, nargs='?')
    action.add_argument('--snapshot', type=Path)
    action.add_argument('--candidate-sha256', type=Path)
    args = parser.parse_args()
    if args.snapshot is not None:
        print(snapshot(args.snapshot))
        raise SystemExit(0)
    if args.candidate_sha256 is not None:
        print(installed_candidate_sha(args.candidate_sha256))
        raise SystemExit(0)
    manifest = load(args.run_dir / 'run.json')
    result = request_pause(args.run_dir, manifest['runId'])
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(0 if result.get('stopped') else 1)


def confirmed_delivery(task, reply):
    """Return the receipt kind, or None for an unconfirmed or mismatched handoff."""
    job = reply.get('task') or {}
    review = reply.get('reviewPersistence') or job.get('reviewPersistence') or {}
    if (reply.get('ok') is False or review.get('state') != 'saved'
            or review.get('accepted') is not True or review.get('durable') is not True):
        return None
    ids = {v for v in (reply.get('taskId'), job.get('taskId'), task.get('taskId')) if v}
    if len(ids) != 1 or task.get('connectionId') not in (None, 'local-mcp'):
        return None
    mode = task.get('isolation')
    src, cwd = task.get('sourcePath'), task.get('executionWorkspacePath')
    if not src or not Path(src).is_absolute():
        return None
    promotion = reply.get('promotion') or job.get('promotion') or {}
    if mode == 'isolated' or promotion:
        return 'promoted' if mode in (None, 'isolated') and promotion.get('applied') is True else None
    if mode in (None, 'shared') and cwd and Path(cwd).resolve() == Path(src).resolve():
        return 'shared'
    if mode in (None, 'worktree') and (reply.get('sourceSync') or {}).get('applied') is True:
        return 'legacy-sync'
    return None
