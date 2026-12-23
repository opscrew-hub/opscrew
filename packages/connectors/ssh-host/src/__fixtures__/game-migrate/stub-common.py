"""Shared state, locking, UDP process manager, lifecycle log, and kill-trigger helpers for T9217."""
import fcntl
import json
import os
import signal
import subprocess
import time

STUB_DIR = "/var/lib/opscrew-stub"
STATE_PATH = os.path.join(STUB_DIR, "state.json")
LOCK_PATH = os.path.join(STUB_DIR, "stub.lock")
LIFECYCLE_LOG = os.path.join(STUB_DIR, "lifecycle.log")
KILL_TRIGGER_PATH = os.path.join(STUB_DIR, "kill-trigger.json")
KILL_FIRED_PATH = os.path.join(STUB_DIR, "kill-fired.txt")
UDP_GAME_SCRIPT = "/opt/opscrew-gm/udp-game.py"


def default_state():
    return {
        "units": {},
        "containers": {},
        "app_ports": {},
        "docker_app_ports": {},
        "images": {},
    }


def _ensure_stub_dir():
    os.makedirs(STUB_DIR, exist_ok=True)


def with_state(fn):
    """Runs fn(state) under an exclusive flock on stub.lock and atomically persists state.json."""
    _ensure_stub_dir()
    with open(LOCK_PATH, "a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            if os.path.exists(STATE_PATH):
                with open(STATE_PATH, "r", encoding="utf-8") as sf:
                    state = json.load(sf)
            else:
                state = default_state()
            result, dirty = fn(state)
            if dirty:
                tmp = f"{STATE_PATH}.tmp.{os.getpid()}"
                with open(tmp, "w", encoding="utf-8") as sf:
                    json.dump(state, sf, indent=2, sort_keys=True)
                    sf.write("\n")
                os.replace(tmp, STATE_PATH)
            return result
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def is_pid_alive(pid):
    """True when PID exists in /proc and is not a zombie."""
    if not isinstance(pid, int) or pid <= 1:
        return False
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as fh:
            stat_str = fh.read()
        rparen = stat_str.rfind(")")
        if rparen == -1:
            return False
        proc_state = stat_str[rparen + 2 : rparen + 3]
        return proc_state != "Z"
    except OSError:
        return False


def start_udp_listener(user, ports):
    """Spawns udp-game.py as `user` and blocks until all UDP sockets are bound in the kernel."""
    if not ports:
        return None
    ready_file = f"/tmp/opscrew-udp-ready-{os.getpid()}-{time.time_ns()}"
    err_file = f"/tmp/opscrew-udp-err-{os.getpid()}-{time.time_ns()}"
    err_fh = open(err_file, "wb")
    try:
        proc = subprocess.Popen(
            ["/usr/bin/python3", UDP_GAME_SCRIPT, ready_file, *[str(int(p)) for p in ports]],
            user=user,
            group=user,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=err_fh,
            close_fds=True,
            start_new_session=True,
        )
    finally:
        err_fh.close()

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if os.path.exists(ready_file):
            try:
                os.remove(ready_file)
            except OSError:
                pass
            try:
                os.remove(err_file)
            except OSError:
                pass
            return proc.pid
        if proc.poll() is not None:
            err_text = ""
            try:
                with open(err_file, "r", encoding="utf-8", errors="replace") as fh:
                    err_text = fh.read().strip()
                os.remove(err_file)
            except OSError:
                pass
            raise RuntimeError(
                f"UDP listener for user={user} ports={ports} exited early ({proc.returncode}): {err_text}"
            )
        time.sleep(0.02)

    try:
        os.kill(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        os.remove(err_file)
    except OSError:
        pass
    raise RuntimeError(f"Timed out waiting for UDP listener for user={user} ports={ports}")


def stop_udp_listener(pid):
    """Stops a synthetic UDP listener and waits until /proc/<pid> disappears completely."""
    if not is_pid_alive(pid):
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        if not is_pid_alive(pid):
            return
        time.sleep(0.02)

    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if not is_pid_alive(pid):
            return
        time.sleep(0.02)


def game_runtimes_running(state):
    """Returns (native_game_running, docker_game_running) from live process state."""
    native_running = False
    for name, unit in state.get("units", {}).items():
        if name.startswith("opscrew-gamesrv-") and unit.get("active") == "active":
            pid = unit.get("pid")
            if pid is None or is_pid_alive(pid):
                native_running = True
                break
    docker_running = False
    for cont in state.get("containers", {}).values():
        if cont.get("service") == "app" and cont.get("state") == "running":
            pid = cont.get("pid")
            if pid is None or is_pid_alive(pid):
                docker_running = True
                break
    return native_running, docker_running


def log_lifecycle(state, runtime, action, target, service=None):
    """Appends one structured lifecycle event (must be called under with_state lock)."""
    native_running, docker_running = game_runtimes_running(state)
    entry = {
        "ts_ns": time.time_ns(),
        "runtime": runtime,
        "action": action,
        "target": target,
        "native_running": native_running,
        "docker_running": docker_running,
    }
    if service is not None:
        entry["service"] = service
    with open(LIFECYCLE_LOG, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, sort_keys=True) + "\n")


def _ancestor_pids_and_cmdlines():
    """Walks /proc/<pid>/stat up to ppid <= 1 (never includes PID 1)."""
    ancestors = []
    cur = os.getppid()
    seen = set()
    while cur > 1 and cur not in seen:
        seen.add(cur)
        try:
            with open(f"/proc/{cur}/stat", "r", encoding="utf-8") as fh:
                stat_str = fh.read()
            rparen = stat_str.rfind(")")
            if rparen == -1:
                break
            fields = stat_str[rparen + 2 :].split()
            ppid = int(fields[1])
            cmdline = ""
            try:
                with open(f"/proc/{cur}/cmdline", "rb") as cf:
                    cmdline = cf.read().replace(b"\x00", b" ").decode("utf-8", errors="replace")
            except OSError:
                pass
            ancestors.append((cur, cmdline))
            cur = ppid
        except OSError:
            break
    return ancestors


def maybe_trigger_kill(tool, args_str):
    """One-shot deterministic SIGKILL of the enclosing host-step shell for interruption tests."""
    if not os.path.exists(KILL_TRIGGER_PATH):
        return

    ancestors = _ancestor_pids_and_cmdlines()
    all_cmdlines = "\n".join(cmd for _, cmd in ancestors)
    should_fire = False
    trigger_info = ""

    _ensure_stub_dir()
    with open(LOCK_PATH, "a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            if not os.path.exists(KILL_TRIGGER_PATH):
                return
            with open(KILL_TRIGGER_PATH, "r", encoding="utf-8") as tf:
                trig = json.load(tf)
            if trig.get("tool") != tool:
                return
            match_sub = trig.get("match", "")
            if match_sub and match_sub not in args_str:
                return
            script_sub = trig.get("script_contains", "")
            if script_sub and script_sub not in all_cmdlines:
                return
            seen = int(trig.get("seen", 0)) + 1
            after = int(trig.get("after", 1))
            if seen >= after:
                os.remove(KILL_TRIGGER_PATH)
                should_fire = True
                trigger_info = f"{tool}:{match_sub}:{script_sub}:seen={seen}\n"
                with open(KILL_FIRED_PATH, "a", encoding="utf-8") as ff:
                    ff.write(trigger_info)
            else:
                trig["seen"] = seen
                tmp = f"{KILL_TRIGGER_PATH}.tmp.{os.getpid()}"
                with open(tmp, "w", encoding="utf-8") as tf:
                    json.dump(trig, tf)
                os.replace(tmp, KILL_TRIGGER_PATH)
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)

    if should_fire:
        # Kill from outermost docker-exec shell down so EXIT traps never run (real SIGKILL).
        for pid, _ in reversed(ancestors):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        os._exit(137)
