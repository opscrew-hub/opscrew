import { IMAGES, shellQuote } from "@opscrew/iac-templates";
import { z } from "zod";
import { PG17_DATA_DIR } from "./postgres-rebuild-host";

/** Only non-secret metadata of the running, stock cluster is bound to the downtime approval. */
export const StockConfig = z.strictObject({
  uid: z.string().regex(/^[1-9]\d{0,9}$/),
  gid: z.string().regex(/^[1-9]\d{0,9}$/),
  inode: z.string().regex(/^\d{1,20}:\d{1,20}:[0-7]{3,4}$/),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  support: z.string().regex(/^[0-9a-f]{64}$/),
});
export type StockConfig = z.infer<typeof StockConfig>;

/** The current release must use the stock executable and its canonical configuration. */
export function inspectStockConfig(id: string): string[] {
  const directory = PG17_DATA_DIR;
  const sql = `SELECT current_setting('hba_file') = '${directory}/pg_hba.conf' AND current_setting('ident_file') = '${directory}/pg_ident.conf' AND current_setting('config_file') = '${directory}/postgresql.conf' AND current_setting('data_directory') = '${directory}';`;
  return [
    `test "$(docker inspect -f '{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{len .Mounts}}' ${id})" = '["docker-entrypoint.sh"] ["postgres"] 1' || exit 75`,
    `test "$(docker exec ${id} psql -XqAt -v ON_ERROR_STOP=1 -U app -d postgres -c ${shellQuote(sql)})" = t || exit 75`,
    `docker exec --user postgres ${id} sh -ec ${shellQuote(`cd "${directory}"; for file in postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf; do test -f "$file" && test ! -L "$file" && test "$(stat -c %u:%g:%h "$file")" = "$(id -u):$(id -g):1" || exit 1; done; if grep -Eiq "^[[:space:]]*include(_dir|_if_exists)?[[:space:]=]" postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf; then exit 1; fi; test -w . && printf "config %s %s %s %s %s\\n" "$(id -u)" "$(id -g)" "$(stat -c %d:%i:%a postgresql.conf)" "$(sha256sum postgresql.conf | cut -d ' ' -f 1)" "$(sha256sum postgresql.auto.conf pg_hba.conf pg_ident.conf | sha256sum | cut -d ' ' -f 1)"`)} || exit 75`,
  ];
}

/** The database account can retire and put back only its own configuration on its own cluster.
 * PG_VERSION remains in place, so the reviewed stock entrypoint never initializes it as empty.
 * renameat2(NOREPLACE) and the directory sync preserve an unambiguous state across crashes. */
export function privateConfigFence(
  source: string,
  window: string,
  config: StockConfig,
  direction: "retire" | "restore",
  /** The source's own image. */
  image: string,
): string {
  if (
    !/^\/srv\/data\/[a-z0-9][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(source) ||
    !/^[a-f0-9]{64}$/.test(window)
  )
    throw new Error("Invalid private PostgreSQL fence.");
  const { uid, gid, inode, digest } = StockConfig.parse(config);
  const mount = shellQuote(`type=bind,source=${source},target=${PG17_DATA_DIR}`);
  const args = `--network none --read-only --cap-drop ALL --security-opt no-new-privileges --user ${uid}:${gid}`;
  const clean = `test "$(cat PG_VERSION)" = 17 && test ! -e postmaster.pid && LC_ALL=C pg_controldata . | grep -Eq "^Database cluster state:[[:space:]]+shut down$"`;
  return [
    `docker run --rm ${args} --mount ${shellQuote(`type=bind,source=${source},target=${PG17_DATA_DIR},readonly`)} -w ${PG17_DATA_DIR} --entrypoint sh ${shellQuote(image)} -ec ${shellQuote(clean)} || exit 1`,
    `docker run -i --rm ${args} --mount ${mount} -w ${PG17_DATA_DIR} --entrypoint python3 ${shellQuote(IMAGES.python.ref)} -I -B - ${window} ${inode} ${digest} ${direction} <<'OPSCREW_STOCK_CONFIG'`,
    CONFIG_RENAME,
    "OPSCREW_STOCK_CONFIG",
  ].join("\n");
}

const CONFIG_RENAME = `import ctypes, hashlib, os, stat, sys

approval, expected_inode, expected_digest, direction = sys.argv[1:]
directory = os.open(".", os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
original = "postgresql.conf"
retained = ".opscrew-postgresql.conf." + approval

def verified(name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return False
    with os.fdopen(fd, "rb") as f:
        s = os.fstat(f.fileno())
        identity = "%d:%d:%o" % (s.st_dev, s.st_ino, stat.S_IMODE(s.st_mode))
        if (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.getuid()
            or s.st_gid != os.getgid() or identity != expected_inode or s.st_size > 16 * 1024 * 1024
            or hashlib.file_digest(f, "sha256").hexdigest() != expected_digest):
            raise RuntimeError("The stock PostgreSQL configuration identity changed.")
    return True

src, dst = (original, retained) if direction == "retire" else (retained, original)
state = (verified(src), verified(dst))
if state == (True, False):
    fn = ctypes.CDLL(None, use_errno=True).renameat2
    if fn(directory, src.encode(), directory, dst.encode(), 1) != 0:
        raise OSError(ctypes.get_errno(), "The stock configuration could not be moved without overwriting.")
elif state != (False, True):
    raise RuntimeError("The stock configuration has an unexpected retention state.")
os.fsync(directory)
if verified(src) or not verified(dst):
    raise RuntimeError("The stock configuration transition could not be verified.")
`;
