"""Replay the interrupted M1 shape without a model session or a live provider."""

import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from run_state import load, prepare_resume, resumable_attempt, save, subtract_usage


spec = importlib.util.spec_from_file_location('driver', Path(__file__).with_name('run-codex.py'))
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)


def event(tool, reply):
    return {'type': 'item.completed', 'item': {'type': 'mcp_tool_call', 'server': 'dsh-delegate',
            'tool': tool, 'result': {'structured_content': reply}}}


class DeliveryContractTests(unittest.TestCase):
    def test_isolated_source_only(self):
        from run_state import confirmed_delivery
        task = {'taskId': 'a', 'sourcePath': str(Path.cwd()), 'isolation': 'isolated'}
        saved = {'accepted': True, 'state': 'saved', 'durable': True}
        reply = {'taskId': 'a', 'reviewPersistence': saved, 'promotion': {'applied': True}}
        self.assertEqual(confirmed_delivery(task, reply), 'promoted')
        for delta in ({'taskId': 'b'}, {'promotion': {}, 'sourceSync': {'applied': True}},
                      {'reviewPersistence': dict(saved, state='saving')},
                      {'reviewPersistence': dict(saved, durable=False)}, {'promotion': {'applied': False}}):
            self.assertIsNone(confirmed_delivery(task, {**reply, **delta}))
        self.assertIsNone(confirmed_delivery(dict(task, connectionId='local-mcp:antigravity'), reply))


