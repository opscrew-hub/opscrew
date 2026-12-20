#!/usr/bin/python3
"""Stateful systemctl stub backed by real synthetic UDP listeners for Feature 092 (T9217)."""
import os
import re
import sys
import time

sys.path.insert(0, "/opt/opscrew-gm")
import stub_common as sc

SYSTEMD_DIR = "/etc/systemd/system"


def _parse_unit_user(unit_name):
    path = os.path.join(SYSTEMD_DIR, unit_name)
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                for line in fh:
                    m = re.match(r"^\s*User=(\S+)\s*$", line)
                    if m:
                        return m.group(1)
        except OSError:
            pass
    m = re.match(r"^opscrew-gamesrv-(.+)\.service$", unit_name)
    if m:
        return f"gamesrv-{m.group(1)}"
    return "root"


def _app_of_game_unit(unit_name):
    m = re.match(r"^opscrew-gamesrv-(.+)\.service$", unit_name)
    return m.group(1) if m else None


def _get_or_init_unit(state, unit_name):
    units = state.setdefault("units", {})
    if unit_name in units:
        return units[unit_name]
    unit_path = os.path.join(SYSTEMD_DIR, unit_name)
    load = "loaded" if os.path.isfile(unit_path) else "not-found"
    app = _app_of_game_unit(unit_name)
    ports = list(state.get("app_ports", {}).get(app, [])) if app else []
    return {
        "load": load,
        "active": "inactive",
        "enabled": "disabled",
        "failed": False,
        "pid": None,
        "user": _parse_unit_user(unit_name),
        "ports": ports,
        "restarts": 0,
        "active_enter_usec": 0,
    }


def _reconcile_unit(unit):
    if unit.get("active") == "active" and unit.get("pid") is not None:
        if not sc.is_pid_alive(unit["pid"]):
            unit["active"] = "inactive"
            unit["pid"] = None


def _start_unit(state, unit_name):
    unit = _get_or_init_unit(state, unit_name)
    _reconcile_unit(unit)
    if unit.get("load") == "masked":
        return 1, f"Failed to start {unit_name}: Unit {unit_name} is masked.\n", False
    unit_path = os.path.join(SYSTEMD_DIR, unit_name)
    if os.path.isfile(unit_path):
        unit["load"] = "loaded"
    if unit.get("active") != "active":
        app = _app_of_game_unit(unit_name)
        if app is not None:
            ports = unit.get("ports") or list(state.get("app_ports", {}).get(app, []))
            user = unit.get("user") or _parse_unit_user(unit_name)
            unit["ports"] = ports
            unit["user"] = user
            try:
                pid = sc.start_udp_listener(user, ports)
            except RuntimeError as exc:
                return 1, f"{exc}\n", False
            unit["pid"] = pid
            unit["active"] = "active"
            unit["failed"] = False
            unit["active_enter_usec"] = int(time.monotonic() * 1_000_000)
            state["units"][unit_name] = unit
            sc.log_lifecycle(state, "native", "start", unit_name)
        else:
            unit["active"] = "active"
            unit["failed"] = False
            unit["active_enter_usec"] = int(time.monotonic() * 1_000_000)
            state["units"][unit_name] = unit
            sc.log_lifecycle(state, "native-agent", "start", unit_name)
        return 0, "", True
    state["units"][unit_name] = unit
    return 0, "", True


def _stop_unit(state, unit_name):
    unit = _get_or_init_unit(state, unit_name)
    _reconcile_unit(unit)
    was_active = unit.get("active") == "active"
    pid = unit.get("pid")
    if pid is not None:
        sc.stop_udp_listener(pid)
    unit["pid"] = None
    unit["active"] = "inactive"
    state["units"][unit_name] = unit
    if was_active:
        runtime = "native" if _app_of_game_unit(unit_name) is not None else "native-agent"
        sc.log_lifecycle(state, runtime, "stop", unit_name)
    return 0, "", True


