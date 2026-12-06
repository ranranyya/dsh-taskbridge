# Local delegation switch and transport fence

The DSH plugin uses one persisted `delegationEnabled` switch. A fresh
installation starts OFF. When it is OFF, the execution plane refuses new task
submissions, permission decisions, question answers, reverifications and managed
run resumes with `DELEGATION_DISABLED`, and the engine requests cancellation of
live tasks. Status, preflight, result reads, delivery review recording and
cancellation remain available. The DSH UI updates this switch through the
authenticated user plane (`POST /api/dsh-delegate/delegation`); MCP has no
switch, credential or settings write tool and needs no issued connection token.

The execution plane (`/dsh-delegate/x/*`) is registered only on loopback
(`127.0.0.1`) under a fixed local caller identity (`local-mcp`). While the
switch is ON, any local process that can reach that loopback port may submit a
task, so this setting is not per-process authentication or a same-user security
boundary.

## Per-call execution decisions (`POST /tasks/permission` and `POST /tasks/question`)

`delegate_permission_decide` reaches `POST /dsh-delegate/x/tasks/permission`
and `delegate_question_answer` reaches `POST /dsh-delegate/x/tasks/question`.
Both are bounded to an already-pending native request raised by the task's own
worker:

- both are gated by the switch exactly like a submission and are refused with
  `DELEGATION_DISABLED` while the switch is OFF;
- the caller identity is always the plane's fixed local identity (`local-mcp`),
  never a `connectionId` supplied in the request body;
- a request can only settle a task owned by that identity. Any foreign-owned,
  ownerless or unknown task id is answered with the same `JOB_TASK_NOT_FOUND`
  code and message so the route cannot be probed for foreign records;
- the engine re-checks `posture()` at the decision boundary, so turning the
  switch off between the ask and the answer refuses the decision instead of
  applying it;
- a permission decision settles as `allow-once` (or fingerprint-bound
  `task-command` when applicable) or `reject` without changing the Session's
  standing Worker sandbox mode; answering an ordinary question never
  grants any access (`grantsAccess: false`).

## Transport fence (`src/auth/fence.js`)

Before any execution-plane handler runs, `src/auth/fence.js` requires a
loopback peer socket, a `Host` header that parses as exactly one authority
naming this machine, a `Sec-Fetch-Site` of `same-origin`/`none` (or absent),
and — when `Origin` is present — a same-origin local `Origin`.

`parseRequestAuthority` rejects malformed or ambiguous `Host` headers outright
rather than normalising them: no leading/trailing whitespace, no userinfo,
path, query, fragment, backslash, comma or control character, and no numeric
IPv4 shorthand that a URL parser would expand (`127.1`, `2130706433`,
`0x7f.0.0.1`, `0177.0.0.1` and `127.0.0.256` are all refused).

The user-plane helper (`fenceUserPlane`) is deliberately asymmetric: an
authenticated read (`GET`/`HEAD`) may omit `Origin`, while any write must carry
a same-origin `Origin` and a JSON content type. In production the user plane
runs on DSH's native `connection.fetch` carrier, which applies the harness's
own Host/Origin fence and browser-session authentication.