class RunControlTests(unittest.TestCase):
    def test_completed_turn_clears_recovered_transport_error(self):
        rows = [{'type': 'thread.started', 'thread_id': 'test-session'},
                {'type': 'error', 'message': 'Reconnecting... 5/5 (request timed out)'}]
        def parse(records):
            return driver.parse_events_stream('\n'.join(map(json.dumps, records)).encode())
        self.assertIsNotNone(parse(rows)['error'])
        self.assertIsNone(parse([*rows, {'type': 'turn.completed'}])['error'])
        self.assertEqual(parse([*rows, {'type': 'turn.failed', 'error': {'message': 'terminal error'}}])['error'],
                         'terminal error')

    @unittest.skipUnless(os.name == 'nt', 'Windows job accounting and inherited Windows file handles')
    def test_completed_turn_reaps_lingering_child_and_preserves_exit_code(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            prompt = run / 'prompt.txt'
            prompt.write_text('test', encoding='utf-8')
            child_started = run / 'child-started'
            child_output = run / 'child-output'
            child_script = (
                "import pathlib, sys, time; pathlib.Path(sys.argv[1]).touch(); "
                "time.sleep(10); pathlib.Path(sys.argv[2]).touch()"
            )
            parent_script = (
                "import pathlib, subprocess, sys, time; "
                "subprocess.Popen([sys.executable, '-c', sys.argv[1], sys.argv[2], sys.argv[3]]); "
                "p=pathlib.Path(sys.argv[2]); "
                "exec('while not p.exists(): time.sleep(.01)'); sys.exit(7)"
            )
            rc, elapsed = driver.run_cli_turn(
                [sys.executable, '-c', parent_script, child_script, str(child_started), str(child_output)],
                run, os.environ, prompt, run / 'events.jsonl', run / 'stderr.txt', run, 'scope-test',
            )
            self.assertEqual(rc, 7)
            self.assertLess(elapsed, 9)
            self.assertTrue(child_started.exists())
            self.assertFalse(child_output.exists())
            self.assertFalse((run / 'active-process.json').exists())
            prompt.unlink()  # No inherited stdin handle remains open.

    def test_pause_stops_local_process_group(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            save(run / 'run.json', {'runId': 'scope-test', 'mode': 'baseline'})
            prompt = run / 'prompt.txt'
            prompt.write_text('test', encoding='utf-8')
            child_started = run / 'child-started'
            child_output = run / 'child-output'
            child_script = (
                "import pathlib, sys, time; pathlib.Path(sys.argv[1]).touch(); "
                "time.sleep(10); pathlib.Path(sys.argv[2]).touch()"
            )
            parent_script = (
                "import pathlib, subprocess, sys, time; "
                "subprocess.Popen([sys.executable, '-c', sys.argv[1], sys.argv[2], sys.argv[3]]); "
                "p=pathlib.Path(sys.argv[2]); "
                "exec('while not p.exists(): time.sleep(.01)'); "
                "pathlib.Path(sys.argv[4]).write_text('{\"requested\": true}'); time.sleep(10)"
            )
            rc, elapsed = driver.run_cli_turn(
                [sys.executable, '-c', parent_script, child_script, str(child_started), str(child_output),
                 str(run / 'pause.json')],
                run, os.environ, prompt, run / 'events.jsonl', run / 'stderr.txt', run, 'scope-test',
            )
            self.assertNotEqual(rc, 0)
            self.assertLess(elapsed, 9)
            self.assertTrue(child_started.exists())
            self.assertFalse(child_output.exists())
            self.assertFalse((run / 'active-process.json').exists())
            self.assertTrue(load(run / 'pause-receipt.json')['stopped'])

    def test_resume_requires_original_receipts_and_keeps_completed_phase(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            fixture = run / 'fixtures' / 'M1'
            fixture.mkdir(parents=True)
            evidence = run / 'evidence' / 'M1'
            evidence.mkdir(parents=True)
            manifest = {'runId': 'r', 'mode': 'plugin', 'model': 'stub', 'effort': 'high', 'candidateSha256': 'sha'}
            save(run / 'run.json', manifest)
            save(run / 'pause.json', {'runId': 'r', 'requested': True})
            save(run / 'pause-receipt.json', {'runId': 'r', 'stopped': True, 'pauseId': 'verified-pause'})
            save(evidence / 'started.json', {'task': 'M1', 'runId': 'r', 'model': 'stub', 'effort': 'high',
                'fixture': str(fixture), 'target': str(fixture), 'phases': [1, 2, 3]})
            stage = {'phase': 1, 'state': 'delivered', 'delivery': {'path': str(fixture),
                     'snapshot': 'accepted', 'review': 'task-1'}}
            save(evidence / 'checkpoint.json', {'runId': 'r', 'sessionId': 'native', 'phases': [stage]})
            save(evidence / 'finished.json', {'runId': 'r', 'sessionId': 'native', 'stop': {'reason': 'paused'}})
            save(evidence / 'phase1.verify.json', {'passed': True})
            def control(action, *_args):
                return ({'task': {'taskId': 'task-1', 'nativeStopped': True}} if action == 'status'
                        else {'resumed': True, 'pauseId': 'verified-pause'})
            with (patch('run_state.native_session_log', return_value=run / 'session.jsonl'),
                  patch('run_state.call_control', side_effect=control),
                  patch('run_state.snapshot', return_value='drifted')):
                with self.assertRaisesRegex(ValueError, 'drifted'):
                    prepare_resume(run, manifest, 'M1', run)
                self.assertTrue((run / 'pause.json').exists())
            with (patch('run_state.native_session_log', return_value=run / 'session.jsonl'),
                  patch('run_state.call_control', side_effect=control),
                  patch('run_state.snapshot', return_value='accepted')):
                marker = prepare_resume(run, manifest, 'M1', run)
            self.assertEqual(marker['nextPhase'], 2)
            self.assertEqual(marker['phases'], [stage])
            self.assertFalse((run / 'pause.json').exists())
            self.assertTrue((evidence / 'paused-attempts' / 'verified-pause' / 'finished.json').is_file())

    def test_gate_before_stage_three(self):
        for interrupted in ('provider-blocked', 'paused'):
            with self.subTest(interrupted=interrupted), tempfile.TemporaryDirectory() as directory:
                run = Path(directory)
                fixture = run / 'fixtures' / 'M1'
                fixture.mkdir(parents=True)
                save(run / 'run.json', {'runId': 'test-id', 'mode': 'plugin'})
                turns = []

                def fake_turn(cmd, cwd, env, prompt, events, stderr, run_dir, run_id, **options):
                    turns.append(cmd)
                    rows = [{'type': 'thread.started', 'thread_id': 'test-session'}]
                    rows.append(event('delegate_submit', {'task': {'taskId': 'task-m1',
                        'sourcePath': str(fixture), 'executionWorkspacePath': str(fixture)}}))
                    rows.append(event('delegate_review', {'taskId': 'task-m1',
                        'reviewPersistence': {'state': 'saved', 'accepted': True, 'durable': True}}))
                    if len(turns) == 2:
                        if interrupted == 'paused':
                            save(run / 'pause.json', {'runId': 'test-id', 'requested': True})
                        else:
                            rows[-1] = event('delegate_wait', {'task': {'taskId': 'task-m1', 'state': 'failed',
                                'error': {'code': 'JOB_EXECUTION_FAILED', 'details': {'providerFailure': {'kind': 'quota'}}}}})
                    events.write_text('\n'.join(map(json.dumps, rows)), encoding='utf-8')
                    return 0, 0.1

                with (patch.object(driver, 'run_cli_turn', side_effect=fake_turn),
                      patch.object(driver, 'fetch_prompt', return_value={'targetPath': str(fixture), 'phases': 3, 'prompt': 'test'}),
                      patch.object(driver, 'prepare_fixture'),
                      patch.object(driver, 'verify_stage', return_value='pinned'),
                      patch.object(driver, 'snapshot', return_value='pinned'),
                      patch.object(driver.subprocess, 'check_output', return_value=b'{}'),
                      patch.object(driver.subprocess, 'check_call') as stage):
                    rc = driver.run_task('M1', run, run / 'fixtures', 'plugin', 'stub', 'high', 'stub', run)
                self.assertEqual(rc, 75 if interrupted == 'provider-blocked' else 130)
                self.assertEqual(len(turns), 2)
                self.assertIn('--color', turns[0])
                self.assertNotIn('--color', turns[1])
                self.assertEqual(stage.call_count, 1)
                self.assertIn('2', stage.call_args.args[0])
                checkpoint = load(run / 'evidence/M1/checkpoint.json')
                delivery = checkpoint['phases'][0]['delivery']
                self.assertEqual(delivery['verificationSource'], 'benchmark-grader')
                self.assertEqual(delivery['benchmarkVerification'], 'phase1.verify.json')
                self.assertEqual(delivery['snapshot'], 'pinned')
                finish = load(run / 'evidence/M1/finished.json')
                self.assertEqual(finish['phaseStates'], {'1': 'delivered', '2': interrupted, '3': 'pending'})
                self.assertIsNone(finish['capability'])

    def test_resume_argument_rejection_is_retryable_only_before_a_turn(self):
        with tempfile.TemporaryDirectory() as directory:
            evidence = Path(directory)
            finish = {'stop': {'reason': 'cli-incomplete'}, 'phases': [{'phase': 2, 'exitCode': 2}]}
            events = evidence / 'events-phase2.jsonl'
            events.touch()
            stderr = evidence / 'stderr.txt'
            stderr.write_text("error: unexpected argument '--color' found\n\nUsage: codex exec resume [OPTIONS]\n")
            self.assertTrue(resumable_attempt(finish, evidence))
            events.write_text('{"type": "thread.started"}\n')
            self.assertFalse(resumable_attempt(finish, evidence))
            events.write_text('')
            stderr.write_text('error: runtime unavailable\n')
            self.assertFalse(resumable_attempt(finish, evidence))

    def test_benchmark_driver_never_writes_host_verification_permits_or_injects_plan_prompt(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            home = run / 'dsh-home'
            fixture = run / 'fixtures' / 'M1' / 'tsumiki-kanban'
            fixture.mkdir(parents=True)
            run_id = '1' * 32
            save(run / 'run.json', {'runId': run_id, 'verificationMode': 'operator-approved-host'})
            permit_dir = home / 'data' / 'dsh-delegate' / 'benchmark-verification'
            seen_prompts = []

            def turn(cmd, cwd, env, prompt, events, stderr, run_dir, run_id, **options):
                self.assertFalse(permit_dir.exists())
                seen_prompts.append(prompt.read_text(encoding='utf-8').strip())
                job = {'taskId': 'task-1', 'sourcePath': str(fixture), 'executionWorkspacePath': str(fixture)}
                rows = [{'type': 'thread.started', 'thread_id': 'test-session'},
                        event('delegate_submit', {'task': job}),
                        event('delegate_review', {'taskId': 'task-1',
                            'reviewPersistence': {'state': 'saved', 'accepted': True, 'durable': True}})]
                events.write_text('\n'.join(map(json.dumps, rows)), encoding='utf-8')
                return 0, 0.1

            with (patch.dict(os.environ, {'DSH_HOME': str(home)}),
                  patch.object(driver, 'run_cli_turn', side_effect=turn),
                  patch.object(driver, 'fetch_prompt', return_value={'targetPath': str(fixture), 'phases': 1, 'prompt': 'plain prompt'}),
                  patch.object(driver, 'prepare_fixture'), patch.object(driver, 'snapshot', return_value='pinned'),
                  patch.object(driver.subprocess, 'check_output', return_value=b'{}')):
                rc = driver.run_task('M1', run, run / 'fixtures', 'plugin', 'stub', 'high', 'stub', run)
            self.assertEqual(rc, 0)
            self.assertEqual(seen_prompts, ['plain prompt'])
            self.assertFalse(permit_dir.exists())

    def test_native_counter_survives_missing_turn_completed(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            folder = home / 'sessions' / '2026' / '12' / '01'
            folder.mkdir(parents=True)
            log = folder / 'rollout-1-test-session.jsonl'
            observed = (1026939, 4907150, 6358382)
            previous = None
            deltas = []
            for value in observed:
                totals = {'input_tokens': value - 10, 'cached_input_tokens': value // 2, 'output_tokens': 10}
                row = {'type': 'event_msg', 'payload': {'type': 'token_count', 'info': {'total_token_usage': totals}}}
                with log.open('a', encoding='utf-8') as stream:
                    stream.write(json.dumps(row) + '\n')
                current = driver.native_usage(home, 'test-session')
                delta = subtract_usage(current, previous)
                deltas.append(delta['input_tokens'] + delta['output_tokens'])
                previous = current
            self.assertEqual(deltas, [1026939, 3880211, 1451232])
            self.assertEqual(sum(deltas), 6358382)

    def test_provider_blocked_recovery_vs_pause_and_subsequent_blocks(self):
        def parse(records, expected_source=None):
            return driver.parse_events_stream(
                '\n'.join(map(json.dumps, records)).encode('utf-8'),
                expected_source=expected_source,
            )

        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory) / 'tsumiki-kanban'
            other_repo = Path(directory) / 'other-repo'
            repo.mkdir()
            other_repo.mkdir()

            def submit_row(task_id, source=repo):
                return event('delegate_submit', {'task': {
                    'taskId': task_id,
                    'sourcePath': str(source),
                    'executionWorkspacePath': str(source),
                }})

            def provider_503(task_id):
                return event('delegate_wait', {'task': {
                    'taskId': task_id,
                    'state': 'failed',
                    'error': {
                        'code': 'JOB_PROVIDER_BLOCKED',
                        'details': {'providerFailure': {'kind': 'pool-unavailable', 'httpStatus': 503}},
                    },
                }})

            def accepted_review(task_id, durable=True):
                return event('delegate_review', {
                    'taskId': task_id,
                    'reviewPersistence': {'state': 'saved', 'accepted': True, 'durable': durable},
                })

            # 1) Old 503 superseded by later valid durable accepted delivery -> clears stale block
            recovered = parse([
                {'type': 'thread.started', 'thread_id': 'sess-1'},
                submit_row('task-1'),
                provider_503('task-1'),
                submit_row('task-2'),
                accepted_review('task-2', durable=True),
                event('delegate_result', {'task': {
                    'taskId': 'task-1',
                    'state': 'failed',
                    'error': {'code': 'JOB_PROVIDER_BLOCKED', 'details': {'providerFailure': {'kind': 'pool-unavailable'}}},
                }}),
            ], expected_source=repo)
            self.assertIsNone(recovered['blocked'])
            self.assertEqual(recovered['accepted']['taskId'], 'task-2')

            # 2) Explicit pause STILL wins over subsequent accepted delivery
            paused = parse([
                {'type': 'thread.started', 'thread_id': 'sess-2'},
                submit_row('task-1'),
                event('delegate_wait', {'task': {'taskId': 'task-1', 'error': {'code': 'JOB_RUN_PAUSED'}}}),
                submit_row('task-2'),
                accepted_review('task-2', durable=True),
            ], expected_source=repo)
            self.assertEqual(paused['blocked']['reason'], 'paused')

            # 3) New 503 occurring AFTER durable acceptance is preserved
            blocked_after = parse([
                {'type': 'thread.started', 'thread_id': 'sess-3'},
                submit_row('task-1'),
                provider_503('task-1'),
                submit_row('task-2'),
                accepted_review('task-2', durable=True),
                submit_row('task-3'),
                provider_503('task-3'),
            ], expected_source=repo)
            self.assertEqual(blocked_after['blocked']['reason'], 'provider-blocked')
            self.assertEqual(blocked_after['blocked']['taskId'], 'task-3')
            self.assertIsNone(blocked_after['accepted'])

            # 4) Unrelated task receipt (prior task, wrong source, or non-durable) must NOT clear 503
            unrelated_task = parse([
                {'type': 'thread.started', 'thread_id': 'sess-4'},
                submit_row('task-1'),
                provider_503('task-1'),
                accepted_review('task-old', durable=True),
            ], expected_source=repo)
            self.assertEqual(unrelated_task['blocked']['reason'], 'provider-blocked')

            wrong_source = parse([
                {'type': 'thread.started', 'thread_id': 'sess-5'},
                submit_row('task-1', source=repo),
                provider_503('task-1'),
                submit_row('task-2', source=other_repo),
                accepted_review('task-2', durable=True),
            ], expected_source=repo)
            self.assertEqual(wrong_source['blocked']['reason'], 'provider-blocked')

            non_durable = parse([
                {'type': 'thread.started', 'thread_id': 'sess-6'},
                submit_row('task-1'),
                provider_503('task-1'),
                submit_row('task-2'),
                accepted_review('task-2', durable=False),
            ], expected_source=repo)
            self.assertEqual(non_durable['blocked']['reason'], 'provider-blocked')

    @unittest.skipUnless(os.name == 'nt', 'Windows fixture ACL preparation runs on Windows only')
    def test_standard_windows_plugin_prepares_new_fixture_without_host_verification(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            fixture_root = run / 'fixtures'
            fixture_dir = fixture_root / 'M1'
            target = fixture_dir / 'tsumiki-kanban'
            target.mkdir(parents=True)
            save(run / 'run.json', {'runId': '2' * 32, 'mode': 'plugin'})

            def fake_turn(cmd, cwd, env, prompt, events, stderr, run_dir, run_id, **options):
                job = {'taskId': 'task-1', 'sourcePath': str(target), 'executionWorkspacePath': str(target)}
                rows = [
                    {'type': 'thread.started', 'thread_id': 'std-session'},
                    event('delegate_submit', {'task': job}),
                    event('delegate_review', {'taskId': 'task-1', 'reviewPersistence': {'state': 'saved', 'accepted': True, 'durable': True}}),
                ]
                events.write_text('\n'.join(map(json.dumps, rows)), encoding='utf-8')
                return 0, 0.1

            with (patch.object(driver, 'run_cli_turn', side_effect=fake_turn),
                  patch.object(driver, 'fetch_prompt', return_value={'targetPath': str(target), 'phases': 1, 'prompt': 'test'}),
                  patch.object(driver, 'prepare_fixture') as prep,
                  patch.object(driver, 'snapshot', return_value='pinned'),
                  patch.object(driver.subprocess, 'check_output', return_value=b'{}')):
                rc = driver.run_task('M1', run, fixture_root, 'plugin', 'stub', 'high', 'stub', run)
            self.assertEqual(rc, 0)
            prep.assert_called_once_with('M1', fixture_dir, target.resolve())

            # Guardrail: prepare_fixture rejects any directory other than the newly created benchmark checkout
            import windows_verification
            with self.assertRaises(ValueError):
                windows_verification.prepare_fixture('M1', fixture_dir, run)


if __name__ == '__main__':
    unittest.main()