def main():
    args = sys.argv[1:]
    if not args:
        return 0

    cmd = args[0]
    rest = args[1:]

    if cmd == "daemon-reload":
        return 0

    if cmd == "is-active":
        quiet = "--quiet" in rest or "-q" in rest
        unit_name = next((a for a in rest if not a.startswith("-")), "")

        def op(state):
            u = _get_or_init_unit(state, unit_name)
            _reconcile_unit(u)
            return u.get("active", "inactive"), False

        active = sc.with_state(op)
        if not quiet:
            print(active)
        return 0 if active == "active" else 3

    if cmd == "is-enabled":
        quiet = "--quiet" in rest or "-q" in rest
        unit_name = next((a for a in rest if not a.startswith("-")), "")

        def op(state):
            u = _get_or_init_unit(state, unit_name)
            if u.get("load") == "masked":
                return "masked", False
            return u.get("enabled", "disabled"), False

        enabled = sc.with_state(op)
        if not quiet:
            print(enabled)
        return 0 if enabled == "enabled" else 1

    if cmd == "is-failed":
        quiet = "--quiet" in rest or "-q" in rest
        unit_name = next((a for a in rest if not a.startswith("-")), "")

        def op(state):
            u = _get_or_init_unit(state, unit_name)
            return bool(u.get("failed", False)), False

        failed = sc.with_state(op)
        if not quiet:
            print("failed" if failed else "inactive")
        return 0 if failed else 1

    if cmd == "show":
        props = []
        value_only = False
        unit_name = ""
        i = 0
        while i < len(rest):
            a = rest[i]
            if a == "-p" and i + 1 < len(rest):
                props.append(rest[i + 1])
                i += 2
            elif a.startswith("--property="):
                props.append(a.split("=", 1)[1])
                i += 1
            elif a == "--value":
                value_only = True
                i += 1
            elif not a.startswith("-"):
                unit_name = a
                i += 1
            else:
                i += 1

        def op(state):
            u = _get_or_init_unit(state, unit_name)
            _reconcile_unit(u)
            if u.get("load") != "masked":
                unit_path = os.path.join(SYSTEMD_DIR, unit_name)
                u["load"] = "loaded" if os.path.isfile(unit_path) else "not-found"
            return dict(u), False

        u = sc.with_state(op)
        values = {
            "LoadState": u.get("load", "not-found"),
            "ActiveState": u.get("active", "inactive"),
            "SubState": "exited" if u.get("active") == "active" else "dead",
            "NRestarts": str(u.get("restarts", 0)),
            "ActiveEnterTimestampMonotonic": str(u.get("active_enter_usec", 0)),
        }
        for p in props:
            val = values.get(p, "")
            if value_only:
                print(val)
            else:
                print(f"{p}={val}")
        return 0

    if cmd in ("start", "stop", "enable", "disable", "mask", "unmask"):
        now_flag = "--now" in rest
        unit_name = next((a for a in rest if not a.startswith("-")), "")

        def op(state):
            if cmd == "start":
                rc, err, dirty = _start_unit(state, unit_name)
                return (rc, err), dirty
            if cmd == "stop":
                rc, err, dirty = _stop_unit(state, unit_name)
                return (rc, err), dirty
            if cmd == "mask":
                u = _get_or_init_unit(state, unit_name)
                u["load"] = "masked"
                u["enabled"] = "masked"
                state["units"][unit_name] = u
                return (0, ""), True
            if cmd == "unmask":
                u = _get_or_init_unit(state, unit_name)
                unit_path = os.path.join(SYSTEMD_DIR, unit_name)
                u["load"] = "loaded" if os.path.isfile(unit_path) else "not-found"
                if u.get("enabled") == "masked":
                    u["enabled"] = "disabled"
                state["units"][unit_name] = u
                return (0, ""), True
            if cmd == "enable":
                u = _get_or_init_unit(state, unit_name)
                if u.get("load") == "masked":
                    return (1, f"Failed to enable unit: Unit {unit_name} is masked.\n"), False
                unit_path = os.path.join(SYSTEMD_DIR, unit_name)
                if os.path.isfile(unit_path):
                    u["load"] = "loaded"
                u["enabled"] = "enabled"
                state["units"][unit_name] = u
                if now_flag:
                    rc, err, _ = _start_unit(state, unit_name)
                    return (rc, err), True
                return (0, ""), True
            if cmd == "disable":
                u = _get_or_init_unit(state, unit_name)
                if u.get("load") != "masked":
                    u["enabled"] = "disabled"
                state["units"][unit_name] = u
                if now_flag:
                    rc, err, _ = _stop_unit(state, unit_name)
                    return (rc, err), True
                return (0, ""), True
            return (0, ""), False

        rc, err = sc.with_state(op)
        if err:
            sys.stderr.write(err)
        if rc == 0:
            sc.maybe_trigger_kill("systemctl", " ".join(args))
        return rc

    return 0


if __name__ == "__main__":
    sys.exit(main())
