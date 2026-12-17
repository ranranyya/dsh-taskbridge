import ast
import tempfile
import unittest
from pathlib import Path

script = Path(__file__).with_name("run-plugin-workflow.py")


class Workflow(unittest.TestCase):
    def test_version_and_paths(self):
        compile(script.read_text(encoding="utf8"), str(script), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        with tempfile.TemporaryDirectory() as root:
            env = {"__file__": str(script)}
            exec(script.read_text(encoding="utf8").split("# Main workflow execution")[0], env)
            base = Path(root)
            env.update(AG_PLUGIN=base, DSH_HOME=base)
            desktop = base / "profiles/desktop/node_modules/dsh-taskbridge"
            desktop.mkdir(parents=True)
            for path in [desktop / "package.json", base / "plugin.json"]:
                path.write_text('{"version":"2.0.0-test5"}', encoding="utf8")
            self.assertEqual(env["_detect_gen"](), "v2.0.0-test5")
            self.assertRaises(ValueError, env["_detect_gen"], "bridge-2.0.0-test6.tgz")
            self.assertRaises(ValueError, env["_detect_gen"], None, "v1.9.8")
            for kind in ("runs", "baselines"):
                target = base.resolve() / kind
                self.assertEqual(env["_library_dir"](target, kind), target / "antigravity")
                self.assertEqual(env["_library_dir"](target / "antigravity", kind), target / "antigravity")
            env.update(runs_dir=base, isolation="isolated", revision="sample")
            manifest = env["_ensure_run_manifest"]("v2.0.0-test5", None, "inherit", ["G3"])
            self.assertEqual(manifest["scriptCommit"], "sample")
            self.assertTrue((base / "v2.0.0-test5/run.json").is_file())
            env.update(isolation="shared")
            self.assertRaises(ValueError, env["_ensure_run_manifest"], "v2.0.0-test5", None, "inherit", ["G3"])


if __name__ == "__main__":
    unittest.main()
