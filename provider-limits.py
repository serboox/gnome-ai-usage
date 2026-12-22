#!/usr/bin/env python3
import contextlib
import fcntl
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

HOME = Path.home()
CACHE_DIR = Path(os.environ.get("XDG_CACHE_HOME", HOME / ".cache")) / "ai-usage"
LIMITS_PATH = CACHE_DIR / "provider-limits.json"
LOCK_PATH = CACHE_DIR / "provider-limits.lock"
# The CLIs treat their working directory as a project, so they get an empty one.
WORK_DIR = CACHE_DIR / "empty"

TIMEOUT = 40
MAX_ERROR_LENGTH = 160
SESSION_MINUTES = 5 * 60
WEEK_MINUTES = 7 * 24 * 60
AGY_WINDOWS = {"5h": SESSION_MINUTES, "weekly": WEEK_MINUTES}

RATE_LIMITS_ID = 2
USAGE_ID = 3
CODEX_REQUESTS = [
    {"id": 1, "method": "initialize",
     "params": {"clientInfo": {"name": "ai-usage", "version": "1"}}},
    {"method": "initialized"},
    {"id": RATE_LIMITS_ID, "method": "account/rateLimits/read", "params": None},
    {"id": USAGE_ID, "method": "account/usage/read", "params": None},
]


class ProviderError(Exception):
    pass


def version_key(path):
    return [int(part) for part in re.findall(r"\d+", str(path))]


def find_program(name):
    """GNOME Shell does not inherit the PATH of an interactive shell, so usual user locations are tried too."""
    found = shutil.which(name)
    if found:
        return found
    nvm = sorted((HOME / ".nvm" / "versions" / "node").glob(f"*/bin/{name}"), key=version_key, reverse=True)
    for candidate in (HOME / ".local" / "bin" / name, *nvm, Path("/usr/local/bin") / name):
        if os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def child_env(program):
    # `codex` is a node script, and node lives next to it.
    return dict(os.environ, PATH=f"{Path(program).parent}:{os.environ.get('PATH', '/usr/bin')}")


# Process groups of the CLIs that are running right now.
active_groups = set()


def kill_group(group, signal_number):
    with contextlib.suppress(ProcessLookupError):
        os.killpg(group, signal_number)


def stop(_signal_number, _frame):
    # Worker threads would not get to their cleanup, and the CLIs live in groups of their own.
    for group in list(active_groups):
        kill_group(group, signal.SIGKILL)
    os._exit(1)


@contextlib.contextmanager
def running(command, **options):
    """A child in its own process group, which is always gone when the block ends."""
    process = subprocess.Popen(command, cwd=WORK_DIR, env=child_env(command[0]),
                               start_new_session=True, **options)
    active_groups.add(process.pid)
    try:
        yield process
    finally:
        kill_group(process.pid, signal.SIGTERM)
        with contextlib.suppress(subprocess.TimeoutExpired):
            process.wait(timeout=3)
        # Also reaches a descendant that outlived the group leader.
        kill_group(process.pid, signal.SIGKILL)
        process.wait()
        active_groups.discard(process.pid)


def window_group(minutes):
    if minutes == SESSION_MINUTES:
        return "session"
    return "weekly" if minutes == WEEK_MINUTES else "other"


def limit_row(scope, percent, resets_at, minutes):
    return {
        "group": window_group(minutes),
        "scope": scope,
        "percent": percent,
        "resets_at": resets_at,
        "window_minutes": minutes,
    }


