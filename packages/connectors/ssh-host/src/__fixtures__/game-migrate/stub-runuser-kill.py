#!/usr/bin/python3
"""Pass-through wrapper for real /usr/sbin/runuser used ONLY during mid-phase kill tests (T9217).

Executes real /usr/sbin/runuser verbatim (preserving stdin/stdout/stderr/exit code), then checks
stub_common.maybe_trigger_kill("runuser", ...) so interruption tests can deterministically SIGKILL
an apply script right after a specific real runuser operation (e.g. tar -cf or tar -xf).
"""
import subprocess
import sys

sys.path.insert(0, "/opt/opscrew-gm")
import stub_common as sc


def main():
    args = sys.argv[1:]
    res = subprocess.run(["/usr/sbin/runuser", *args], check=False)
    if res.returncode == 0:
        sc.maybe_trigger_kill("runuser", " ".join(args))
    return res.returncode


if __name__ == "__main__":
    sys.exit(main())
