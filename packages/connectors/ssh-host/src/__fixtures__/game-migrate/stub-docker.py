#!/usr/bin/python3
"""Stateful docker + docker compose stub backed by real synthetic UDP listeners (T9217)."""
import datetime
import hashlib
import sys

sys.path.insert(0, "/opt/opscrew-gm")
import stub_common as sc


def _container_id(project, service):
    return hashlib.sha256(f"{project}:{service}".encode("utf-8")).hexdigest()[:12]


def _ports_text(bind_ports):
    return ", ".join(f"0.0.0.0:{p}->{p}/udp" for p in bind_ports)


def _reconcile_container(cont):
    if cont.get("state") == "running" and cont.get("pid") is not None:
        if not sc.is_pid_alive(cont["pid"]):
            cont["state"] = "exited"
            cont["ports"] = ""
            cont["pid"] = None


def _format_ps(cont, fmt):
    out = fmt
    out = out.replace("{{.ID}}", cont.get("id", ""))
    out = out.replace("{{.Id}}", cont.get("id", ""))
    out = out.replace("{{.Names}}", cont.get("name", ""))
    out = out.replace("{{.State}}", cont.get("state", ""))
    out = out.replace("{{.Ports}}", cont.get("ports", ""))
    out = out.replace('{{.Label "com.docker.compose.service"}}', cont.get("service", ""))
    out = out.replace('{{.Label "com.docker.compose.project"}}', cont.get("project", ""))
    return out


def _handle_ps(args):
    show_all = False
    quiet = False
    fmt = None
    filters = {}
    i = 0
    while i < len(args):
        a = args[i]
        if a in ("-a", "--all"):
            show_all = True
            i += 1
        elif a in ("-q", "--quiet"):
            quiet = True
            i += 1
        elif a == "-aq" or a == "-qa":
            show_all = True
            quiet = True
            i += 1
        elif a in ("--filter", "-f") and i + 1 < len(args):
            expr = args[i + 1]
            if expr.startswith("label="):
                kv = expr[len("label=") :]
                if "=" in kv:
                    k, v = kv.split("=", 1)
                    filters[k] = v
            i += 2
        elif a.startswith("--filter="):
            expr = a.split("=", 1)[1]
            if expr.startswith("label="):
                kv = expr[len("label=") :]
                if "=" in kv:
                    k, v = kv.split("=", 1)
                    filters[k] = v
            i += 1
        elif a == "--format" and i + 1 < len(args):
            fmt = args[i + 1]
            i += 2
        elif a.startswith("--format="):
            fmt = a.split("=", 1)[1]
            i += 1
        else:
            i += 1

    def op(state):
        lines = []
        for key in sorted(state.get("containers", {}).keys()):
            cont = state["containers"][key]
            _reconcile_container(cont)
            if not show_all and cont.get("state") != "running":
                continue
            if "com.docker.compose.project" in filters:
                if cont.get("project") != filters["com.docker.compose.project"]:
                    continue
            if "com.docker.compose.service" in filters:
                if cont.get("service") != filters["com.docker.compose.service"]:
                    continue
            if fmt is not None:
                lines.append(_format_ps(cont, fmt))
            elif quiet:
                lines.append(cont.get("id", ""))
            else:
                lines.append(f"{cont.get('id', '')}\t{cont.get('name', '')}\t{cont.get('state', '')}")
        return lines, False

    for line in sc.with_state(op):
        print(line)
    sc.maybe_trigger_kill("docker", "ps " + " ".join(args))
    return 0


def _handle_inspect(args):
    fmt = "{{.Id}}"
    targets = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--format" and i + 1 < len(args):
            fmt = args[i + 1]
            i += 2
        elif a.startswith("--format="):
            fmt = a.split("=", 1)[1]
            i += 1
        elif not a.startswith("-"):
            targets.append(a)
            i += 1
        else:
            i += 1

    def op(state):
        out = []
        for target in targets:
            found = None
            for cont in state.get("containers", {}).values():
                if cont.get("name") == target or cont.get("id") == target:
                    found = cont
                    break
            if found is None:
                return None, False
            line = fmt
            line = line.replace("{{.Id}}", found.get("id", ""))
            line = line.replace("{{.State.StartedAt}}", found.get("started_at", ""))
            line = line.replace("{{.RestartCount}}", str(found.get("restart_count", 0)))
            out.append(line)
        return out, False

    lines = sc.with_state(op)
    if lines is None:
        return 1
    for line in lines:
        print(line)
    return 0


def _handle_image_inspect(args):
    targets = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--format" and i + 1 < len(args):
            i += 2
        elif a.startswith("--format="):
            i += 1
        elif not a.startswith("-"):
            targets.append(a)
            i += 1
        else:
            i += 1

    def op(state):
        out = []
        images = state.get("images", {})
        for t in targets:
            env_list = images.get(t)
            if env_list is None:
                return None, False
            out.extend(env_list)
        return out, False

    lines = sc.with_state(op)
    if lines is None:
        return 1
    for line in lines:
        print(line)
    return 0


