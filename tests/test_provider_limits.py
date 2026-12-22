import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "provider-limits.py"
spec = importlib.util.spec_from_file_location("provider_limits", SCRIPT)
limits = importlib.util.module_from_spec(spec)
spec.loader.exec_module(limits)

AGY_ANSWER = {"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": [{
    "name": "Gemini Models", "description": "Models within this group: Neon, Carbon",
    "buckets": [
        {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.25, "reset_time": "2026-12-29T00:00:00Z"},
        {"id": "gemini-5h", "window": "5h", "remaining_fraction": 1},
    ]}]}}}

FAKE_CODEX = """#!/bin/sh
echo '{"id":1,"result":{}}'
echo '{"method":"noise","params":{}}'
echo '{"id":3,"result":{"summary":{"lifetimeTokens":9},"dailyUsageBuckets":[{"startDate":"2026-12-22","tokens":9}]}}'
echo '{"id":2,"result":{"rateLimits":{"planType":"plus","credits":null}}}'
sleep 60
"""


class ParseTest(unittest.TestCase):
    def test_agy_groups(self):
        weekly, session = limits.parse_agy(json.dumps(AGY_ANSWER))["limits"]
        self.assertEqual((weekly["group"], weekly["percent"], weekly["window_minutes"]), ("weekly", 75.0, 10080))
        self.assertEqual(weekly["models"], "Neon, Carbon")
        self.assertEqual((session["group"], session["percent"], session["resets_at"]), ("session", 0, None))

    def test_agy_without_sign_in(self):
        for output in (b"Please sign in", b'{"status":"ERROR"}', b""):
            with self.assertRaises(limits.ProviderError):
                limits.parse_agy(output)

    def test_codex_windows_of_every_limit(self):
        window = {"usedPercent": 30, "resetsAt": 100, "windowDurationMins": 300}
        parsed = limits.parse_codex({limits.RATE_LIMITS_ID: {"result": {
            "rateLimits": {"planType": "pro", "individualLimit": {
                "limit": "50", "used": "10", "remainingPercent": 80, "resetsAt": 5}},
            "rateLimitsByLimitId": {
                "codex": {"primary": window, "secondary": {**window, "windowDurationMins": 10080}},
                "mini": {"limitName": "Mini", "primary": window},
            }}}})
        self.assertEqual([(row["scope"], row["group"]) for row in parsed["limits"]],
                         [(None, "session"), (None, "weekly"), ("Mini", "session")])
        self.assertEqual(parsed["spend_cap"]["percent"], 20)
        self.assertEqual(parsed["daily"], [])

    def test_codex_error_and_silence(self):
        for answers in ({}, {limits.RATE_LIMITS_ID: {"error": {"message": "not logged in"}}}):
            with self.assertRaises(limits.ProviderError):
                limits.parse_codex(answers)


class RunTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.bin = self.home / ".local" / "bin"
        self.bin.mkdir(parents=True)

    def install(self, name, text):
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def run_script(self):
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin"}
        subprocess.run([sys.executable, str(SCRIPT)], env=env, check=True, capture_output=True, timeout=30)
        return json.loads((self.home / ".cache" / "ai-usage" / "provider-limits.json").read_text())

    def test_tools_are_found_outside_path_and_stopped(self):
        self.install("codex", FAKE_CODEX.replace("sleep 60", f"echo $$ > {self.home}/pid; sleep 60"))
        result = self.run_script()
        self.assertEqual(result["codex"]["plan"], "plus")
        self.assertEqual(result["codex"]["daily"], [["2026-12-22", 9]])
        self.assertEqual(result["agy"], {"installed": False})
        pid_file = self.home / "pid"
        if pid_file.exists():
            self.assertFalse(os.path.exists(f"/proc/{pid_file.read_text().strip()}"))

    def test_termination_stops_the_running_tool(self):
        self.install("codex", f"#!/bin/sh\necho $$ > {self.home}/pid\nexec sleep 60\n")
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin"}
        script = subprocess.Popen([sys.executable, str(SCRIPT)], env=env)
        pid_file = self.home / "pid"
        deadline = time.monotonic() + 10
        while not (pid_file.exists() and pid_file.read_text().strip()) and time.monotonic() < deadline:
            time.sleep(0.05)
        script.terminate()
        script.wait(timeout=5)
        time.sleep(0.2)
        self.assertFalse(os.path.exists(f"/proc/{pid_file.read_text().strip()}"))

    def test_endless_noise_still_times_out(self):
        self.install("codex", "#!/bin/sh\nwhile :; do echo '{\"method\":\"noise\"}'; done\n")
        with mock.patch.object(limits, "TIMEOUT", 0.5), mock.patch.object(limits, "WORK_DIR", self.home):
            self.assertEqual(limits.codex_responses(str(self.bin / "codex")), {})

    def test_failure_keeps_the_last_reading(self):
        self.install("agy", f"#!/bin/sh\ncat <<'END'\n{json.dumps(AGY_ANSWER)}\nEND\n")
        good = self.run_script()["agy"]
        self.assertIsNone(good["error"])
        self.install("agy", "#!/bin/sh\necho 'Please sign in'\n")
        bad = self.run_script()["agy"]
        self.assertIn("signed in", bad["error"])
        self.assertEqual((bad["limits"], bad["fetched_at"]), (good["limits"], good["fetched_at"]))


if __name__ == "__main__":
    unittest.main()
