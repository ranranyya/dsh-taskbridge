"""
Antigravity Zero-Outer-Token Benchmark Workflow (`run_workflow` entry script)

Orchestrates the TaskBridge General Benchmark strictly serially in Python so the
outer flagship Antigravity conversation sleeps with ~0 orchestration tokens while
each task runs in an isolated Antigravity agent inheriting the exact model and
reasoning effort of the calling conversation (`type_name="self", model="inherit"`).

Usage via Antigravity `run_workflow`:
    ScriptPath: "<repo>/benchmarks/general-benchmark/scripts/antigravity/run-plugin-workflow.py"
    Args: {
        "gen": "v1.9.6-test21",            # optional; checked against installed plugin.json
        "runs": "<runs/antigravity>", "baselinesDir": "<baselines/antigravity>",
        "isolation": "isolated", "candidate": "<path-to-tgz>",      # optional
        "mode": "plugin",                  # "plugin" (default) or "baseline"
        "tasks": ["G1","G2","G3","S1","M1","M2","L1"],  # optional; defaults by mode
        "model": "inherit",                # default "inherit" per RUNBOOK.md
        "skipInit": false,                 # default false
        "skipCompleted": false,            # default false; skip tasks already passed under runs/antigravity/<gen>/
        "stopOnFailure": false,            # default false; keep running remaining tasks overnight
        "archiveRoot": null,               # optional; defaults to <TB_BENCH_ARCHIVE_ROOT>
        "noArchive": false,                # default false; archive delivery into <TB_BENCH_ARCHIVE_ROOT>
        "dryRun": false                    # default false; validate CLI & config without spawning agents
    }
"""

from datetime import datetime, timezone
import json
import os
import re
import subprocess
import tarfile
import time
from pathlib import Path
from uuid import uuid4

def _resolve_general_dir() -> Path:
    raw_file = globals().get("__file__")
    if isinstance(raw_file, str) and raw_file.strip():
        candidate = Path(raw_file).resolve().parents[2]
        if (candidate / "RUNBOOK.md").exists():
            return candidate
    cwd = Path.cwd().resolve()
    for base in (cwd, *cwd.parents):
        for rel in (
            Path("source") / "benchmarks" / "general-benchmark",
            Path("benchmarks") / "general-benchmark",
            Path("general-benchmark"),
        ):
            candidate = (base / rel).resolve()
            if (candidate / "RUNBOOK.md").exists() and (candidate.parent / "bench.mjs").exists():
                return candidate
    raise RuntimeError(
        f"Unable to locate benchmarks/general-benchmark from cwd={cwd}; "
        "run from the TaskBridge workspace or repository root."
    )


GENERAL_DIR = _resolve_general_dir()
BENCH_MJS = GENERAL_DIR.parent / "bench.mjs"
RUN_STATE_PY = GENERAL_DIR / "scripts" / "codex" / "run_state.py"
AG_PLUGIN = Path.home() / ".gemini" / "config" / "plugins" / "dsh-taskbridge"
DSH_HOME = Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh")


def _library_dir(value, kind):
    base = Path(value).expanduser().resolve() if value else GENERAL_DIR / kind / "antigravity"
    if base.name.lower() == kind:
        base = base / "antigravity"
    if base.name.lower() == "codex":
        raise ValueError("Antigravity cannot write to the Codex library")
    return base


def _script_revision():
    proc = subprocess.run(["git", "-C", str(GENERAL_DIR), "rev-parse", "HEAD"],
                          capture_output=True, text=True)
    return proc.stdout.strip() if proc.returncode == 0 else "unknown"


PLUGIN_DEFAULT_TASKS = ["G1", "G2", "G3", "S1", "M1", "M2", "L1"]
BASELINE_DEFAULT_TASKS = ["G3", "S1", "M1", "M2", "L1"]
ALL_VALID_TASKS = set(PLUGIN_DEFAULT_TASKS)
FIXTURE_TASKS = {"G2", "G3", "S1", "M1", "M2", "L1"}