def _stop_container(state, cont):
    _reconcile_container(cont)
    was_running = cont.get("state") == "running"
    pid = cont.get("pid")
    if pid is not None:
        sc.stop_udp_listener(pid)
    cont["pid"] = None
    cont["ports"] = ""
    cont["state"] = "exited"
    if was_running:
        svc = cont.get("service", "")
        sc.log_lifecycle(state, "docker", "stop", f"{cont.get('project')}:{svc}", service=svc)


def _handle_rm(args):
    targets = [a for a in args if not a.startswith("-")]

    def op(state):
        containers = state.setdefault("containers", {})
        to_delete = []
        for key, cont in containers.items():
            if cont.get("id") in targets or cont.get("name") in targets:
                _stop_container(state, cont)
                to_delete.append(key)
        for key in to_delete:
            del containers[key]
        return to_delete, bool(to_delete)

    removed = sc.with_state(op)
    for k in removed:
        print(k)
    sc.maybe_trigger_kill("docker", "rm " + " ".join(args))
    return 0


def _handle_compose(args):
    project = "default"
    i = 0
    while i < len(args):
        a = args[i]
        if a in ("-p", "--project-name") and i + 1 < len(args):
            project = args[i + 1]
            i += 2
        elif a in ("-f", "--file") and i + 1 < len(args):
            i += 2
        elif a.startswith("-"):
            i += 1
        else:
            break

    if i >= len(args):
        return 0
    subcmd = args[i]
    rest = args[i + 1 :]

    if subcmd == "rm":
        services = [a for a in rest if not a.startswith("-")]

        def op(state):
            containers = state.setdefault("containers", {})
            changed = False
            for svc in services:
                key = f"{project}:{svc}"
                if key in containers:
                    _stop_container(state, containers[key])
                    del containers[key]
                    changed = True
            return 0, changed

        rc = sc.with_state(op)
        sc.maybe_trigger_kill("docker", "compose " + " ".join(args))
        return rc

    if subcmd == "stop":
        services = [a for a in rest if not a.startswith("-")]

        def op(state):
            containers = state.setdefault("containers", {})
            changed = False
            for svc in services:
                key = f"{project}:{svc}"
                if key in containers:
                    _stop_container(state, containers[key])
                    changed = True
            return 0, changed

        rc = sc.with_state(op)
        sc.maybe_trigger_kill("docker", "compose " + " ".join(args))
        return rc

    if subcmd == "up":
        no_start = "--no-start" in rest
        services = [a for a in rest if not a.startswith("-")]

        def op(state):
            containers = state.setdefault("containers", {})
            now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            for svc in services:
                key = f"{project}:{svc}"
                existing = containers.get(key)
                if existing is not None:
                    _reconcile_container(existing)
                cid = _container_id(project, svc)
                cname = f"{project}-{svc}-1"
                if no_start:
                    if existing is None:
                        containers[key] = {
                            "id": cid,
                            "name": cname,
                            "project": project,
                            "service": svc,
                            "state": "created",
                            "ports": "",
                            "bind_ports": [],
                            "pid": None,
                            "started_at": "",
                            "restart_count": 0,
                        }
                    continue

                if existing is not None and existing.get("state") == "running":
                    continue

                if svc == "app":
                    bind_ports = list(state.get("docker_app_ports", {}).get(project, []))
                    try:
                        pid = sc.start_udp_listener("deploy", bind_ports)
                    except RuntimeError as exc:
                        return (1, f"{exc}\n"), False
                    containers[key] = {
                        "id": cid,
                        "name": cname,
                        "project": project,
                        "service": svc,
                        "state": "running",
                        "ports": _ports_text(bind_ports),
                        "bind_ports": bind_ports,
                        "pid": pid,
                        "started_at": now_iso,
                        "restart_count": 0,
                    }
                    sc.log_lifecycle(state, "docker", "start", key, service=svc)
                else:
                    containers[key] = {
                        "id": cid,
                        "name": cname,
                        "project": project,
                        "service": svc,
                        "state": "running",
                        "ports": "",
                        "bind_ports": [],
                        "pid": None,
                        "started_at": now_iso,
                        "restart_count": 0,
                    }
                    sc.log_lifecycle(state, "docker", "start", key, service=svc)
            return (0, ""), True

        rc, err = sc.with_state(op)
        if err:
            sys.stderr.write(err)
        if rc == 0:
            sc.maybe_trigger_kill("docker", "compose " + " ".join(args))
        return rc

    return 0


def main():
    args = sys.argv[1:]
    if not args:
        return 0
    cmd = args[0]
    if cmd == "ps":
        return _handle_ps(args[1:])
    if cmd == "inspect":
        return _handle_inspect(args[1:])
    if cmd == "image" and len(args) >= 2 and args[1] == "inspect":
        return _handle_image_inspect(args[2:])
    if cmd == "rm":
        return _handle_rm(args[1:])
    if cmd == "compose":
        return _handle_compose(args[1:])
    return 0


if __name__ == "__main__":
    sys.exit(main())
