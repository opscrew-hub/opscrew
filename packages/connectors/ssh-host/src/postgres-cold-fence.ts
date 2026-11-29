import { canonicalJson, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import type { StepScripts } from "./steps";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.string().regex(/^\d{1,20}:\d{1,20}:\d{1,10}:[0-7]{3,4}$/);
export const ColdRestoreIdentitySchema = z.strictObject({
  dataRoot: identity,
  parent: z.union([identity, z.literal("absent")]),
  uid: z.string().regex(/^[1-9]\d{0,9}$/),
});
const ColdFenceIdentitySchema = ColdRestoreIdentitySchema.extend({
  parent: identity.refine((value) => {
    const parts = value.split(":");
    return parts[2] === "0" && (Number.parseInt(parts[3] ?? "", 8) & 0o022) === 0;
  }),
});
const Scope = ColdFenceIdentitySchema.extend({
  app: AppNameSchema,
  service: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  rehearsal: digest,
  machine: digest,
  compose: digest,
  archive: digest,
  snapshot: z.string().regex(/^[0-9A-Za-z]+$/),
});
export type PostgresColdFence = z.infer<typeof Scope>;

export function postgresColdFencePlan(scope: PostgresColdFence): HostPlan {
  const params = Scope.parse(scope);
  const { app, service } = params;
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [
      {
        id: "postgres-cold-fence",
        scope: "app",
        state: "change",
        params,
        title: `Install a root-owned marker at /srv/data/${app}/${service} on the empty replacement server so an old deployment cannot start an empty database. Prepare the private restore directory for the deploy login. Restore of the selected backup requires a separate approval.`,
      },
    ],
  };
}

export function postgresColdFenceScripts(plan: HostPlan, step: HostStep): StepScripts {
  const p = Scope.parse(step.params);
  if (
    plan.purpose !== "setup" ||
    plan.app !== p.app ||
    step.id !== "postgres-cold-fence" ||
    step.scope !== "app" ||
    plan.steps.length !== 1 ||
    canonicalJson(plan.steps[0]) !== canonicalJson(step)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Review the replacement database fence as a separate host plan for its own app.",
    );
  }
  const args = [
    p.app,
    p.service,
    p.snapshot,
    p.rehearsal,
    p.machine,
    p.compose,
    p.archive,
    p.dataRoot,
    p.parent,
    p.uid,
  ].join(" ");
  const run = (mode: "inspect" | "install" | "verify") =>
    `python3 -I -B - ${mode} ${args} <<'OPSCREW_COLD_FENCE'\n${PROGRAM}\nOPSCREW_COLD_FENCE`;
  return {
    check: run("inspect"),
    apply: run("install"),
    verify: run("verify"),
    doing: "installing the approved replacement database fence",
    timeoutMs: 30 * 60_000,
  };
}

const writerCheck = String.raw`def docker(*arguments):
    return subprocess.run(["/usr/bin/docker", *arguments], check=True, capture_output=True, timeout=45).stdout

def no_writers():
    sensitive = ("/srv/data/"+app+"/"+service,) if source_only else ("/srv/data/"+app, "/srv/data/"+slot_name, "/srv/apps/"+app)
    template = '{"project":{{json (index .Config.Labels "com.docker.compose.project")}},"status":{{json .State.Status}},"restart":{{json .HostConfig.RestartPolicy.Name}},"mounts":{{json .Mounts}}}'
    ids = docker("ps", "-aq", "--no-trunc").decode("ascii").split()
    for cid in ids:
        c = json.loads(docker("inspect", "--format", template, cid))
        if c["status"] in ("exited","created","dead") and c["restart"] in ("no","",None): continue
        if not source_only: insist(c["project"] != app)
        for mount in c["mounts"] or []:
            if mount["Type"] != "bind" or not mount["RW"]: continue
            src = os.path.realpath(mount["Source"])
            insist(all(os.path.commonpath([src, path]) not in (src, path) for path in sensitive))`;

/** Fixed, read-only Docker inventory used by the deploy login as well as the protected host step. */
export const coldPostgresWriterCheck = `import json, os, subprocess, sys
app, service = sys.argv[1:3]
source_only = sys.argv[3:] == ["source-only"]
slot_name = ".opscrew-rebuild."+app+"."+service
def insist(condition):
    if not condition: sys.exit("An app writer still has access to the replacement database location.")
${writerCheck}
no_writers()
`;

