"""Live MCP preflight check for Codex CLI -> dsh-delegate before starting a benchmark run."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from run_state import installed_candidate_sha, save


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir', required=True, help='Run directory under runs/codex/<gen>')
    parser.add_argument('--model', default=os.environ.get('TB_BENCHMARK_MODEL', 'gpt-6.2-sol'))
    parser.add_argument('--effort', default=os.environ.get('TB_BENCHMARK_EFFORT', 'xhigh'))
    parser.add_argument('--candidate')
    args = parser.parse_args()
    candidate_sha = installed_candidate_sha(args.candidate) if args.candidate else None

    cli = os.environ.get('TB_BENCHMARK_CODEX_CLI')
    if not cli or not Path(cli).is_file():
        raise SystemExit(f'TB_BENCHMARK_CODEX_CLI not found: {cli}')

    run = Path(args.run_dir).resolve()
    probe = run / 'preflight' / 'live'
    probe.mkdir(parents=True, exist_ok=True)
    event_log = probe / 'events.jsonl'
    error_log = probe / 'stderr.txt'

    prompt = 'Call the dsh-delegate MCP delegate_status tool exactly once. Report whether delegation is authorized.'
    cmd = [
        cli, 'exec',
        '-C', str(probe),
        '--dangerously-bypass-approvals-and-sandbox',
        '-m', args.model,
        '-c', f'model_reasoning_effort="{args.effort}"',
        '-c', 'mcp_servers.cua_repl.enabled=false',
        '-c', 'mcp_servers.node_repl.enabled=false',
        '--ephemeral', '--skip-git-repo-check', '--color', 'never', '--json', '-',
    ]
    with event_log.open('wb') as out, error_log.open('wb') as err:
        res = subprocess.run(cmd, input=prompt.encode('utf-8'), stdout=out, stderr=err, cwd=probe, timeout=180)

    observed = []
    for line in event_log.read_text(encoding='utf-8', errors='replace').splitlines():
        try:
            observed.append(json.loads(line))
        except json.JSONDecodeError:
            continue

    thread_started = next((e.get('thread_id') for e in observed if e.get('type') == 'thread.started'), None)
    turn_completed = any(e.get('type') == 'turn.completed' for e in observed)
    turn_failed = next((e.get('error') for e in observed if e.get('type') == 'turn.failed'), None)

    authorized = None
    route = None
    for event in observed:
        item = event.get('item') or {}
        if (event.get('type'), item.get('type'), item.get('server'), item.get('tool')) != (
            'item.completed', 'mcp_tool_call', 'dsh-delegate', 'delegate_status',
        ):
            continue
        result = item.get('result') or {}
        status = result.get('structured_content')
        if status is None:
            content = result.get('content') or []
            if content and content[0].get('type') == 'text':
                try:
                    status = json.loads(content[0]['text'])
                except json.JSONDecodeError:
                    status = None
        if isinstance(status, dict):
            authorized = bool(status.get('ok') and (status.get('delegation') or {}).get('authorized'))
            route = status.get('workerRoute')

    summary = {
        'exitCode': res.returncode,
        'threadId': thread_started,
        'turnCompleted': turn_completed,
        'turnFailed': turn_failed,
        'dshDelegateAuthorized': authorized,
        'workerRoute': route,
        'workerRouteHealthy': False if route and route.get('state') in ('blocked', 'probe-running') else None,
        'candidateSha256': candidate_sha,
    }
    save(probe / 'status.json', summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    if res.returncode != 0 or not thread_started or not turn_completed or not authorized or summary['workerRouteHealthy'] is False:
        err_text = error_log.read_text(encoding='utf-8', errors='replace')[-2000:]
        if err_text.strip():
            print('---STDERR---', file=sys.stderr)
            print(err_text, file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