def codex_responses(program):
    """Ask a short-lived app-server, the documented way to read account limits."""
    answers = {}
    with running([program, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                 stderr=subprocess.DEVNULL) as process:
        payload = "".join(json.dumps(request) + "\n" for request in CODEX_REQUESTS)
        try:
            process.stdin.write(payload.encode())
            process.stdin.flush()
        except BrokenPipeError:
            raise ProviderError("codex app-server exited early") from None
        deadline = time.monotonic() + TIMEOUT
        buffer = b""
        descriptor = process.stdout.fileno()
        while not {RATE_LIMITS_ID, USAGE_ID} <= answers.keys():
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([descriptor], [], [], remaining)[0]:
                break
            chunk = os.read(descriptor, 65536)
            if not chunk:
                break
            *lines, buffer = (buffer + chunk).split(b"\n")
            for line in lines:
                with contextlib.suppress(ValueError):
                    entry = json.loads(line)
                    if isinstance(entry, dict) and "method" not in entry:
                        answers[entry.get("id")] = entry
    return answers


def parse_codex(answers):
    limits_answer = answers.get(RATE_LIMITS_ID)
    if limits_answer is None:
        raise ProviderError("codex app-server did not answer")
    if "error" in limits_answer:
        raise ProviderError((limits_answer["error"] or {}).get("message") or "codex refused the request")

    result = limits_answer.get("result") or {}
    main = result.get("rateLimits") or {}
    snapshots = result.get("rateLimitsByLimitId") or {"codex": main}
    limits = []
    for limit_id, snapshot in snapshots.items():
        for window in ((snapshot or {}).get("primary"), (snapshot or {}).get("secondary")):
            if window:
                scope = None if limit_id == "codex" else snapshot.get("limitName") or limit_id
                limits.append(limit_row(scope, window.get("usedPercent"), window.get("resetsAt"),
                                        window.get("windowDurationMins")))

    credits = main.get("credits") or {}
    spend_cap = main.get("individualLimit")
    # Token activity is a separate endpoint; without it the limits are still useful.
    usage = (answers.get(USAGE_ID) or {}).get("result") or {}
    summary = usage.get("summary") or {}
    return {
        "plan": main.get("planType"),
        "limits": limits,
        "credits": {
            "available": credits.get("hasCredits"),
            "unlimited": credits.get("unlimited"),
            "balance": credits.get("balance"),
        },
        "spend_cap": {
            "limit": spend_cap.get("limit"),
            "used": spend_cap.get("used"),
            "unit": spend_cap.get("unit") or "credit",
            "percent": None if spend_cap.get("limit") == "unlimited"
            else 100 - spend_cap.get("remainingPercent", 100),
            "resets_at": spend_cap.get("resetsAt"),
        } if spend_cap else None,
        "blocked": bool(main.get("spendControlReached") or main.get("rateLimitReachedType")),
        "daily": [[bucket.get("startDate"), bucket.get("tokens")]
                  for bucket in usage.get("dailyUsageBuckets") or []],
        "lifetime_tokens": summary.get("lifetimeTokens"),
        "peak_daily_tokens": summary.get("peakDailyTokens"),
    }


def fetch_codex(program):
    return parse_codex(codex_responses(program))


def iso_to_epoch(value):
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())
    except (AttributeError, ValueError):
        return None


def parse_agy(output):
    try:
        answer = json.loads(output)
    except ValueError:
        raise ProviderError("agy returned no JSON; is it signed in?") from None
    data = ((answer.get("command") or {}).get("data") or {})
    if answer.get("status") != "SUCCESS" or not data.get("groups"):
        raise ProviderError(answer.get("error") or "agy returned no quota; is it signed in?")
    limits = []
    for group in data["groups"]:
        models = (group.get("description") or "").partition(":")[2].strip()
        for bucket in group.get("buckets") or []:
            remaining = bucket.get("remaining_fraction")
            row = limit_row(group.get("name"),
                            round((1 - remaining) * 100, 1) if isinstance(remaining, (int, float)) else None,
                            iso_to_epoch(bucket.get("reset_time")),
                            AGY_WINDOWS.get(bucket.get("window")))
            limits.append({**row, "id": bucket.get("id"), "models": models})
    return {"plan": None, "limits": limits}


def fetch_agy(program):
    # Without these flags every call would add a log file and may leave a shared server running.
    with running([program, "--no-server", "--log-file", os.devnull, "usage", "--json"],
                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            output, _ = process.communicate(timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            raise ProviderError("agy did not answer in time") from None
    return parse_agy(output)


PROVIDERS = {"codex": fetch_codex, "agy": fetch_agy}


def refresh(name, previous):
    """A fresh reading, or the previous one with the reason it could not be renewed."""
    program = find_program(name)
    if program is None:
        return {"installed": False}
    try:
        return {"installed": True, "fetched_at": int(time.time()), "error": None, **PROVIDERS[name](program)}
    except (ProviderError, OSError, ValueError, TypeError, AttributeError) as error:
        message = " ".join(str(error).split())[:MAX_ERROR_LENGTH] or type(error).__name__
        return {**previous, "installed": True, "error": message}


def read_previous():
    try:
        data = json.loads(LIMITS_PATH.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def main():
    signal.signal(signal.SIGTERM, stop)
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    with open(LOCK_PATH, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("another refresh is running", file=sys.stderr)
            return 0
        previous = read_previous()
        with ThreadPoolExecutor(len(PROVIDERS)) as pool:
            readings = pool.map(lambda name: refresh(name, previous.get(name) or {}), PROVIDERS)
            payload = dict(zip(PROVIDERS, readings, strict=True))
        temporary = LIMITS_PATH.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(payload, separators=(",", ":")))
        temporary.replace(LIMITS_PATH)
    return 0


if __name__ == "__main__":
    sys.exit(main())