def _brain_dir() -> Path:
    env_dir = os.environ.get("ANTIGRAVITY_BRAIN_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "antigravity" / "brain"


def _infer_gen_from_candidate(candidate_path: str | None) -> str | None:
    if not candidate_path:
        return None
    name = Path(candidate_path).name
    m = re.search(r"(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)(?=\.tgz$|\.tar\.gz$)", name, re.IGNORECASE)
    if not m:
        return None
    return f"v{m.group(1)}"


def _extract_release_family(gen: str) -> str:
    m = re.match(r"^v?(\d+\.\d+\.\d+)", (gen or "").strip(), re.IGNORECASE)
    return f"v{m.group(1)}" if m else "misc"


def _verify_candidate_sha256(candidate_path: str) -> str:
    res = subprocess.run(
        ["python", str(RUN_STATE_PY), "--candidate-sha256", str(Path(candidate_path).resolve())],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    digest = (res.stdout or "").strip()
    if res.returncode != 0 or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise RuntimeError(
            f"Candidate verification failed for {candidate_path}: {(res.stderr or res.stdout).strip()[:500]}"
        )
    # The Desktop runtime is checked by run_state. The installed Antigravity
    # target is a second copy, so check its three bundled text files as well.
    with tarfile.open(candidate_path, "r:gz") as archive:
        for relative in ("agents/dsh-taskbridge.md", "skills/dsh-taskbridge/SKILL.md", "workflows/taskbridge-review.py"):
            with archive.extractfile("package/integrations/targets/antigravity/" + relative) as source:
                if source.read().replace(b"\r\n", b"\n") != (AG_PLUGIN / relative).read_bytes().replace(b"\r\n", b"\n"):
                    raise ValueError(f"Antigravity integration differs from candidate: {relative}")
    return digest


def _ensure_run_manifest(gen: str, candidate: str | None, model: str, tasks: list[str]) -> dict:
    gen_dir = runs_dir / gen
    gen_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = gen_dir / "run.json"
    candidate_resolved = str(Path(candidate).resolve()) if candidate else None
    candidate_file = Path(candidate_resolved).name if candidate_resolved else None
    candidate_sha = _verify_candidate_sha256(candidate_resolved) if candidate_resolved else None
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
        for key, expected in (("host", "antigravity"), ("generation", gen), ("mode", "plugin"),
                              ("isolation", isolation), ("scriptCommit", revision)):
            if manifest.get(key, expected) != expected:
                raise ValueError(f"Cannot mix different {key} in {gen}")
        recorded_sha = manifest.get("candidateSha256")
        if recorded_sha and not candidate_sha:
            raise ValueError("Resume requires the recorded candidate archive")
        if recorded_sha and candidate_sha and recorded_sha != candidate_sha:
            raise ValueError(
                f"Candidate SHA-256 mismatch for generation '{gen}': "
                f"recorded={recorded_sha[:12]} vs supplied={candidate_sha[:12]}. "
                f"Use a distinct gen name (e.g. v1.9.6-test<N>) for a different test package."
            )
        if candidate_sha and not recorded_sha:
            manifest["candidateSha256"] = candidate_sha
        if candidate_file and not manifest.get("candidateFile"):
            manifest["candidateFile"] = candidate_file
        if candidate_resolved and not manifest.get("candidatePath"):
            manifest["candidatePath"] = candidate_resolved
        existing_tasks = manifest.get("tasks") if isinstance(manifest.get("tasks"), list) else []
        manifest["tasks"] = list(dict.fromkeys([*existing_tasks, *tasks]))
        manifest["updatedAt"] = now_iso
    else:
        manifest = {
            "runId": uuid4().hex,
            "host": "antigravity",
            "suite": "generational-outcome-v3",
            "mode": "plugin",
            "generation": gen,
            "releaseVersion": _extract_release_family(gen),
            "candidateFile": candidate_file,
            "candidatePath": candidate_resolved,
            "candidateSha256": candidate_sha,
            "model": model,
            "tasks": list(tasks),
            "createdAt": now_iso,
            "updatedAt": now_iso,
        }

    manifest.update(isolation=isolation, scriptCommit=revision, pluginVersion=gen.removeprefix("v"))
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


def _detect_gen(candidate=None, explicit=None):
    versions = []
    for name in ("plugin.json", "package.json"):
        path = AG_PLUGIN / name
        if path.is_file():
            versions.append(json.loads(path.read_text(encoding="utf-8-sig"))["version"])
            break
    desktop = DSH_HOME / "profiles" / "desktop" / "node_modules" / "dsh-taskbridge" / "package.json"
    if not versions or not desktop.is_file():
        raise ValueError("Install the Antigravity and Desktop integrations before grading")
    versions.append(json.loads(desktop.read_text(encoding="utf-8-sig"))["version"])
    inferred = _infer_gen_from_candidate(candidate)
    if inferred:
        versions.append(inferred)
    if explicit:
        versions.append(explicit)
    if len({str(v).removeprefix("v") for v in versions}) != 1:
        raise ValueError(f"Plugin version mismatch: {versions}")
    version = str(versions[0]).removeprefix("v")
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?", version):
        raise ValueError("Invalid installed version")
    return "v" + version


def _check_workspace(task):
    cli = ["check-placement", "--task", task, "--isolation", isolation]
    if root_dir:
        cli += ["--root", root_dir]
    _run_bench(cli)


def _parse_tasks(raw, mode: str) -> list[str]:
    if raw is None or raw == "":
        return list(BASELINE_DEFAULT_TASKS if mode == "baseline" else PLUGIN_DEFAULT_TASKS)
    if isinstance(raw, str):
        items = [x.strip().upper() for x in re.split(r"[\s,]+", raw.strip()) if x.strip()]
    elif isinstance(raw, list):
        items = [str(x).strip().upper() for x in raw if str(x).strip()]
    else:
        raise ValueError(f"Unsupported tasks argument: {raw!r}")
    for t in items:
        if t not in ALL_VALID_TASKS:
            raise ValueError(f"Unknown task '{t}'. Valid tasks: {', '.join(PLUGIN_DEFAULT_TASKS)}")
        if mode == "baseline" and t not in BASELINE_DEFAULT_TASKS:
            raise ValueError(f"Baseline mode only supports {', '.join(BASELINE_DEFAULT_TASKS)}, got '{t}'")
    if not items:
        raise ValueError("Task list is empty")
    return items


def _run_bench(cli_args: list[str], allow_nonzero: bool = False) -> tuple[int, str, str]:
    cmd = ["node", str(BENCH_MJS), *cli_args]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if res.returncode != 0 and not allow_nonzero:
        raise RuntimeError(
            f"bench.mjs {' '.join(cli_args)} exited {res.returncode}: "
            f"{(res.stderr or res.stdout).strip()[:800]}"
        )
    return res.returncode, res.stdout, res.stderr


def _parse_json_output(stdout: str, stderr: str, label: str) -> dict:
    text = stdout.strip()
    if not text:
        raise RuntimeError(f"{label} produced empty stdout (stderr: {stderr.strip()[:400]})")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # Fallback: locate last top-level JSON object in case of prelude log lines
        idx = text.find("{")
        if idx != -1:
            try:
                return json.loads(text[idx:])
            except json.JSONDecodeError:
                pass
        raise RuntimeError(f"{label} returned non-JSON output: {text[:400]} | stderr: {stderr[:300]}")


def _list_brain_dirs(brain: Path) -> set[str]:
    if not brain.exists():
        return set()
    return {p.name for p in brain.iterdir() if p.is_dir()}


def _normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def _transcript_matches_prompt(conv_dir: Path, needle: str) -> bool:
    logs_dir = conv_dir / ".system_generated" / "logs"
    for fname in ("transcript.jsonl", "transcript_full.jsonl"):
        tr = logs_dir / fname
        if not tr.exists():
            continue
        try:
            with tr.open("r", encoding="utf-8", errors="replace") as fh:
                for i, line in enumerate(fh):
                    if i >= 6:
                        break
                    line = line.strip()
                    if not line:
                        continue
                    row = json.loads(line)
                    if row.get("type") == "USER_INPUT" and row.get("source") == "USER_EXPLICIT":
                        content = _normalize_ws(str(row.get("content", "")))
                        if needle and needle in content:
                            return True
                        return False
        except Exception:
            continue
    return False


def _find_conversation_id(brain: Path, before_dirs: set[str], prompt_text: str) -> str:
    needle = _normalize_ws(prompt_text)[:80]
    for _ in range(10):
        after_dirs = _list_brain_dirs(brain)
        new_dirs = sorted(after_dirs - before_dirs)
        matched = []
        for cid in new_dirs:
            cdir = brain / cid
            if _transcript_matches_prompt(cdir, needle):
                tr = cdir / ".system_generated" / "logs" / "transcript.jsonl"
                mtime = tr.stat().st_mtime if tr.exists() else cdir.stat().st_mtime
                matched.append((mtime, cid))
        if matched:
            matched.sort(reverse=True)
            return matched[0][1]
        time.sleep(0.5)

    # Last-resort fallback: scan all recent dirs modified in the last 30 minutes for exact prompt match
    now = time.time()
    recent = []
    if brain.exists():
        for p in brain.iterdir():
            if not p.is_dir() or p.name == CONVERSATION_ID:
                continue
            tr = p / ".system_generated" / "logs" / "transcript.jsonl"
            if not tr.exists():
                continue
            mtime = tr.stat().st_mtime
            if now - mtime <= 3600 and _transcript_matches_prompt(p, needle):
                recent.append((mtime, p.name))
    if recent:
        recent.sort(reverse=True)
        return recent[0][1]
    raise RuntimeError(f"Could not locate Antigravity conversation ID in {brain} matching prompt prefix {needle!r}")


def _existing_passed_record(mode: str, gen: str, task: str) -> Path | None:
    if mode != "plugin":
        return None
    p = runs_dir / gen / f"{task}.json"
    if not p.exists():
        return None
    try:
        doc = json.loads(p.read_text(encoding="utf-8-sig"))
        if (doc.get("capability", {}).get("passed") is True and doc.get("candidateSha256") == run_manifest.get("candidateSha256")
                and (not gen.startswith("v2.") or task in ("G1", "G2") or (doc.get("deliveryEvidence") or {}).get("isolation") == isolation)):
            return p
    except Exception:
        pass
    return None


def _read_scored_record(score_out: str | None) -> dict:
    if not score_out:
        return {}
    p = Path(score_out)
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception:
        return {}


def _format_progress(idx: int, total: int, task: str, eval_res: dict) -> str:
    status = "PASS" if eval_res.get("passed") else "FAIL"
    score = eval_res.get("capabilityScore", "?")
    cs = eval_res.get("caseSummary") or {}
    cases = f"{cs.get('casesPassed', '?')}/{cs.get('casesTotal', '?')}" if cs else "-"
    dur = eval_res.get("wallClockDurationSec")
    dur_str = f"{dur}s" if dur is not None else "?"
    ct = eval_res.get("commanderTokens") or {}
    non_cache = ct.get("nonCacheTotal", "?")
    out_tok = ct.get("output", "?")
    tot_tok = ct.get("total", "?")
    host_usd = eval_res.get("hostUsd")
    bc = eval_res.get("baselineComparison") or {}
    saved_usd = bc.get("hostBillSavedUsd")
    saved_pct = bc.get("hostBillSavingsPct")
    bill_str = f" | 宿主账单 ${host_usd:.4f}" if isinstance(host_usd, (int, float)) else ""
    if isinstance(saved_usd, (int, float)) and isinstance(saved_pct, (int, float)):
        sign = "+" if saved_usd >= 0 else "-"
        bill_str += f" (省 {sign}${abs(saved_usd):.4f} / {saved_pct:+.2f}%)"
    return (
        f"[进度 {idx}/{total}] {task} | {status} {score} ({cases}) | "
        f"{dur_str} | 旗舰有效 {non_cache} / 输出 {out_tok} / 总 {tot_tok}{bill_str}"
    )


# ---------------------------------------------------------------------------
# Main workflow execution
# ---------------------------------------------------------------------------
cfg = args if isinstance(args, dict) else {}
mode = str(cfg.get("mode", "plugin")).strip().lower()
if mode not in ("plugin", "baseline"):
    raise ValueError(f"mode must be 'plugin' or 'baseline', got {mode!r}")

candidate = str(cfg.get("candidate") or "").strip() or None
raw_gen = str(cfg.get("gen") or "").strip()
gen = _detect_gen(candidate, raw_gen) if mode == "plugin" else "baseline"
runs_dir = _library_dir(cfg.get("runs"), "runs")
baselines_dir = _library_dir(cfg.get("baselinesDir"), "baselines")
if runs_dir == baselines_dir:
    raise ValueError("Separate the runs and baselines directories")
revision = _script_revision()
isolation = cfg.get("isolation") or ("isolated" if gen.startswith("v2.") else "shared")
if isolation not in ("isolated", "shared"):
    raise ValueError("Invalid isolation mode")
if mode == "plugin" and "-" in gen and not candidate:
    raise ValueError("Supply the installed candidate archive")
tasks = _parse_tasks(cfg.get("tasks"), mode)
model = str(cfg.get("model") or "inherit").strip() or "inherit"
skip_init = bool(cfg.get("skipInit", False))
skip_completed = bool(cfg.get("skipCompleted", False))
stop_on_failure = bool(cfg.get("stopOnFailure", False))
dry_run = bool(cfg.get("dryRun", False))
root_dir = str(cfg.get("root") or "").strip() or None
archive_root = str(cfg.get("archiveRoot") or "").strip() or None
no_archive = bool(cfg.get("noArchive", False))
brain = _brain_dir()

if candidate and not Path(candidate).exists():
    raise FileNotFoundError(f"Candidate package not found: {candidate}")

phase("Prepare")
if mode == "plugin":
    if candidate and dry_run:
        _verify_candidate_sha256(candidate)
    for checked_task in tasks:
        if checked_task not in ("G1", "G2"):
            _check_workspace(checked_task)
if mode == "plugin" and not dry_run:
    run_manifest = _ensure_run_manifest(gen, candidate, model, tasks)
    log(
        f"Antigravity Benchmark Workflow | mode={mode} gen={gen} "
        f"release={run_manifest.get('releaseVersion')} "
        f"candidate={run_manifest.get('candidateFile') or '(none)'} "
        f"sha256={(run_manifest.get('candidateSha256') or '')[:8] or '(none)'} "
        f"model={model} tasks={','.join(tasks)} dryRun={dry_run}"
    )
else:
    log(
        f"Antigravity Benchmark Workflow | mode={mode} gen={gen} model={model} "
        f"tasks={','.join(tasks)} candidate={candidate or '(none)'} dryRun={dry_run}"
    )

if dry_run:
    checked = []
    for t in tasks:
        p_args = ["prompt", "--host", "antigravity", "--mode", mode, "--task", t]
        if t == "M1":
            p_args += ["--phase", "1"]
        if root_dir:
            p_args += ["--root", root_dir]
        _, p_out, _ = _run_bench(p_args)
        checked.append({"task": t, "promptChars": len(p_out.strip())})
    summary = {
        "dryRun": True,
        "mode": mode,
        "gen": gen,
        "model": model,
        "candidate": candidate,
        "brainDir": str(brain),
        "tasks": checked,
    }
    log(f"Dry-run OK: {len(checked)} task prompt(s) verified.")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
else:
    results = []
    total_tasks = len(tasks)
    role_prefix = "AGY Baseline" if mode == "baseline" else "AGY Plugin"

    for idx, task in enumerate(tasks, start=1):
        phase(f"Task {idx}/{total_tasks}: {task}")

        if skip_completed:
            existing = _existing_passed_record(mode, gen, task)
            if existing is not None:
                doc = _read_scored_record(str(existing))
                log(f"[进度 {idx}/{total_tasks}] {task} | SKIPPED (already passed: {existing.name})")
                results.append({
                    "task": task,
                    "skipped": True,
                    "passed": True,
                    "score": doc.get("capability", {}).get("score"),
                    "scoreOut": str(existing),
                    "commanderModelBreakdown": doc.get("tokenUsage", {}).get("commanderModelBreakdown", []),
                    "auxiliaryModelBreakdown": doc.get("tokenUsage", {}).get("auxiliaryModelBreakdown", []),
                    "baselineComparison": doc.get("baselineComparison"),
                })
                continue

        # Isolate each fixture task right before execution so sibling tasks
        # (e.g. sphinx-m2 and sphinx-l1) never coexist under <TB_BENCH_ROOT>/fixture.
        if not skip_init and task in FIXTURE_TASKS:
            init_args = ["init", "--tasks", task]
            if root_dir:
                init_args += ["--root", root_dir]
            log(f"Initializing isolated clean fixture for {task}...")
            _run_bench(init_args)

        if mode == "plugin" and task not in ("G1", "G2"):
            _check_workspace(task)
        conv_id = None
        eval_phase = None
        task_error = None

        try:
            if task == "M1":
                m1_agent = agent(role=f"{role_prefix} M1", type_name="self", model=model)
                try:
                    # Phase 1
                    p1_args = ["prompt", "--host", "antigravity", "--mode", mode, "--task", "M1", "--phase", "1"]
                    if root_dir:
                        p1_args += ["--root", root_dir]
                    _, p1_prompt, _ = _run_bench(p1_args)
                    before = _list_brain_dirs(brain)
                    log("M1 Phase 1: dispatching agent...")
                    await m1_agent(p1_prompt.strip(), schema={"type": "string"})
                    conv_id = _find_conversation_id(brain, before, p1_prompt)
                    log(f"M1 Phase 1 done (session={conv_id}); verifying before Phase 2...")

                    if mode == "plugin" and gen.startswith("v2."):
                        receipt_args = ["check-delivery", "--host", "antigravity", "--session", conv_id,
                                        "--task", "M1", "--isolation", isolation]
                        if root_dir:
                            receipt_args += ["--root", root_dir]
                        _, receipt_text, _ = _run_bench(receipt_args)
                        receipt_id = json.loads(receipt_text)["taskId"]
                        previous_id = receipt_id
                    v1_args = ["verify", "--task", "M1", "--phase", "1"]
                    if root_dir:
                        v1_args += ["--root", root_dir]
                    _, v1_out, v1_err = _run_bench(v1_args, allow_nonzero=True)
                    v1 = _parse_json_output(v1_out, v1_err, "verify M1 phase 1")
                    if not v1.get("passed"):
                        eval_phase = 1
                        log(f"M1 Phase 1 verify FAILED (score={v1.get('capabilityScore')}); skipping Phase 2/3.")
                    else:
                        log(f"M1 Phase 1 verify PASSED ({v1.get('capabilityScore')}); staging Phase 2...")
                        # Phase 2
                        p2_args = ["prompt", "--host", "antigravity", "--mode", mode, "--task", "M1", "--phase", "2", "--stage"]
                        if root_dir:
                            p2_args += ["--root", root_dir]
                        _, p2_prompt, _ = _run_bench(p2_args)
                        await m1_agent(p2_prompt.strip(), schema={"type": "string"})
                        log("M1 Phase 2 done; verifying before Phase 3...")

                        if mode == "plugin" and gen.startswith("v2."):
                            receipt_args = ["check-delivery", "--host", "antigravity", "--session", conv_id,
                                            "--task", "M1", "--isolation", isolation]
                            if root_dir:
                                receipt_args += ["--root", root_dir]
                            _, receipt_text, _ = _run_bench(receipt_args)
                            receipt_id = json.loads(receipt_text)["taskId"]
                            if receipt_id == previous_id:
                                raise RuntimeError("M1 requires a fresh confirmed delivery before staging")
                        v2_args = ["verify", "--task", "M1", "--phase", "2"]
                        if root_dir:
                            v2_args += ["--root", root_dir]
                        _, v2_out, v2_err = _run_bench(v2_args, allow_nonzero=True)
                        v2 = _parse_json_output(v2_out, v2_err, "verify M1 phase 2")
                        if not v2.get("passed"):
                            eval_phase = 2
                            log(f"M1 Phase 2 verify FAILED (score={v2.get('capabilityScore')}); skipping Phase 3.")
                        else:
                            log(f"M1 Phase 2 verify PASSED ({v2.get('capabilityScore')}); staging Phase 3...")
                            # Phase 3
                            p3_args = ["prompt", "--host", "antigravity", "--mode", mode, "--task", "M1", "--phase", "3", "--stage"]
                            if root_dir:
                                p3_args += ["--root", root_dir]
                            _, p3_prompt, _ = _run_bench(p3_args)
                            await m1_agent(p3_prompt.strip(), schema={"type": "string"})
                            eval_phase = 3
                            log("M1 Phase 3 done; running final eval...")
                finally:
                    del m1_agent
            else:
                p_args = ["prompt", "--host", "antigravity", "--mode", mode, "--task", task]
                if root_dir:
                    p_args += ["--root", root_dir]
                _, prompt_text, _ = _run_bench(p_args)
                before = _list_brain_dirs(brain)
                log(f"{task}: dispatching agent...")
                await agent(
                    prompt_text.strip(),
                    schema={"type": "string"},
                    role=f"{role_prefix} {task}",
                    type_name="self",
                    model=model,
                )
                conv_id = _find_conversation_id(brain, before, prompt_text)
                log(f"{task} done (session={conv_id}); running eval...")

            # Evaluate immediately after task completes
            if mode == "baseline":
                eval_args = ["eval-baseline", "--host", "antigravity", "--task", task, "--session", conv_id]
            else:
                eval_args = ["eval", "--gen", gen, "--host", "antigravity", "--task", task, "--session", conv_id]
                if candidate:
                    eval_args += ["--candidate", candidate]
            eval_args += ["--runs", str(runs_dir), "--baselines-dir", str(baselines_dir)]
            if mode == "plugin":
                eval_args += ["--isolation", isolation]
            if eval_phase is not None:
                eval_args += ["--phase", str(eval_phase)]
            if root_dir:
                eval_args += ["--root", root_dir]
            if archive_root:
                eval_args += ["--archive-root", archive_root]
            if no_archive:
                eval_args += ["--no-archive"]

            _, eval_out, eval_err = _run_bench(eval_args, allow_nonzero=True)
            eval_res = _parse_json_output(eval_out, eval_err, f"eval {task}")
            scored_doc = _read_scored_record(eval_res.get("scoreOut"))
            log(_format_progress(idx, total_tasks, task, eval_res))

            results.append({
                "task": task,
                "session": conv_id,
                "phase": eval_phase,
                "passed": bool(eval_res.get("passed")),
                "score": eval_res.get("capabilityScore"),
                "caseSummary": eval_res.get("caseSummary"),
                "wallClockDurationSec": eval_res.get("wallClockDurationSec"),
                "commanderTurns": eval_res.get("commanderTurns"),
                "auxiliaryTurns": eval_res.get("auxiliaryTurns"),
                "commanderTokens": eval_res.get("commanderTokens"),
                "auxiliaryTokens": eval_res.get("auxiliaryTokens"),
                "commanderModelBreakdown": scored_doc.get("tokenUsage", {}).get("commanderModelBreakdown", []),
                "auxiliaryModelBreakdown": scored_doc.get("tokenUsage", {}).get("auxiliaryModelBreakdown", []),
                "matchedBaseline": eval_res.get("matchedBaseline"),
                "hostUsd": eval_res.get("hostUsd"),
                "missingPricingModels": eval_res.get("missingPricingModels", []),
                "baselineComparison": eval_res.get("baselineComparison"),
                "scoreOut": eval_res.get("scoreOut"),
                "deliveryArchive": eval_res.get("deliveryArchive"),
                "leaderboardPath": eval_res.get("leaderboardPath"),
            })

            if stop_on_failure and not eval_res.get("passed"):
                log(f"stopOnFailure=true: halting after {task} failed.")
                break

        except Exception as exc:
            task_error = str(exc)
            log(f"[进度 {idx}/{total_tasks}] {task} | ERROR: {task_error}")
            results.append({
                "task": task,
                "session": conv_id,
                "phase": eval_phase,
                "passed": False,
                "error": task_error,
            })
            if stop_on_failure:
                raise

    phase("Summary")
    passed_count = sum(1 for r in results if r.get("passed"))
    log(f"Completed {len(results)}/{total_tasks} task(s): {passed_count} passed, {len(results) - passed_count} failed/errored.")
    print(json.dumps({
        "mode": mode,
        "gen": gen,
        "model": model,
        "candidate": candidate,
        "leaderboardPath": str(runs_dir / "leaderboard.md"),
        "results": results,
    }, ensure_ascii=False, indent=2))
