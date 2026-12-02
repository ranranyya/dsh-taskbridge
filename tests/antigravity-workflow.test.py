"""Offline contract checks for the installed Antigravity workflow entry point."""

import ast
import json
from pathlib import Path
import unittest
from unittest.mock import AsyncMock


WORKFLOW = (
    Path(__file__).resolve().parents[1]
    / "integrations/targets/antigravity/workflows/taskbridge-review.py"
)


class WorkflowTest(unittest.IsolatedAsyncioTestCase):
    async def run_workflow(self, replies):
        call = AsyncMock(side_effect=replies)
        review = AsyncMock(return_value={"verdict": "pass", "findings": []})
        logs = []
        tree = ast.parse(WORKFLOW.read_text(encoding="utf-8"), filename=str(WORKFLOW))
        entrypoint = ast.Module(body=[tree.body.pop()], type_ignores=[])
        scope = {
            "args": {"runId": "run-1", "mcpConfig": "unused"},
            "agent": review,
            "log": logs.append,
            "CONVERSATION_ID": "parent-conversation",
            "STEP_INDEX": 12,
        }
        exec(compile(tree, str(WORKFLOW), "exec"), scope)
        scope["managed_client"] = lambda _: call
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
            "question": {"question": {"questionId": "question-1", "prompt": "Choose a check"}, "questionAnswerable": True},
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
        self.assertTrue(review.await_args.args[0].startswith("[TaskBridge Flash trace parent-conversation:12]\n"))
        self.assertEqual(receipt, {
            **ready, "flashTelemetry": {"traceId": "parent-conversation:12", "reviewCount": 1},
        })
        self.assertEqual(call.await_args_list[2].kwargs["payload"], {**binding, "verdict": "pass", "findings": []})

    async def test_withheld_material_bypasses_the_agent(self):
        event = {"reason": "needs-prereview", "prereview": {"eventId": "review-1"}}
        binding = {"eventId": "review-1", "candidate": "snapshot-1", "nodeId": "node-1", "taskId": "task-1", "key": "review-key"}
        receipt, review, call = await self.run_workflow([
            event, {**binding, "withheld": True}, {"saved": True}, {"reason": "ready"},
        ])
        review.assert_not_awaited()
        self.assertEqual(receipt["flashTelemetry"]["reviewCount"], 0)
        self.assertEqual(call.await_args_list[2].kwargs["payload"]["verdict"], "needs-host")


if __name__ == "__main__":
    unittest.main()
