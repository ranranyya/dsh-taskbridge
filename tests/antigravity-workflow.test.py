"""Offline contract checks for the installed Antigravity workflow entry point."""

import ast
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock


WORKFLOW = (
    Path(__file__).resolve().parents[1]
    / "integrations/targets/antigravity/workflows/taskbridge-review.py"
)


def load_workflow_module():
    tree = ast.parse(WORKFLOW.read_text(encoding="utf-8"), filename=str(WORKFLOW))
    entrypoint = ast.Module(body=[tree.body.pop()], type_ignores=[])
    scope = {}
    exec(compile(tree, str(WORKFLOW), "exec"), scope)
    return scope, entrypoint


class WorkflowTest(unittest.IsolatedAsyncioTestCase):
    async def run_workflow(self, replies, *, extra_args=None, review_agent=None):
        scope, entrypoint = load_workflow_module()
        resolved_replies = replies(scope) if callable(replies) else replies
        call = AsyncMock(side_effect=resolved_replies)
        review = review_agent if review_agent is not None else AsyncMock(return_value={"verdict": "pass", "findings": []})
        logs = []
        scope.update({
            "args": {"runId": "run-1", "mcpConfig": "unused", **(extra_args or {})},
            "agent": review,
            "log": logs.append,
            "CONVERSATION_ID": "parent-conversation",
            "STEP_INDEX": 12,
            "managed_client": lambda _: call,
        })
        code = compile(entrypoint, str(WORKFLOW), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        await eval(code, scope)
        self.assertEqual(len(logs), 1)
        return json.loads(logs[0]), review, call

    async def test_interactive_events_keep_the_payload_and_decision_details(self):
        events = {
            "permission": {
                "permission": {"requestId": "request-1", "fingerprint": "fingerprint-1", "command": "node --test"},
                "permissionDecidable": True,
            },
            "question": {
                "question": {"questionId": "question-1", "prompt": "Choose a check"},
                "questionAnswerable": True,
                "grantsAccess": False,
            },
            "attention": {
                "failure": {"eventId": "failure-1"},
                "failureAck": {"eventId": "failure-1", "status": "pending"},
                "checkpoint": {"sequence": 3},
                "progress": {"sequence": 4},
                "truncation": {"fields": ["task"]},
            },
        }
        for reason, payload in events.items():
            with self.subTest(reason=reason):
                event = {"reason": reason, "runId": "run-1", "taskId": "task-1", **payload}
                receipt, review, call = await self.run_workflow([
                    {"reason": "wait-limit"}, {**event, "task": {"verbose": True}},
                ])
                self.assertEqual(receipt, {
                    **event, "flashTelemetry": {"traceId": "parent-conversation:12", "reviewCount": 0},
                })
                review.assert_not_awaited()
                self.assertEqual(call.await_count, 2)

    async def test_prereview_requests_research_agent_and_records_the_trace(self):
        event = {"reason": "needs-prereview", "prereview": {"eventId": "review-1"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        material = {**binding, "baseHead": "base-1", "patch": "small diff", "checks": []}
        ready = {"reason": "ready", "runId": "run-1"}
        receipt, review, call = await self.run_workflow([event, material, {"saved": True}, ready])
        review.assert_awaited_once()
        self.assertEqual(review.await_args.kwargs["type_name"], "research")
        self.assertEqual(review.await_args.kwargs["model"], "flash")
        prompt = review.await_args.args[0]
        self.assertTrue(prompt.startswith("[TaskBridge Flash trace parent-conversation:12]\n"))
        self.assertIn("structured finish response", prompt)
        self.assertEqual(receipt, {
            **ready, "flashTelemetry": {"traceId": "parent-conversation:12", "reviewCount": 1},
        })
        self.assertEqual(call.await_args_list[2].kwargs["payload"], {**binding, "verdict": "pass", "findings": []})
        self.assertEqual(call.await_args_list[1].kwargs["timeout"], 55)
        self.assertEqual(call.await_args_list[2].kwargs["timeout"], 55)

    async def test_withheld_material_bypasses_the_agent(self):
        event = {"reason": "needs-prereview", "prereview": {"eventId": "review-1"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        receipt, review, call = await self.run_workflow([
            event, {**binding, "withheld": True}, {"saved": True}, {"reason": "ready"},
        ])
        review.assert_not_awaited()
        self.assertEqual(receipt["flashTelemetry"]["reviewCount"], 0)
        self.assertEqual(call.await_args_list[2].kwargs["payload"]["verdict"], "needs-host")

    async def test_legacy_pre_gate_degrades_safely_without_submitting_blocking_needs_host(self):
        event = {"reason": "needs-prereview", "runId": "run-1", "taskId": "task-1", "prereview": {"eventId": "review-1", "kind": "pre"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        receipt, review, call = await self.run_workflow([
            event, {**binding, "truncated": True},
        ])
        review.assert_not_awaited()
        self.assertEqual(call.await_count, 2)
        self.assertEqual(receipt["reason"], "needs-prereview")
        self.assertEqual(receipt["degraded"], True)
        self.assertEqual(receipt["degradeReason"], "material-truncated")

    async def test_host_takeover_supported_submits_needs_host_and_records_skip_and_trace(self):
        event = {"reason": "needs-prereview", "runId": "run-1", "taskId": "task-1", "prereview": {"eventId": "review-1", "kind": "pre"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        material = {**binding, "truncated": True, "hostTakeoverSupported": True, "prereviewInputMaxBytes": 32768}
        takeover = {"reason": "needs-host-prereview", "runId": "run-1", "taskId": "task-1"}
        receipt, review, call = await self.run_workflow([event, material, {"saved": True}, takeover])
        review.assert_not_awaited()
        sent = call.await_args_list[2].kwargs["payload"]
        self.assertEqual(sent["verdict"], "needs-host")
        self.assertEqual(sent["invoked"], False)
        self.assertEqual(sent["skipReason"], "material-truncated")
        self.assertEqual(sent["trace"], {"traceId": "parent-conversation:12", "reviewCount": 0})
        self.assertEqual(receipt["reason"], "needs-host-prereview")

    async def test_compact_utf8_encoding_and_payload_budget_guard(self):
        scope, _ = load_workflow_module()
        six_cn = {
            "eventId": "e" * 36, "candidate": "a" * 64, "nodeId": "plan-1", "taskId": "task-1", "key": "k" * 36,
            "verdict": "changes-requested",
            "findings": [
                {"location": "中" * 160, "condition": "条" * 300, "check": "验" * 220}
                for _ in range(6)
            ],
        }
        encoded = scope["encode_compact_utf8_json"](six_cn)
        self.assertNotIn(b"\\u", encoded)
        self.assertLessEqual(len(encoded), 32768)

        # Against legacy 8192-byte budget, oversized valid review preserves gate and reports PREREVIEW_PAYLOAD_TOO_LARGE
        event = {"reason": "needs-prereview", "runId": "run-1", "taskId": "task-1", "prereview": {"eventId": "review-1", "kind": "pre"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        material = {**binding, "baseHead": "b1", "patch": "+x", "checks": []}
        big_review = AsyncMock(return_value={"verdict": "changes-requested", "findings": six_cn["findings"]})
        receipt, _, call = await self.run_workflow([event, material], review_agent=big_review)
        self.assertEqual(call.await_count, 2)
        self.assertEqual(receipt["degraded"], True)
        self.assertEqual(receipt["degradeReason"], "prereview-payload-too-large")
        self.assertEqual(receipt["controlError"]["code"], "PREREVIEW_PAYLOAD_TOO_LARGE")

    async def test_lost_response_reconciles_before_resending(self):
        event = {"reason": "needs-prereview", "runId": "run-1", "taskId": "task-1", "prereview": {"eventId": "review-1", "kind": "final"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        material = {**binding, "baseHead": "b1", "patch": "+x", "checks": [], "hostTakeoverSupported": True, "prereviewInputMaxBytes": 32768}
        ready = {"reason": "ready", "runId": "run-1", "finalFlashReview": {"verdict": "pass", "invoked": True}}
        # Case 1: prereview response lost, but server already advanced to ready -> no resend
        receipt, _, call = await self.run_workflow(lambda s: [
            event,
            material,
            s["CliError"]("CONTROL_EMPTY_OUTPUT", "empty stdout", exit_code=1, diagnostic="socket closed"),
            ready,
        ])
        self.assertEqual(receipt["reason"], "ready")
        self.assertEqual(receipt["finalFlashReview"]["verdict"], "pass")
        self.assertEqual(call.await_count, 4)

        # Case 2: prereview response lost and server is still on same eventId -> resend once
        receipt2, _, call2 = await self.run_workflow(lambda s: [
            event,
            material,
            s["CliError"]("CONTROL_SUBPROCESS_TIMEOUT", "timeout"),
            event,
            {"saved": True},
            ready,
        ])
        self.assertEqual(receipt2["reason"], "ready")
        self.assertEqual(call2.await_count, 6)

    async def test_ack_failure_event_id_preserved_across_wait_limit_and_prereview(self):
        event = {"reason": "needs-prereview", "runId": "run-1", "taskId": "task-1", "prereview": {"eventId": "review-1", "kind": "final"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        material = {**binding, "baseHead": "b1", "patch": "+x", "checks": [], "hostTakeoverSupported": True, "prereviewInputMaxBytes": 32768}
        ack = {"acknowledged": True, "eventId": "fail-42", "reason": "acknowledged"}
        ready = {"reason": "ready", "runId": "run-1", "taskId": "task-1"}
        receipt, _, call = await self.run_workflow(
            [{"reason": "wait-limit", "failureAck": ack}, event, material, {"saved": True}, ready],
            extra_args={"ackFailureEventId": "fail-42"},
        )
        self.assertEqual(receipt["failureAck"], ack)
        self.assertIn("--ack-failure-event-id", call.await_args_list[0].args)
        self.assertNotIn("--ack-failure-event-id", call.await_args_list[1].args)

    async def test_managed_client_preserves_stderr_diagnostics_and_redacts_secrets(self):
        scope, _ = load_workflow_module()
        self.assertEqual(
            scope["sanitize_diagnostic"]("Bearer secretToken123456 token=abc sk-1234567890abcdef"),
            "Bearer [REDACTED] token=[REDACTED] [REDACTED]",
        )
        quoted_redacted = scope["sanitize_diagnostic"](
            'token="my secret" api_key: \'k_12345\' "password": "hunter2" secret=\'abc\''
        )
        self.assertNotIn("my secret", quoted_redacted)
        self.assertNotIn("k_12345", quoted_redacted)
        self.assertNotIn("hunter2", quoted_redacted)
        self.assertNotIn("abc", quoted_redacted)
        self.assertEqual(quoted_redacted.count("[REDACTED]"), 4)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "dsh-taskbridge"
            root.mkdir()
            fake_node = root / "node.exe"
            fake_mcp = root / "dsh-delegate-mcp.js"
            fake_disc = root / "runtime-endpoint.json"
            fake_node.write_text("", encoding="utf-8")
            fake_mcp.write_text("", encoding="utf-8")
            fake_disc.write_text("{}", encoding="utf-8")
            cfg = root / "mcp_config.json"
            cfg.write_text(json.dumps({
                "mcpServers": {
                    "dsh-taskbridge": {
                        "command": str(fake_node),
                        "args": [str(fake_mcp)],
                        "env": {"DSH_DELEGATE_DISCOVERY_FILE": str(fake_disc)},
                    }
                }
            }), encoding="utf-8")
            client = scope["managed_client"](str(cfg))
            # Launching an empty dummy file as node.exe fails with CONTROL_LAUNCH_FAILED or non-zero empty output
            with self.assertRaises(scope["CliError"]) as ctx:
                await client("control", "status", "task-1", timeout=5)
            self.assertIn(ctx.exception.code, ("CONTROL_LAUNCH_FAILED", "CONTROL_EMPTY_OUTPUT", "CONTROL_INVALID_JSON"))

    async def test_wait_cli_failure_degrades_with_structured_receipt_and_preserves_failure_ack(self):
        ack = {"acknowledged": True, "eventId": "fail-9", "reason": "acknowledged"}
        # Case 1: First wait CLI fails with HTTP error carrying failureAck
        receipt1, review_agent1, _ = await self.run_workflow(
            lambda s: [
                s["CliError"]("JOB_RUN_NOT_FOUND", "run missing", exit_code=1, diagnostic='token="leak-1"', failure_ack=ack),
            ],
            extra_args={"ackFailureEventId": "fail-9"},
        )
        self.assertEqual(receipt1["runId"], "run-1")
        self.assertEqual(receipt1["degraded"], True)
        self.assertEqual(receipt1["degradeReason"], "wait-failed")
        self.assertEqual(receipt1["controlError"]["code"], "JOB_RUN_NOT_FOUND")
        self.assertNotIn("leak-1", receipt1["controlError"].get("diagnostic", ""))
        self.assertEqual(receipt1["failureAck"], ack)
        review_agent1.assert_not_awaited()

        # Case 2: Subsequent wait CLI fails after a wait-limit carrying failureAck
        receipt2, _, _ = await self.run_workflow(
            lambda s: [
                {"reason": "wait-limit", "failureAck": ack},
                s["CliError"]("CONTROL_SUBPROCESS_TIMEOUT", "wait timed out"),
            ],
            extra_args={"ackFailureEventId": "fail-9"},
        )
        self.assertEqual(receipt2["degraded"], True)
        self.assertEqual(receipt2["degradeReason"], "wait-failed")
        self.assertEqual(receipt2["controlError"]["code"], "CONTROL_SUBPROCESS_TIMEOUT")
        self.assertEqual(receipt2["failureAck"], ack)

    async def test_v2_criteria_binding_invalid_degrades_without_pass_and_handshake_hides_lease_token(self):
        # 1. Handshake-only returns reviewerReadyId and NEVER exposes leaseToken
        receipt_hs, agent_hs, _ = await self.run_workflow(
            [{"ok": True, "reviewerReadyId": "rr-1", "leaseToken": "SECRET_LEASE_TOKEN", "expiresAt": 1000, "leaseExpiresAt": 2000, "capabilities": {"middlePrereview": True}}],
            extra_args={"registerReadiness": True, "mode": "handshake-only"},
        )
        self.assertEqual(receipt_hs["reason"], "reviewer-ready")
        self.assertEqual(receipt_hs["reviewerReadyId"], "rr-1")
        self.assertNotIn("leaseToken", receipt_hs)
        self.assertNotIn("SECRET_LEASE_TOKEN", json.dumps(receipt_hs))
        agent_hs.assert_not_awaited()

        # 2. v2 middle prereview with missing/unknown criterionId degrades cleanly for host takeover
        #    and NEVER submits a downgrade to pass
        event = {"reason": "needs-prereview", "runId": "run-1", "taskId": "task-1", "prereview": {"eventId": "ev-v2", "kind": "pre"}}
        binding = {"eventId": "ev-v2", "candidate": "c1", "nodeId": "n1", "taskId": "task-1", "key": "k1", "kind": "pre"}
        material = {
            **binding,
            "baseHead": "b1",
            "patch": "+x",
            "checks": [],
            "hostTakeoverSupported": True,
            "prereviewInputMaxBytes": 32768,
            "stageContext": {
                "policyVersion": 2,
                "acceptanceCriteria": [{"id": "c-known", "text": "must keep old response field"}],
            },
        }
        receipt_bad, _, call_bad = await self.run_workflow(
            [event, material],
            review_agent=AsyncMock(return_value={
                "verdict": "changes-requested",
                "findings": [{"criterionId": "c-unknown", "location": "a.js:1", "condition": "bad", "check": "test"}],
            }),
        )
        self.assertEqual(receipt_bad["degraded"], True)
        self.assertEqual(receipt_bad["degradeReason"], "invalid-criterion-binding")
        # Must NOT have called prereview submit at all
        self.assertEqual(call_bad.await_count, 2)

        # 3. v2 finalPrereview & out-of-contract-critical escalation + lease renew/revoke
        ready_v2 = {
            "reason": "ready",
            "runId": "run-1",
            "taskId": "task-2",
            "policyVersion": 2,
            "reviewPolicy": {"final": "off"},
            "finalPrereview": {"mode": "off", "invoked": False, "candidate": "c2", "taskId": "task-2"},
        }
        receipt_v2, _, call_v2 = await self.run_workflow(
            [
                {"ok": True, "reviewerReadyId": "rr-2", "leaseToken": "tok-2", "expiresAt": 1000, "leaseExpiresAt": 2000},
                {"reason": "wait-limit"},
                {"ok": True, "leaseExpiresAt": 3000},
                ready_v2,
                {"ok": True, "revoked": True},
            ],
            extra_args={"registerReadiness": True},
        )
        self.assertEqual(receipt_v2["reason"], "ready")
        self.assertEqual(receipt_v2["finalPrereview"]["mode"], "off")
        self.assertEqual(call_v2.await_args_list[0].args[:2], ("control", "reviewer-ready"))
        self.assertEqual(call_v2.await_args_list[2].args[:2], ("control", "reviewer-heartbeat"))
        self.assertEqual(call_v2.await_args_list[4].args[:2], ("control", "reviewer-revoke"))


if __name__ == "__main__":
    unittest.main()
