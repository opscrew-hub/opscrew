import { IMAGES, shellQuote } from "@opscrew/iac-templates";
import { AppNameSchema } from "@opscrew/plan-schema";

/**
 * Exchange a stopped cluster with a regular marker in one Linux filesystem operation. A stale
 * Compose file still pointing at the old source gets a bind-mount error, even after a reboot.
 * The original remains an intact directory at the sibling path. Both directions are idempotent.
 * The caller owns the deployment lock and must prohibit restore once the target may accept writes.
 */
export function sourceFence(
  app: string,
  service: string,
  sourceId: string,
  approvalHash: string,
  direction: "retire" | "restore",
): string {
  if (
    !AppNameSchema.safeParse(app).success ||
    !/^[a-z][a-z0-9-]*$/.test(service) ||
    ![sourceId, approvalHash].every((s) => /^[0-9a-f]{64}$/.test(s))
  ) {
    throw new Error("Invalid PostgreSQL source fence identity.");
  }
  const directory = `/srv/data/${app}`;
  const source = shellQuote(sourceId);
  const parent = shellQuote(directory);
  // The container's settings are read by field only. No environment or credentials are read.
  return [
    "set -eu",
    // Compose can replace the stopped source container while creating (but not starting) its
    // successor. Its sealed original directory still carries the approved source id.
    ...(direction === "restore"
      ? [
          `ids="$(docker ps -aq --no-trunc)" || exit 1; if printf '%s\\n' "$ids" | grep -Fxq ${source}; then`,
        ]
      : []),
    `test "$(docker inspect -f '{{.Id}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' ${source})" = "${sourceId} false no" || exit 1`,
    `test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}:{{.Source}}{{end}}{{end}}' ${source})" = ${shellQuote("bind:" + directory + "/" + service)} || exit 1`,
    ...(direction === "restore" ? ["fi"] : []),
    `test "$(readlink -f ${parent})" = ${parent} || exit 1`,
    `docker run -i --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges --mount ${shellQuote(`type=bind,source=${directory},target=/clusters`)} --entrypoint python3 ${shellQuote(IMAGES.python.ref)} -I -B - ${shellQuote(service)} ${source} ${shellQuote(approvalHash)} ${direction} <<'OPSCREW_SOURCE_FENCE'`,
    SOURCE_EXCHANGE,
    "OPSCREW_SOURCE_FENCE",
  ].join("\n");
}

const SOURCE_EXCHANGE = `import ctypes
import os
import stat
import sys

service, source_id, approved, direction = sys.argv[1:]
saved = service + ".original-" + approved
marker = ("opscrew:postgres-source-fence:v1 " + source_id + " " + approved + "\\n").encode("ascii")
parent = os.open("/clusters", os.O_DIRECTORY | os.O_RDONLY)

def kind(name):
    try:
        meta = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return "absent"
    if stat.S_ISDIR(meta.st_mode):
        if meta.st_dev != os.fstat(parent).st_dev:
            raise RuntimeError("data directory is on another filesystem")
        path = os.path.join("/clusters", name)
        if os.path.lexists(os.path.join(path, "postmaster.pid")):
            raise RuntimeError("cluster is still running or has an unclean shutdown")
        fd = os.open(os.path.join(path, "PG_VERSION"), os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as version:
            if version.read(16) != b"17\\n":
                raise RuntimeError("unexpected cluster version")
        return "cluster"
    if stat.S_ISREG(meta.st_mode) and stat.S_IMODE(meta.st_mode) == 0o600 and meta.st_nlink == 1:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
        with os.fdopen(fd, "rb") as contents:
            if contents.read(len(marker) + 1) == marker:
                return "fence"
    raise RuntimeError("unrecognized source or recovery destination")

state = (kind(service), kind(saved))
if direction == "retire" and state == ("cluster", "absent"):
    fd = os.open(saved, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    with os.fdopen(fd, "wb") as stream:
        stream.write(marker)
        stream.flush()
        os.fsync(stream.fileno())
    os.fsync(parent)
    state = ("cluster", "fence")
initial = ("cluster", "fence") if direction == "retire" else ("fence", "cluster")
final = tuple(reversed(initial))
if state == initial:
    # renameat2(RENAME_EXCHANGE) either swaps both entries or leaves both as they were.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(parent, service.encode(), parent, saved.encode(), 2) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    os.fsync(parent)
elif state != final:
    raise RuntimeError("source and recovery directory do not match the approved transition")
if (kind(service), kind(saved)) != final:
    raise RuntimeError("source fence verification failed")
print(direction, approved)
`;