const PROGRAM = String.raw`import fcntl, hashlib, json, os, pwd, stat, subprocess, sys, tempfile

action, app, service, snapshot, rehearsal, machine, compose, archive, data_id, parent_id, uid = sys.argv[1:]
uid = int(uid)
source_only = False
directory = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
regular = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
marker = ("opscrew:cold-generation:private-" + rehearsal + "\n").encode("ascii")
slot_name = ".opscrew-rebuild." + app + "." + service

def insist(condition):
    if not condition:
        sys.exit("The approved replacement host, backup or empty database location changed. Review the restore again.")

def meta(fd):
    s = os.fstat(fd)
    return "%s:%s:%s:%o" % (s.st_dev, s.st_ino, s.st_uid, stat.S_IMODE(s.st_mode))

def entry(fd, name):
    try: return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError: return None

def hash_file(fd, name, owner, expected):
    with os.fdopen(os.open(name, regular, dir_fd=fd), "rb") as file:
        s = os.fstat(file.fileno())
        insist(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid == owner)
        h = hashlib.sha256()
        while block := file.read(1024*1024):
            h.update(block)
        insist(h.hexdigest() == expected)

${writerCheck}

def inspect_slot():
    state = entry(data, slot_name)
    if state is None: return False
    fd = os.open(slot_name, directory, dir_fd=data)
    s = os.fstat(fd)
    insist(s.st_dev == os.fstat(data).st_dev and s.st_uid == uid and stat.S_IMODE(s.st_mode) == 0o700 and not os.listdir(fd))
    os.close(fd)
    return True

def inspect_marker():
    state = entry(parent, service)
    if state is None: return False
    insist(stat.S_ISREG(state.st_mode) and state.st_nlink == 1 and state.st_uid == 0 and stat.S_IMODE(state.st_mode) == 0o444)
    with os.fdopen(os.open(service, regular, dir_fd=parent), "rb") as file:
        insist(file.read(len(marker)+1) == marker)
    return True

srv = os.open("/srv", directory)
data = os.open("data", directory, dir_fd=srv)
apps = os.open("apps", directory, dir_fd=srv)
project = os.open(app, directory, dir_fd=apps)
parent = os.open(app, directory, dir_fd=data)
account = pwd.getpwnam("deploy")
insist(account.pw_uid == uid and os.fstat(project).st_uid == uid and meta(data) == data_id and meta(parent) == parent_id)
insist(os.fstat(data).st_uid in (0,uid) and not (os.fstat(data).st_mode & 0o022))
insist(os.fstat(parent).st_uid == 0 and not (os.fstat(parent).st_mode & 0o022) and os.fstat(parent).st_dev == os.fstat(data).st_dev)
# Share the normal deployment/restore lock. The deploy login owns it; never create or open an arbitrary target as root.
if action == "install":
    os.setegid(account.pw_gid)
    os.seteuid(uid)
    lock = os.open(".start.lock", os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_NONBLOCK, 0o600, dir_fd=project)
    os.seteuid(0)
    os.setegid(0)
    ls = os.fstat(lock)
    insist(stat.S_ISREG(ls.st_mode) and ls.st_uid == uid and ls.st_nlink == 1)
    fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)

etc = os.open("/etc", directory)
hash_file(etc, "machine-id", 0, machine)
hash_file(project, "compose.yaml", uid, compose)
snapshots = os.open(".snapshots", directory, dir_fd=project)
chosen = os.open(snapshot, directory, dir_fd=snapshots)
hash_file(chosen, service+".dump", uid, archive)
no_writers()
has_marker, has_slot = inspect_marker(), inspect_slot()
if action == "inspect":
    print("state="+("in-place" if has_marker and has_slot else "change"))
elif action == "verify":
    insist(has_marker and has_slot)
elif action == "install":
    if not has_marker:
        # A complete marker becomes visible in one no-overwrite link operation. A partial write cannot fence the wrong bytes.
        with tempfile.NamedTemporaryFile(dir="/proc/self/fd/"+str(parent), prefix=".opscrew-stock-") as file:
            file.write(marker)
            file.flush()
            os.fchmod(file.fileno(), 0o444)
            os.fsync(file.fileno())
            # The protected, inode-bound parent allows only root to rename this fresh temporary.
            os.link(file.name, service, dst_dir_fd=parent, follow_symlinks=False)
        os.fsync(parent)
    if not has_slot:
        # Never chown anything in a parent the deploy login could rename.
        if os.fstat(data).st_uid == uid:
            os.setegid(account.pw_gid)
            os.seteuid(uid)
            os.mkdir(slot_name, mode=0o700, dir_fd=data)
            os.seteuid(0)
            os.setegid(0)
        else:
            import ctypes
            temporary = tempfile.mkdtemp(dir="/proc/self/fd/"+str(data), prefix=".opscrew-slot-")
            try:
                slot = os.open(temporary, directory)
                os.fchown(slot, uid, account.pw_gid)
                os.fsync(slot)
                os.close(slot)
                libc = ctypes.CDLL(None, use_errno=True)
                insist(libc.renameat2(data, os.fsencode(os.path.basename(temporary)), data, os.fsencode(slot_name), 1) == 0)
            finally:
                if os.path.lexists(temporary): os.rmdir(temporary)
        os.fsync(data)
    insist(meta(parent) == meta(os.open(app, directory, dir_fd=data)))
    insist(inspect_marker() and inspect_slot())
else:
    insist(False)
`;
