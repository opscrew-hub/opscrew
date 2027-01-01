// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation and shell syntax in expected contents, not JavaScript templates.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { DRILL_RECORD_PREFIX, drillRecord } from "../drill/record";
import { PORTAINER_OFFSITE_VARIABLES } from "../offsite";
import { IMAGES, TOOLS, toolDownloadUrl } from "../pins";
import { shellQuote } from "../runtime/services";
import { withFiles, withSqlite } from "../workflow/__fixtures__/plans";
import { FAKE_DF, shWorks } from "../workflow/__fixtures__/sh";
import { SQLITE_COPY } from "../workflow/snapshots";
import { portainerTestPlan } from "./__fixtures__/plans";
import {
  fillPortainerStack,
  NO_VERSION_MARK,
  PORTAINER_IMAGE_PLACEHOLDER,
  PORTAINER_RELEASE_PLACEHOLDER,
  portainerServiceEnvironment,
  portainerSnapshotParts,
  portainerSnapshotsVolume,
  portainerStackEnvKeys,
  portainerStackVolumes,
  renderPortainerStack,
} from "./index";

type Service = {
  image?: string;
  user?: string;
  restart?: string;
  environment?: Record<string, string>;
  entrypoint?: string[];
  volumes?: string[];
  depends_on?: Record<string, { condition: string }>;
  network_mode?: string;
  networks?: string[];
  mem_limit?: string;
};
type Stack = { services: Record<string, Service>; volumes: Record<string, unknown> };

const ctx = testContext({ acmeEmail: "ops@example.com" });
const IMAGE = `ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`;

/**
 * `shop` on Portainer with PostgreSQL (`db`), Valkey in queue mode (`queue`), a RabbitMQ (stop-only),
 * SQLite in `data`, a release command, and `fields` over the plan.
 */
function snapshotPlan(fields: Record<string, unknown> = {}): DeployPlan {
  const base = withSqlite(
    portainerTestPlan({ postgres: true, releaseCommand: "npm run migrate" }),
    { dir: "data" },
  );
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      build: {
        builder: "railpack",
        chosen: "auto",
        reason: "test",
        runtime: { language: "node", version: "24" },
        probe: "node",
      },
    },
    services: [
      ...base.services,
      {
        name: "queue",
        kind: "valkey",
        version: "8",
        memoryMb: 128,
        enabled: true,
        options: { mode: "queue" },
        reason: "Jobs.",
        licence: "BSD-3-Clause",
      },
      {
        name: "rabbitmq",
        kind: "rabbitmq",
        version: "4.3",
        memoryMb: 512,
        enabled: true,
        options: {},
        reason: "Events.",
        licence: "MPL-2.0",
      },
    ],
    ...fields,
  });
}

/** `plan` in the staging environment. */
function staging(plan: DeployPlan, fields: Record<string, unknown> = {}): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    environment: { name: "staging" },
    app: { ...plan.app, name: `${plan.app.name}-staging` },
    ...fields,
  });
}

function render(plan: DeployPlan): { content: string; stack: Stack } {
  const { content } = renderPortainerStack(plan, ctx);
  return { content, stack: parse(content) as Stack };
}

/** The shell script of a service's `sh -c` entrypoint, as the container's shell sees it. */
function script(service: Service | undefined): string {
  const text = service?.entrypoint?.[2];
  if (text === undefined) throw new Error("The service runs no shell script.");
  return text.replaceAll("$$", "$");
}

/** Whether `sh -n` parses `text` (skipped where no POSIX sh is on the PATH). */
function shParses(text: string): boolean {
  const result = spawnSync("sh", ["-n"], { input: text, encoding: "utf8" });
  if (result.error !== undefined) return true;
  if (result.status !== 0) throw new Error(result.stderr);
  return true;
}

const scheduledPlan = snapshotPlan({ snapshots: { schedule: { every: "12h", keep: 5 } } });
const scheduled = render(scheduledPlan);

describe("the scheduled snapshots in a stack", () => {
  it("runs one loop per online part and the snapshots service, never a stop-only kind (D3)", () => {
    const names = Object.keys(scheduled.stack.services);
    // Then the snapshot before each release's, which prod takes by default.
    expect(names.filter((name) => name.startsWith("snapshot"))).toEqual([
      "snapshots-db",
      "snapshots-queue",
      "snapshots-sqlite",
      "snapshots",
      "snapshot-db",
      "snapshot-queue",
      "snapshot-sqlite",
      "snapshot",
    ]);
    expect(names).not.toContain("snapshots-rabbitmq");
  });

  it("copies each service from its own pinned image, with its environment and data read-only", () => {
    const db = scheduled.stack.services["snapshots-db"];
    expect(db?.image).toBe(IMAGES.postgres.ref);
    expect(db?.user).toBe("0:0");
    expect(db?.restart).toBe("unless-stopped");
    expect(db?.environment).toEqual({
      POSTGRES_USER: "${OPSCREW_DB_USER}",
      POSTGRES_DB: "${OPSCREW_DB_NAME}",
      POSTGRES_PASSWORD: "${OPSCREW_DB_PASSWORD}",
      OPSCREW_SNAPSHOT_EVERY: "43200",
    });
    expect(db?.volumes).toEqual(["db_data:/var/lib/postgresql/data:ro", "snapshots:/snapshots"]);
    expect(db?.depends_on).toEqual({ db: { condition: "service_healthy" } });
    expect(db?.networks).toEqual(["internal"]);
    expect(script(db)).toContain(
      'export PGPASSWORD="$POSTGRES_PASSWORD" && pg_dump -h db -U app -Fc -f "$t" app',
    );
    const queue = scheduled.stack.services["snapshots-queue"];
    expect(queue?.image).toBe(IMAGES.valkey.ref);
    expect(script(queue)).toContain(
      'export REDISCLI_AUTH="$VALKEY_PASSWORD" && valkey-cli -h queue --rdb "$t"',
    );
    expect(queue?.volumes).toEqual(["queue_data:/data:ro", "snapshots:/snapshots"]);
  });

  it("copies the SQLite volume as sqlite.tar with the servers' program on the pinned python image, read-write", () => {
    for (const name of ["snapshots-sqlite", "snapshot-sqlite"]) {
      const services =
        name === "snapshots-sqlite" ? scheduled.stack.services : release.stack.services;
      const sqlite = services[name];
      expect(sqlite?.image, name).toBe(IMAGES.python.ref);
      expect(sqlite?.network_mode).toBe("none");
      expect(sqlite?.volumes).toEqual(["sqlite:/sqlite", "snapshots:/snapshots"]);
      const text = script(sqlite);
      expect(text).toContain('t="$1"/sqlite.tar.tmp');
      expect(text).toContain(
        `(umask 077 && python3 -c ${shellQuote(SQLITE_COPY)} /sqlite > "$t"); r=$?`,
      );
    }
  });

  it("sleeps to the next slot of `every` and writes <file>.tmp, then the file and <part>.done", () => {
    const text = script(scheduled.stack.services["snapshots-db"]);
    expect(text).toContain(
      "slot=$(( (now / $OPSCREW_SNAPSHOT_EVERY + 1) * $OPSCREW_SNAPSHOT_EVERY ))",
    );
    expect(text).toContain('take /snapshots/"$(date -u -d "@$slot" +%Y%m%dT%H%M%SZ)".partial');
    expect(text).toContain('t="$1"/db.dump.tmp');
    expect(text).toContain('mv "$t" "$1"/db.dump; then');
    expect(text).toContain('touch "$1"/db.done');
    expect(text).toContain('touch "$1"/db.failed');
    for (const name of ["snapshots-db", "snapshots-queue", "snapshots-sqlite", "snapshots"]) {
      expect(shParses(script(scheduled.stack.services[name])), name).toBe(true);
    }
  });

  it("writes about.json once every part settled or the slot is given up, then keeps `keep`", () => {
    const snapshots = scheduled.stack.services.snapshots;
    expect(snapshots?.image).toBe(IMAGES.busybox.ref);
    expect(snapshots?.network_mode).toBe("none");
    expect(snapshots?.volumes).toEqual(["snapshots:/snapshots"]);
    expect(snapshots?.environment).toEqual({ OPSCREW_SNAPSHOT_GIVE_UP: "21600" });
    const text = script(snapshots);
    expect(text).toContain(
      '{ [ -e "$d"/db.done ] || [ -e "$d"/db.failed ] || [ -e "$d"/db.skipped ]; } && { [ -e "$d"/queue.done ] || [ -e "$d"/queue.failed ] || [ -e "$d"/queue.skipped ]; } && { [ -e "$d"/sqlite.done ] || [ -e "$d"/sqlite.failed ] || [ -e "$d"/sqlite.skipped ]; }',
    );
    expect(text).toContain('finish "$d" "$id" scheduled && prune scheduled 5');
    expect(text).toContain(
      `printf '{"name":"db","kind":"postgres","file":"db.dump","size":%s,"image":"${IMAGES.postgres.ref}"}' "$(stat -c %s "$1"/db.dump)"`,
    );
    expect(text).toContain(`printf '{"name":"queue","kind":"valkey","failed":true}'`);
    expect(text).toContain('chmod 600 "$1"/* && chmod 700 "$1"');
  });

  it("keeps the snapshots in the stack's own volume, recorded as data, and the stamp names the running image", () => {
    expect(portainerSnapshotsVolume(scheduledPlan)).toBe("opscrew-shop_snapshots");
    expect(scheduled.stack.volumes.snapshots).toEqual({});
    expect(portainerStackVolumes(scheduledPlan)).toEqual([
      "opscrew-shop_db_data",
      "opscrew-shop_queue_data",
      "opscrew-shop_rabbitmq_data",
      "opscrew-shop_sqlite",
      "opscrew-shop_snapshots",
      "opscrew-shop_version",
    ]);
    expect(Object.keys(scheduled.stack.volumes)).toEqual(
      portainerStackVolumes(scheduledPlan).map((volume) => volume.slice("opscrew-shop_".length)),
    );
    const stamp = scheduled.stack.services.stamp;
    expect(stamp?.environment?.OPSCREW_APP_IMAGE).toBe(PORTAINER_IMAGE_PLACEHOLDER);
    expect(stamp?.volumes).toEqual(["version:/version", "snapshots:/snapshots"]);
    expect(script(stamp)).toContain(
      `printf '%s\\n' "$OPSCREW_APP_IMAGE" > /snapshots/.running.tmp && mv /snapshots/.running.tmp /snapshots/.running`,
    );
  });

  it("counts `every` in seconds: daily, weekly by default, and hours", () => {
    const every = (schedule: object) =>
      render(snapshotPlan({ snapshots: { schedule } })).stack.services["snapshots-db"]?.environment
        ?.OPSCREW_SNAPSHOT_EVERY;
    expect(every({})).toBe("604800");
    expect(every({ every: "daily" })).toBe("86400");
    expect(every({ every: "1h" })).toBe("3600");
    const giveUp = render(snapshotPlan({ snapshots: { schedule: { every: "1h" } } })).stack.services
      .snapshots?.environment?.OPSCREW_SNAPSHOT_GIVE_UP;
    expect(giveUp).toBe("3600");
  });

  it("matches the snapshot", () => {
    expect(scheduled.content).toMatchSnapshot();
  });
});

const releasePlan = staging(snapshotPlan());
const release = render(releasePlan);

describe("the snapshot before each release in a stack", () => {
  it("runs one-offs before the release command, which with the app waits for `snapshot`", () => {
    const names = Object.keys(release.stack.services).filter((name) => name.startsWith("snapshot"));
    expect(names).toEqual(["snapshot-db", "snapshot-queue", "snapshot-sqlite", "snapshot"]);
    const done = { condition: "service_completed_successfully" };
    expect(release.stack.services.release?.depends_on?.snapshot).toEqual(done);
    expect(release.stack.services.app?.depends_on?.snapshot).toEqual(done);
    expect(release.stack.services.snapshot?.depends_on).toEqual({
      "snapshot-db": done,
      "snapshot-queue": done,
      "snapshot-sqlite": done,
    });
    for (const name of names) expect(release.stack.services[name]?.restart).toBe("no");
  });

  it("keys it by the outgoing image the stamp wrote, and skips a rollback and the same image", () => {
    const db = release.stack.services["snapshot-db"];
    expect(db?.environment).toMatchObject({
      OPSCREW_RELEASE: PORTAINER_RELEASE_PLACEHOLDER,
      OPSCREW_APP_IMAGE: PORTAINER_IMAGE_PLACEHOLDER,
    });
    const text = script(db);
    expect(text).toContain(
      'if [ "$OPSCREW_RELEASE" = skip ] || [ ! -f /snapshots/.running ]; then exit 0; fi',
    );
    expect(text).toContain('if [ "$out" = "$OPSCREW_APP_IMAGE" ]; then exit 0; fi');
    expect(text).toContain('take /snapshots/"$hex".partial');
    const finalizer = script(release.stack.services.snapshot);
    expect(finalizer).toContain('if ! finish /snapshots/"$hex".partial "$hex" release; then');
    expect(finalizer).toContain("prune release 3");
    for (const name of ["snapshot-db", "snapshot-queue", "snapshot-sqlite", "snapshot"]) {
      expect(shParses(script(release.stack.services[name])), name).toBe(true);
    }
    const filled = parse(fillPortainerStack(release.content, IMAGE)) as Stack;
    expect(filled.services.snapshot?.environment).toEqual({
      OPSCREW_RELEASE: "run",
      OPSCREW_APP_IMAGE: IMAGE,
    });
  });

  it("is on in prod and elsewhere by default, and off with deploy.snapshots false", () => {
    const has = (plan: DeployPlan) => "snapshot" in render(plan).stack.services;
    expect(has(snapshotPlan())).toBe(true);
    expect(has(snapshotPlan({ deploy: { ...snapshotPlan().deploy, snapshots: false } }))).toBe(
      false,
    );
    expect(
      has(staging(snapshotPlan(), { deploy: { ...snapshotPlan().deploy, snapshots: false } })),
    ).toBe(false);
    const valkeyOnly = portainerTestPlan({ redis: true, releaseCommand: "npm run migrate" });
    expect(has(staging(valkeyOnly))).toBe(true);
  });

  it("waits in the app when there is no release command", () => {
    const base = portainerTestPlan({ postgres: true });
    const { stack } = render(staging(base));
    expect(stack.services.release).toBeUndefined();
    expect(stack.services.app?.depends_on?.snapshot).toEqual({
      condition: "service_completed_successfully",
    });
  });
});

describe("the off-server copy in a stack", () => {
  const plan = snapshotPlan({
    snapshots: { offsite: { provider: "hetzner", bucket: "shop-prod-backups", region: "fsn1" } },
  });
  const { stack, content } = render(plan);
  const offsite = stack.services.offsite;

  it("runs the pinned rclone image with the bucket's settings and key from stack variables", () => {
    expect(offsite?.image).toBe(IMAGES.rclone.ref);
    expect(offsite?.environment).toEqual({
      RCLONE_CONFIG_OFFSITE_TYPE: "s3",
      RCLONE_CONFIG_OFFSITE_PROVIDER: "Hetzner",
      RCLONE_CONFIG_OFFSITE_ENDPOINT: "${OPSCREW_OFFSITE_ENDPOINT}",
      RCLONE_CONFIG_OFFSITE_REGION: "fsn1",
      RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID: "${OPSCREW_OFFSITE_ACCESS_KEY_ID}",
      RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY: "${OPSCREW_OFFSITE_SECRET_ACCESS_KEY}",
      RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET: "true",
      OPSCREW_OFFSITE_RECIPIENT: "${OPSCREW_OFFSITE_RECIPIENT}",
    });
    expect(offsite?.volumes).toEqual(["snapshots:/snapshots", "snapshot_tools:/tools"]);
    expect(stack.volumes.snapshots).toEqual({});
    expect(stack.volumes.snapshot_tools).toEqual({});
    expect(portainerStackVolumes(plan).slice(-3)).toEqual([
      "opscrew-shop_snapshots",
      "opscrew-shop_snapshot_tools",
      "opscrew-shop_version",
    ]);
    const v = PORTAINER_OFFSITE_VARIABLES;
    const keys = portainerStackEnvKeys(plan).opscrew;
    expect(keys).toEqual(
      expect.arrayContaining([v.endpoint, v.accessKeyId, v.secretAccessKey, v.recipient]),
    );
    expect(keys).not.toContain(v.sshKey);
  });

  it("keeps age's archive in its tools volume, checking its SHA-256 and unpacking age before each use", () => {
    const text = script(offsite);
    expect(text).toContain(
      `rclone copyurl '${toolDownloadUrl("age", "amd64")}' /tmp/age/age.tar.gz`,
    );
    expect(text).toContain(
      `age_ok() { echo '${TOOLS.age.sha256.amd64}  /tools/age.tar.gz' | sha256sum -c -s && rm -rf /tmp/age && mkdir /tmp/age && tar -xzf /tools/age.tar.gz -C /tmp/age age/age; }`,
    );
    expect(text).toContain(
      "age_ready() { age_ok || age_fetch || { echo 'OpsCrew: age could not be fetched and checked against its pinned SHA-256.' >&2; return 1; }; }",
    );
    expect(text).toContain("  age_ready || return 1");
    const arm = render(
      DeployPlanSchema.parse({ ...plan, target: { ...plan.target, arch: "arm64" } }),
    );
    expect(script(arm.stack.services.offsite)).toContain(TOOLS.age.sha256.arm64);
  });

  it("streams each file through age into rclone rcat, about.json last, then offsite.done", () => {
    const text = script(offsite);
    expect(text).toContain("set -o pipefail");
    // Never a snapshot being written: the schedule's and a release's, or one by hand.
    expect(text).toContain('case "$d" in *.partial|*.taking) continue ;; esac');
    expect(text).toContain(
      `/tmp/age/age/age -r "$OPSCREW_OFFSITE_RECIPIENT" < "$1" | rclone rcat 'offsite:shop-prod-backups/backups/'"$2"`,
    );
    expect(text.indexOf('put "$f" "$id/${f##*/}.age"')).toBeLessThan(
      text.indexOf('put "$d"/about.json "$id"/about.json.age'),
    );
    expect(text).toContain('touch "$d"/offsite.done');
    expect(shParses(text)).toBe(true);
  });

  it.skipIf(!shWorks())(
    "never copies off a snapshot before a release, which a 64-hex digest names (D16)",
    () => {
      const skip = script(offsite)
        .split("\n")
        .find((line) => line.includes("*[!0-9a-f]*"));
      expect(skip?.trim()).toBe('case "${d##*/}" in *[!0-9a-f]*) ;; *) continue ;; esac');
      const names = ["a".repeat(64), "20261107T000000Z", "0123abcd".repeat(8)];
      const kept = spawnSync(
        "sh",
        [
          "-c",
          `for d in ${names.map((n) => `/snapshots/${n}`).join(" ")}; do\n${skip}\necho "\${d##*/}"\ndone`,
        ],
        { encoding: "utf8" },
      );
      expect(kept.stdout.trim().split("\n")).toEqual(["20261107T000000Z"]);
    },
  );

  it("takes the bucket's region from the plan, R2's auto, and rclone's provider of each", () => {
    const environment = (offsite: object) =>
      render(snapshotPlan({ snapshots: { offsite } })).stack.services.offsite?.environment;
    const spaces = environment({
      provider: "digitalocean",
      bucket: "shop-prod-backups",
      region: "fra1",
    });
    expect(spaces?.RCLONE_CONFIG_OFFSITE_PROVIDER).toBe("DigitalOcean");
    expect(spaces?.RCLONE_CONFIG_OFFSITE_REGION).toBe("fra1");
    const r2 = environment({ provider: "r2", bucket: "shop-prod-backups" });
    expect(r2?.RCLONE_CONFIG_OFFSITE_PROVIDER).toBe("Cloudflare");
    expect(r2?.RCLONE_CONFIG_OFFSITE_REGION).toBe("auto");
  });

  it("matches the snapshot", () => {
    expect(content).toMatchSnapshot();
  });

  it("leaves the expiry to the bucket's lifecycle rule", () => {
    expect(script(offsite)).not.toContain("rclone delete");
    const r2 = render(
      snapshotPlan({ snapshots: { offsite: { provider: "r2", bucket: "shop-prod-backups" } } }),
    );
    expect(script(r2.stack.services.offsite)).not.toContain("rclone delete");
  });

  it("deletes the Spaces copies older than the plan's days itself, after a pass that copied one", () => {
    const spaces = render(
      snapshotPlan({
        snapshots: {
          offsite: {
            provider: "digitalocean",
            bucket: "shop-prod-backups",
            region: "fra1",
            days: 30,
          },
        },
      }),
    );
    const text = script(spaces.stack.services.offsite);
    expect(text).toContain("  copied=0");
    expect(text.indexOf("      copied=1")).toBeGreaterThan(text.indexOf('touch "$d"/offsite.done'));
    expect(text).toContain(
      `  if [ "$copied" = 1 ] && ! rclone delete --min-age 30d 'offsite:shop-prod-backups/backups'; then`,
    );
    expect(text).toContain(
      'echo "OpsCrew: the off-server copies older than 30 days could not be deleted; the next copy tries again." >&2',
    );
    expect(shParses(text)).toBe(true);
  });
});

describe("the off-server copy in a stack, to the user's own storage", () => {
  const S3 = {
    provider: "s3",
    endpoint: "https://s3.eu-central-1.wasabisys.com",
    bucket: "shop-backups",
    region: "eu-central-1",
    days: 30,
  };
  const HOST_KEY =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
  const SFTP = {
    provider: "sftp",
    host: "backup.example.com",
    port: 23,
    user: "shop-backups",
    path: "/backups",
    hostKey: HOST_KEY,
  };
  const of = (copy: object) => render(snapshotPlan({ snapshots: { offsite: copy } }));
  const v = PORTAINER_OFFSITE_VARIABLES;

  it("reaches an S3-compatible bucket as rclone's Other provider, its endpoint and key from stack variables", () => {
    const { stack } = of(S3);
    expect(stack.services.offsite?.environment).toEqual({
      RCLONE_CONFIG_OFFSITE_TYPE: "s3",
      RCLONE_CONFIG_OFFSITE_PROVIDER: "Other",
      RCLONE_CONFIG_OFFSITE_REGION: "eu-central-1",
      RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET: "true",
      RCLONE_CONFIG_OFFSITE_ENDPOINT: "${OPSCREW_OFFSITE_ENDPOINT}",
      RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID: "${OPSCREW_OFFSITE_ACCESS_KEY_ID}",
      RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY: "${OPSCREW_OFFSITE_SECRET_ACCESS_KEY}",
      OPSCREW_OFFSITE_RECIPIENT: "${OPSCREW_OFFSITE_RECIPIENT}",
    });
    const text = script(stack.services.offsite);
    expect(text).toContain(`rclone rcat 'offsite:shop-backups/shop-prod/backups/'"$2"`);
  });

  it("reaches an SFTP machine with its pinned host key, no shell, and the private key from a stack variable", () => {
    const { stack, content } = of(SFTP);
    expect(stack.services.offsite?.environment).toEqual({
      RCLONE_CONFIG_OFFSITE_TYPE: "sftp",
      RCLONE_CONFIG_OFFSITE_HOST: "backup.example.com",
      RCLONE_CONFIG_OFFSITE_PORT: "23",
      RCLONE_CONFIG_OFFSITE_USER: "shop-backups",
      RCLONE_CONFIG_OFFSITE_HOST_KEYS: HOST_KEY,
      RCLONE_CONFIG_OFFSITE_SHELL_TYPE: "none",
      RCLONE_CONFIG_OFFSITE_KEY_PEM: "${OPSCREW_OFFSITE_SSH_KEY}",
      OPSCREW_OFFSITE_RECIPIENT: "${OPSCREW_OFFSITE_RECIPIENT}",
    });
    const plan = snapshotPlan({ snapshots: { offsite: SFTP } });
    expect(portainerStackEnvKeys(plan).opscrew.filter((key) => key.includes("OFFSITE"))).toEqual([
      v.recipient,
      v.sshKey,
    ]);
    // The environment's own folder in the user's: two apps on one machine never mix.
    const text = script(stack.services.offsite);
    expect(text).toContain(`rclone rcat 'offsite:/backups/shop-prod/backups/'"$2"`);
    expect(content).not.toContain("BEGIN");
  });

  it("deletes the copies older than the plan's days after a pass that copied one, and only warns when that fails", () => {
    const s3 = script(of(S3).stack.services.offsite);
    expect(s3).toContain(
      `  if [ "$copied" = 1 ] && ! rclone delete --min-age 30d 'offsite:shop-backups/shop-prod/backups'; then`,
    );
    const sftp = script(of(SFTP).stack.services.offsite);
    expect(sftp).toContain(
      `  if [ "$copied" = 1 ] && ! { rclone delete --min-age 90d 'offsite:/backups/shop-prod/backups' && rclone rmdirs --leave-root 'offsite:/backups/shop-prod/backups'; }; then`,
    );
    expect(sftp).toContain(
      'echo "OpsCrew: the off-server copies older than 90 days could not be deleted; the next copy tries again." >&2',
    );
    expect(sftp.indexOf("      copied=1")).toBeGreaterThan(sftp.indexOf('touch "$d"/offsite.done'));
    for (const text of [s3, sftp]) expect(shParses(text)).toBe(true);
  });
});

describe("the parts and environments for a snapshot by hand", () => {
  it("lists each online part with its file, image and copy, the ones the stack runs", () => {
    const parts = portainerSnapshotParts(scheduledPlan);
    expect(
      parts.map(({ name, kind, file, image, service, mounts }) => ({
        name,
        kind,
        file,
        image,
        service: service?.name,
        mounts,
      })),
    ).toEqual([
      {
        name: "db",
        kind: "postgres",
        file: "db.dump",
        image: IMAGES.postgres.ref,
        service: "db",
        mounts: [{ volume: "db_data", target: "/var/lib/postgresql/data", readOnly: true }],
      },
      {
        name: "queue",
        kind: "valkey",
        file: "queue.rdb",
        image: IMAGES.valkey.ref,
        service: "queue",
        mounts: [{ volume: "queue_data", target: "/data", readOnly: true }],
      },
      {
        name: "sqlite",
        kind: "sqlite",
        file: "sqlite.tar",
        image: IMAGES.python.ref,
        service: undefined,
        mounts: [{ volume: "sqlite", target: "/sqlite", readOnly: false }],
      },
    ]);
    for (const part of parts) {
      const service = scheduled.stack.services[`snapshots-${part.name}`];
      expect(service?.image).toBe(part.image);
      // The part's mounts are its container's only ones, with the snapshots volume.
      expect(service?.volumes).toEqual([
        ...part.mounts.map(
          ({ volume, target, readOnly }) => `${volume}:${target}${readOnly ? ":ro" : ""}`,
        ),
        "snapshots:/snapshots",
      ]);
      expect(script(service)).toContain(`(umask 077 && ${part.copy}); r=$?`);
    }
    // Stop-only kinds are not among them.
    expect(parts.map((part) => part.name)).not.toContain("rabbitmq");
    expect(scheduled.stack.services["snapshots-queue"]?.volumes).toContain("queue_data:/data:ro");
  });

  it("copies the kept folder as files.tar with busybox's tar, its volume read-only, no sqlite3", () => {
    const kept = withFiles(scheduledPlan, { dir: "uploads" });
    const [files, ...others] = portainerSnapshotParts(kept).reverse();
    expect(others.map((part) => part.name)).toEqual(["sqlite", "queue", "db"]);
    expect(files).toEqual({
      name: "files",
      kind: "files",
      file: "files.tar",
      online: true,
      image: IMAGES.busybox.ref,
      mounts: [{ volume: "files", target: "/files", readOnly: true }],
      copy: `tar -C /files -cf - . > "$t"`,
    });
    const scheduledFiles = render(kept).stack.services["snapshots-files"];
    const releaseFiles = render(staging(withFiles(snapshotPlan(), { dir: "uploads" }))).stack
      .services["snapshot-files"];
    for (const service of [scheduledFiles, releaseFiles]) {
      expect(service?.image).toBe(IMAGES.busybox.ref);
      expect(service?.user).toBe("0:0");
      expect(service?.network_mode).toBe("none");
      expect(service?.volumes).toEqual(["files:/files:ro", "snapshots:/snapshots"]);
      expect(service?.mem_limit).toBe("32m");
      const text = script(service);
      expect(text).toContain('t="$1"/files.tar.tmp');
      expect(text).toContain(`(umask 077 && tar -C /files -cf - . > "$t"); r=$?`);
      expect(text).not.toContain("sqlite3");
      expect(shParses(text)).toBe(true);
    }
    expect(script(render(kept).stack.services.snapshots)).toContain(
      `printf '{"name":"files","kind":"files","file":"files.tar","size":%s}' "$(stat -c %s "$1"/files.tar)"`,
    );
  });

  it("copies storage.volumes under volumes/<name>.tar.gz with gzip tar and preserves directory permissions (feature 069)", () => {
    const withVolumes = DeployPlanSchema.parse({
      ...withFiles(scheduledPlan, { dir: "uploads" }),
      storage: {
        ...scheduledPlan.storage,
        files: { dir: "uploads" },
        volumes: [{ name: "media", dir: "storage/media" }],
      },
    });
    const volPart = portainerSnapshotParts(withVolumes).find((p) => p.name === "vol_media");
    expect(volPart).toEqual({
      name: "vol_media",
      kind: "volume",
      file: "volumes/media.tar.gz",
      online: true,
      volumeKey: "vol_media",
      image: IMAGES.busybox.ref,
      mounts: [{ volume: "vol_media", target: "/files", readOnly: true }],
      copy: `tar -C /files -czf - . > "$t"`,
    });
    const rendered = render(withVolumes).stack;
    const volService = rendered.services["snapshots-vol_media"];
    expect(volService?.volumes).toEqual(["vol_media:/files:ro", "snapshots:/snapshots"]);
    expect(volService?.mem_limit).toBe("32m");
    const volScript = script(volService);
    expect(volScript).toContain('mkdir -p "$1" "$1"/volumes');
    expect(volScript).toContain('t="$1"/volumes/media.tar.gz.tmp');
    expect(shParses(volScript)).toBe(true);
    const finScript = script(rendered.services.snapshots);
    expect(finScript).toContain(
      `printf '{"name":"vol_media","kind":"volume","file":"volumes/media.tar.gz","size":%s}' "$(stat -c %s "$1"/volumes/media.tar.gz)"`,
    );
    expect(finScript).toContain('find "$1" -type d -exec chmod 700 {} +');
    expect(finScript).toContain('find "$1" -type f -exec chmod 600 {} +');
    expect(shParses(finScript)).toBe(true);
  });

  it("gives each service's environment as the stack does, its secrets as stack variables", () => {
    const [db, queue] = scheduledPlan.services;
    if (db === undefined || queue === undefined) throw new Error("The plan has no services.");
    expect(portainerServiceEnvironment(scheduledPlan, db)).toEqual({
      POSTGRES_USER: "${OPSCREW_DB_USER}",
      POSTGRES_DB: "${OPSCREW_DB_NAME}",
      POSTGRES_PASSWORD: "${OPSCREW_DB_PASSWORD}",
    });
    expect(portainerServiceEnvironment(scheduledPlan, queue)).toEqual({
      VALKEY_PASSWORD: "${OPSCREW_SVC_QUEUE_PASSWORD}",
    });
    for (const service of [db, queue]) {
      expect(scheduled.stack.services[service.name]?.environment).toEqual(
        portainerServiceEnvironment(scheduledPlan, service),
      );
    }
  });
});

/** `scheduledPlan` with MySQL, MariaDB and MongoDB beside its services, and `drills`. */
function drillsPlan(drills: Record<string, unknown> = { schedule: "weekly" }): DeployPlan {
  const more = withServices([
    { kind: "mysql", name: "orders", enabled: true },
    { kind: "mariadb", name: "ledger", enabled: true },
    { kind: "mongodb", name: "docs", enabled: true, options: { replicaSet: true } },
  ]).services;
  return DeployPlanSchema.parse({
    ...scheduledPlan,
    services: [...scheduledPlan.services, ...more],
    snapshots: { ...scheduledPlan.snapshots, drills },
  });
}

const drills = render(drillsPlan());

/** A drill loop's mounts, in Compose's long syntax. */
type Mount = { type: string; source: string; target: string; read_only?: boolean };
const mounts = (service: Service | undefined) => (service?.volumes ?? []) as unknown as Mount[];

/** The four loops, by their database service and the image it runs. */
const LOOPS = [
  { service: "db", image: IMAGES.postgres.ref, dirs: ["/var/lib/postgresql/data"], memory: 512 },
  { service: "orders", image: IMAGES.mysql.ref, dirs: ["/var/lib/mysql"], memory: 512 },
  { service: "ledger", image: IMAGES.mariadb.ref, dirs: ["/var/lib/mysql"], memory: 384 },
  { service: "docs", image: IMAGES.mongodb.ref, dirs: ["/data/db", "/data/configdb"], memory: 768 },
];

describe("the scheduled drills in a stack", () => {
  it("runs one loop per database part, never for Valkey, a stop-only kind or SQLite", () => {
    const names = Object.keys(drills.stack.services).filter((name) => name.startsWith("drill-"));
    expect(names).toEqual(["drill-db", "drill-orders", "drill-ledger", "drill-docs"]);
  });

  it("runs each from the part's own image as root with no network, the snapshots read-only and a scratch volume of its own", () => {
    for (const loop of LOOPS) {
      const service = drills.stack.services[`drill-${loop.service}`];
      expect(service?.image, loop.service).toBe(loop.image);
      expect(service?.user).toBe("0:0");
      expect(service?.restart).toBe("unless-stopped");
      expect(service?.network_mode).toBe("none");
      expect(service?.networks).toBeUndefined();
      expect(service?.depends_on).toBeUndefined();
      expect(service?.mem_limit).toBe(`${loop.memory}m`);
      expect(mounts(service)).toEqual([
        { type: "volume", source: "snapshots", target: "/snapshots", read_only: true },
        ...loop.dirs.map((dir) => ({
          type: "volume",
          source: `${loop.service}_drill`,
          target: dir,
        })),
      ]);
      // None of the service's values or volumes.
      expect(service?.environment).toEqual({
        OPSCREW_DRILL_EVERY: "604800",
        OPSCREW_DRILL_AFTER: "10800",
      });
      expect(JSON.stringify(service)).not.toMatch(/\$\{OPSCREW_|_data\b/);
    }
  });

  it("slots weekly by default or daily, three hours after the snapshot's slot", () => {
    const daily = render(drillsPlan({ schedule: "daily" })).stack.services["drill-db"];
    expect(daily?.environment).toEqual({
      OPSCREW_DRILL_EVERY: "86400",
      OPSCREW_DRILL_AFTER: "10800",
    });
    expect(script(drills.stack.services["drill-db"])).toContain(
      "slot=$(( ((now - $OPSCREW_DRILL_AFTER) / $OPSCREW_DRILL_EVERY + 1) * $OPSCREW_DRILL_EVERY + $OPSCREW_DRILL_AFTER ))",
    );
  });

  it("restores the latest scheduled dump into a scratch server on localhost as a restore does, and counts its tables", () => {
    const db = script(drills.stack.services["drill-db"]);
    expect(db).toContain("S=/var/lib/postgresql/data/drill");
    expect(db).toContain(
      `"$(command -v gosu || command -v su-exec)" postgres postgres -D "$S"/data -c listen_addresses=localhost`,
    );
    expect(db).toContain(
      'pg_restore -h localhost -U app -d app --no-owner --single-transaction /snapshots/"$drill_id"/db.dump',
    );
    expect(db).toContain("SELECT COUNT(*) FROM information_schema.tables");
    expect(db).toContain(`grep -qF '"name":"db","kind":"postgres","file":"db.dump"'`);
    expect(script(drills.stack.services["drill-orders"])).toContain(
      'mysqld --user=mysql --datadir="$S"/data --skip-networking --skip-log-bin --performance-schema=OFF --mysqlx=OFF',
    );
    expect(script(drills.stack.services["drill-ledger"])).toContain(
      'mariadb -h localhost -u root --max-allowed-packet=1G app < /snapshots/"$drill_id"/ledger.dump',
    );
    const docs = script(drills.stack.services["drill-docs"]);
    expect(docs).toContain("S=/data/db/drill");
    expect(docs).toContain('--archive=/snapshots/"$drill_id"/docs.dump --gzip');
    expect(docs).toContain("createUser");
    for (const loop of LOOPS) {
      const text = script(drills.stack.services[`drill-${loop.service}`]);
      expect(text).toContain('kill -s KILL "$drill_pid"');
      expect(text).toContain("sleep 1800 &");
      expect(shParses(text), loop.service).toBe(true);
    }
  });

  it("declares the scratch volumes with the stack's, which only data deletion removes", () => {
    const volumes = portainerStackVolumes(drillsPlan());
    for (const loop of LOOPS) expect(volumes).toContain(`opscrew-shop_${loop.service}_drill`);
    expect(Object.keys(drills.stack.volumes)).toEqual(
      volumes.map((volume) => volume.slice("opscrew-shop_".length)),
    );
  });

  it("leaves a stack without the schedule byte-identical", () => {
    expect(
      render(snapshotPlan({ snapshots: { schedule: { every: "12h", keep: 5 }, drills: {} } }))
        .content,
    ).toBe(scheduled.content);
  });

  it("matches the snapshot", () => {
    expect(drills.stack.services["drill-db"]).toMatchSnapshot();
  });
});

describe("a stack without snapshots", () => {
  it("has the snapshots volume a snapshot by hand writes into, and the version there, with data", () => {
    const plan = snapshotPlan({ deploy: { ...snapshotPlan().deploy, snapshots: false } });
    const { stack } = render(plan);
    expect(Object.keys(stack.services).filter((name) => /^(snapshot|offsite)/.test(name))).toEqual(
      [],
    );
    expect(stack.volumes.snapshots).toEqual({});
    expect(portainerStackVolumes(plan)).toContain("opscrew-shop_snapshots");
    expect(stack.services.stamp?.volumes).toEqual(["version:/version", "snapshots:/snapshots"]);
  });

  it("has no snapshot service or volume, and the stamp writes only the version, without data", () => {
    for (const plan of [portainerTestPlan()]) {
      expect(plan.services.filter((service) => service.enabled)).toEqual([]);
      const { stack } = render(plan);
      expect(
        Object.keys(stack.services).filter((name) => /^(snapshot|offsite)/.test(name)),
      ).toEqual([]);
      expect(stack.volumes.snapshots).toBeUndefined();
      expect(portainerStackVolumes(plan).some((volume) => volume.includes("snapshot"))).toBe(false);
      expect(stack.services.stamp?.volumes).toEqual(["version:/version"]);
      expect(stack.services.stamp?.environment).toEqual({
        OPSCREW_APP_VERSION: "__OPSCREW_APP_VERSION__",
      });
      expect(portainerStackEnvKeys(plan).opscrew.some((name) => name.includes("OFFSITE"))).toBe(
        false,
      );
    }
  });
});

const SH = spawnSync("sh", ["-c", "true"]).status === 0;

/** The shell function `name` of `text`: from `name() {` to its closing `}`. */
function shFunction(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(`${name}() {`);
  const end = lines.indexOf("}", start);
  if (start < 0 || end < 0) throw new Error(`The script has no function ${name}.`);
  return lines.slice(start, end + 1).join("\n");
}

describe.skipIf(!SH)("the snapshot scripts under sh", () => {
  let root = "";
  /** A fresh folder that stands for the snapshots volume (`/snapshots` in the scripts). */
  const volume = () => {
    root = mkdtempSync(join(tmpdir(), "opscrew-portainer-snapshots-")).replaceAll("\\", "/");
    return root;
  };
  afterEach(() => {
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });
  /** `text` under sh, `/snapshots` being the test's folder. */
  const run = (text: string, env: Record<string, string> = {}) => {
    const result = spawnSync("sh", ["-c", text.replaceAll("/snapshots", root)], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
  };
  /** A finished snapshot `name` of `kind`, taken at `taken`. */
  const snapshot = (name: string, kind: string, taken: string) => {
    mkdirSync(join(root, name));
    writeFileSync(
      join(root, name, "about.json"),
      `{"id":"${name}","kind":"${kind}","taken":"${taken}","version":"","services":[]}\n`,
    );
  };

  it("prune keeps the newest scheduled snapshots, never another kind or one being written", () => {
    volume();
    snapshot("20261101T000000Z", "scheduled", "2026-11-01T00:00:00Z");
    snapshot("20261102T000000Z", "scheduled", "2026-11-02T00:00:00Z");
    snapshot("20261103T000000Z", "scheduled", "2026-11-03T00:00:00Z");
    snapshot("20261030T000000Z", "manual", "2026-10-30T00:00:00Z");
    snapshot("e".repeat(64), "release", "2026-10-29T00:00:00Z");
    // Being written, with about.json already there and newer than any finished one.
    snapshot("20261104T000000Z.taking", "scheduled", "2026-11-04T00:00:00Z");
    snapshot("20261105T000000Z.partial", "scheduled", "2026-11-05T00:00:00Z");
    const prune = shFunction(script(scheduled.stack.services.snapshots), "prune");
    const result = run(`${prune}\nprune scheduled 2`);
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(root).sort()).toEqual([
      "20261030T000000Z",
      "20261102T000000Z",
      "20261103T000000Z",
      "20261104T000000Z.taking",
      "20261105T000000Z.partial",
      "e".repeat(64),
    ]);
  });

  describe("the outgoing version before a release", () => {
    const OLD = `ghcr.io/acme/shop@sha256:${"0a".repeat(32)}`;
    // The part's script, which prints the snapshot's key instead of taking it.
    const part = script(release.stack.services["snapshot-db"]).replace(
      'take /snapshots/"$hex".partial',
      'echo "hex=$hex"',
    );
    const outgoing = (running: string | undefined, env: Record<string, string>) => {
      volume();
      if (running !== undefined) writeFileSync(join(root, ".running"), `${running}\n`);
      return run(part, { OPSCREW_RELEASE: "run", OPSCREW_APP_IMAGE: IMAGE, ...env });
    };

    it("is none before the stamp named a running image, in a rollback, or for the same image", () => {
      const cases: [string | undefined, Record<string, string>][] = [
        [undefined, {}],
        [OLD, { OPSCREW_RELEASE: "skip" }],
        [IMAGE, {}],
      ];
      for (const [running, env] of cases) {
        expect(outgoing(running, env)).toMatchObject({ status: 0, stdout: "" });
      }
    });

    it("is the running image's digest", () => {
      expect(outgoing(OLD, {})).toMatchObject({ status: 0, stdout: `hex=${"0a".repeat(32)}` });
    });

    it("stops the deploy when the running image is not pinned by digest", () => {
      const malformed = ["ghcr.io/acme/shop:latest", `ghcr.io/acme/shop@sha256:${"0a".repeat(31)}`];
      for (const running of malformed) {
        const result = outgoing(running, {});
        expect(result.status, running).toBe(1);
        expect(result.stderr).toContain("names no image pinned by digest");
      }
    });
  });

  describe("a release on a disk with too little room for its snapshot (#789)", () => {
    const HEX = "0a".repeat(32);
    /** `bin` holds fakes: `df` of a full disk once `disk-full` is there, and no wait. */
    const setUp = () => {
      volume();
      writeFileSync(join(root, ".running"), `ghcr.io/acme/shop@sha256:${HEX}\n`);
      mkdirSync(join(root, "bin"));
      for (const [name, text] of Object.entries({
        df: FAKE_DF,
        sleep: "#!/bin/sh",
        chown: "#!/bin/sh",
      })) {
        writeFileSync(join(root, "bin", name), `${text}\n`);
        chmodSync(join(root, "bin", name), 0o755);
      }
    };
    const env = { OPSCREW_RELEASE: "run", OPSCREW_APP_IMAGE: IMAGE };
    const inVolume = (text: string, disk: Record<string, string> = {}) =>
      run(`PATH="$(cd /snapshots/bin && pwd):$PATH"; export PATH\n${text}`, {
        ...env,
        WORK: root,
        ...disk,
      });
    /** The part `name`, whose copy is `copy` instead of its tool's. */
    const part = (name: string, copy: string, disk?: Record<string, string>) => {
      const lines = script(release.stack.services[`snapshot-${name}`]).split("\n");
      const from = lines.findIndex((line) => line.startsWith("  (umask 077 && "));
      const to = lines.findIndex((line, i) => i >= from && line.endsWith("); r=$?"));
      lines.splice(from, to - from + 1, `  (umask 077 && ${copy}); r=$?`);
      return inVolume(lines.join("\n"), disk);
    };
    const finalize = (disk?: Record<string, string>) =>
      inVolume(script(release.stack.services.snapshot), disk);
    const COPY = 'echo rows > "$t"';
    const LOW = { DISK_FREE_KB: "1048575" };
    const partial = () => join(root, `${HEX}.partial`);
    const WARNING =
      /^OpsCrew: WARNING: .* less than 1 GiB or 10% free, so this release goes on without a snapshot .*deploy\.keepSnapshots in /m;

    it("takes the snapshot with room", () => {
      setUp();
      for (const name of ["db", "queue", "sqlite"]) expect(part(name, COPY).status, name).toBe(0);
      const result = finalize();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("WARNING");
      expect(readdirSync(join(root, HEX)).sort()).toEqual([
        "about.json",
        "db.dump",
        "queue.rdb",
        "sqlite.tar",
      ]);
    });

    it("warns and goes on when there is too little from the start", () => {
      for (const disk of [LOW, { DISK_TOTAL_KB: "1000000000", DISK_FREE_KB: "99999999" }]) {
        setUp();
        for (const name of ["db", "queue", "sqlite"]) {
          const result = part(name, COPY, disk);
          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).toContain(`too little free space to copy ${name}`);
        }
        const result = finalize(disk);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toMatch(WARNING);
        expect(readdirSync(root).sort()).toEqual([".running", "bin"]);
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("drops what the others copied when one copy fills the disk", () => {
      setUp();
      expect(part("db", COPY).status).toBe(0);
      const filled = part("queue", `${COPY}; touch "$WORK/disk-full"; exit 1`);
      expect(filled.status, filled.stderr).toBe(0);
      expect(readdirSync(partial()).sort()).toEqual(["db.done", "db.dump"]);
      // Its copy went, so the disk has room again when the last part and the finalizer look.
      rmSync(join(root, "disk-full"));
      expect(part("sqlite", COPY).status).toBe(0);
      const result = finalize();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toMatch(WARNING);
      expect(readdirSync(root).sort()).toEqual([".running", "bin"]);
    });

    it("still stops the release when a copy fails with room", () => {
      setUp();
      const failed = part("db", `${COPY}; exit 1`);
      expect(failed.status).toBe(1);
      expect(existsSync(join(partial(), "db.failed"))).toBe(true);
      expect(existsSync(join(partial(), "db.dump"))).toBe(false);
    });
  });

  describe("the guard on data a rollback restored (D19)", () => {
    const OLD = `ghcr.io/acme/shop@sha256:${"0a".repeat(32)}`;
    const RESTORE = "opscrew restore 20261011T120000Z --env staging";
    // The finalizer, which prints the snapshot's key instead of finishing it.
    const whole = script(release.stack.services.snapshot);
    const finalizer = `${whole.slice(0, whole.indexOf("for name in db queue sqlite; do"))}echo "hex=$hex"`;
    const finalize = (restored: string | undefined, env: Record<string, string>) => {
      volume();
      writeFileSync(join(root, ".running"), `${OLD}\n`);
      // As the rollback writes it: the image, then the restore that is the way out.
      if (restored !== undefined) {
        writeFileSync(join(root, ".restored"), `${restored}\n${RESTORE}\n`);
      }
      return run(finalizer, { OPSCREW_RELEASE: "run", OPSCREW_APP_IMAGE: IMAGE, ...env });
    };

    it("checks .restored in the finalizer only, before the outgoing version", () => {
      expect(finalizer.indexOf("/snapshots/.restored")).toBeGreaterThan(-1);
      expect(finalizer.indexOf("/snapshots/.restored")).toBeLessThan(
        finalizer.indexOf("OPSCREW_RELEASE"),
      );
      expect(script(release.stack.services["snapshot-db"])).not.toContain(".restored");
    });

    it("leaves a deploy and a rollback as they were without the file", () => {
      expect(finalize(undefined, {})).toMatchObject({
        status: 0,
        stdout: `hex=${"0a".repeat(32)}`,
      });
      expect(finalize(undefined, { OPSCREW_RELEASE: "skip" })).toMatchObject({
        status: 0,
        stdout: "",
      });
    });

    it("lets no version start while a restore's data is partly changed, naming the restore (#571)", () => {
      for (const image of [IMAGE, OLD, "ghcr.io/acme/shop:latest"]) {
        const result = finalize(NO_VERSION_MARK, { OPSCREW_APP_IMAGE: image });
        expect(result.status, image).toBe(1);
        expect(result.stdout).toBe("");
        // No rollback ran, and the command it names only says which restore puts the data back.
        expect(result.stderr).toBe(
          `OpsCrew: a restore failed halfway and left this stack's data partly changed, so no version starts on it. Run ${RESTORE} on your computer: it changes nothing and names the restore that puts the data back.\n`,
        );
      }
    });

    it("lets the image the data was restored for start, by its digest", () => {
      expect(finalize(IMAGE, { OPSCREW_RELEASE: "skip" })).toMatchObject({ status: 0 });
      const other = `ghcr.io/Acme/shop@${IMAGE.split("@")[1]}`;
      expect(finalize(other, { OPSCREW_RELEASE: "skip" })).toMatchObject({ status: 0 });
    });

    it("fails for any other image: the workflow's revert, and a deploy", () => {
      for (const env of [{ OPSCREW_RELEASE: "skip" }, { OPSCREW_RELEASE: "run" }]) {
        const result = finalize(OLD, env);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          `OpsCrew: opscrew rollback restored this stack's data for ${OLD}, so no other version starts on it until that rollback ends (/snapshots/.restored names it). If that rollback is stuck, run ${RESTORE} on the computer that ran it; it finishes the rollback and removes /snapshots/.restored.`.replaceAll(
            "/snapshots",
            root,
          ),
        );
      }
      expect(finalize("", {}).status).toBe(1);
    });
  });

  describe("a part and the finished snapshot", () => {
    const take = shFunction(script(scheduled.stack.services["snapshots-sqlite"]), "take");
    /** The SQLite part's `take` with Python exiting `code` (after writing its copy, for 0). */
    const taking = (code: number) => {
      const python = `python3() { if [ ${code} = 0 ]; then echo tar; fi; return ${code}; }`;
      return run(`${python}\n${take}\ntake /snapshots/slot.partial`);
    };

    it("records an app's SQLite volume without a database as skipped, never failed", () => {
      volume();
      expect(taking(3).status).toBe(0);
      expect(readdirSync(join(root, "slot.partial"))).toEqual(["sqlite.skipped"]);
      expect(taking(0).status).toBe(0);
      expect(readdirSync(join(root, "slot.partial")).sort()).toEqual(["sqlite.done", "sqlite.tar"]);
      expect(readFileSync(join(root, "slot.partial", "sqlite.tar"), "utf8")).toBe("tar\n");
      const failed = taking(1);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain("the snapshot of sqlite failed");
      expect(readdirSync(join(root, "slot.partial")).sort()).toEqual([
        "sqlite.failed",
        "sqlite.tar",
      ]);
    });

    it("records a service's copy that ends with 3 as failed: only SQLite's means empty (#571)", () => {
      const tools: Record<string, string> = { db: "pg_dump", queue: "valkey-cli" };
      for (const prefix of ["snapshots", "snapshot"]) {
        for (const [name, tool] of Object.entries(tools)) {
          volume();
          // A file, since dash takes no hyphen in a function's name.
          mkdirSync(join(root, "bin"));
          writeFileSync(join(root, "bin", tool), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
          const text = script(scheduled.stack.services[`${prefix}-${name}`]);
          const room = prefix === "snapshot" ? "room() { :; }\n" : "";
          const copy = `${room}${shFunction(text, "take")}`;
          const result = run(`PATH=/snapshots/bin:$PATH\n${copy}\ntake /snapshots/slot.partial`);
          expect(result.status, `${prefix}-${name}`).toBe(1);
          expect(result.stderr).toContain(`the snapshot of ${name} failed`);
          expect(readdirSync(join(root, "slot.partial"))).toEqual([`${name}.failed`]);
        }
      }
    });

    it("writes about.json with each part's file and size, skipped or failed, and drops the markers", () => {
      volume();
      const slot = join(root, "20261106T120000Z.partial");
      mkdirSync(slot);
      writeFileSync(join(root, ".running"), `${IMAGE}\n`);
      writeFileSync(join(slot, "db.dump"), "dump");
      for (const marker of ["db.done", "queue.failed", "sqlite.skipped"]) {
        writeFileSync(join(slot, marker), "");
      }
      const finish = shFunction(script(scheduled.stack.services.snapshots), "finish");
      // chown to root needs root; the owner and modes are checked in Docker.
      const result = run(
        `chown() { :; }\n${finish}\nfinish /snapshots/20261106T120000Z.partial 20261106T120000Z scheduled`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(slot)).toBe(false);
      const done = join(root, "20261106T120000Z");
      expect(readdirSync(done).sort()).toEqual(["about.json", "db.dump"]);
      expect(JSON.parse(readFileSync(join(done, "about.json"), "utf8"))).toEqual({
        id: "20261106T120000Z",
        kind: "scheduled",
        taken: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        version: IMAGE.slice(IMAGE.indexOf("@") + 1),
        services: [
          // A service's copy records the image the stack pins it to.
          { name: "db", kind: "postgres", file: "db.dump", size: 4, image: IMAGES.postgres.ref },
          { name: "queue", kind: "valkey", failed: true },
          { name: "sqlite", kind: "sqlite", skipped: true },
        ],
      });
    });
  });

  describe("the scheduled drill", () => {
    const text = script(drills.stack.services["drill-db"]);
    const functions = text.slice(0, text.indexOf("while :; do"));
    const hex = "cd".repeat(32);
    /** A finished snapshot `id` of `kind`, holding `db`'s dump unless `dump` is false. */
    const snapshot = (id: string, kind: string, dump = true) => {
      mkdirSync(join(root, id));
      const service = `{"name":"db","kind":"postgres","file":"db.dump","size":4,"image":"${IMAGES.postgres.ref}"}`;
      writeFileSync(
        join(root, id, "about.json"),
        `{"id":"${id}","kind":"${kind}","taken":"2026-11-01T00:00:00Z","version":"sha256:${hex}","services":[${dump ? service : ""}]}\n`,
      );
      if (dump) writeFileSync(join(root, id, "db.dump"), "dump");
    };
    /**
     * `drill` once under sh, the scratch's folder and `/proc/meminfo` the test's, `df` saying
     * `availableKb` are free of 100 GiB and the machine `memoryKb` free.
     */
    const drill = (o: { availableKb?: number; memoryKb?: number } = {}) => {
      const data = join(root, ".scratch-data").replaceAll("\\", "/");
      mkdirSync(data, { recursive: true });
      const meminfo = join(root, ".meminfo").replaceAll("\\", "/");
      writeFileSync(meminfo, `MemTotal: 8000000 kB\nMemAvailable: ${o.memoryKb ?? 4000000} kB\n`);
      const df = `df() { echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo 'fake 104857600 0 ${o.availableKb ?? 52428800} 0% /'; }`;
      const body = functions
        .replaceAll("/var/lib/postgresql/data", data)
        .replaceAll("/proc/meminfo", meminfo);
      const result = run(`${df}\n${body}\ndrill`);
      const line = result.stdout.split("\n").find((each) => each.startsWith(DRILL_RECORD_PREFIX));
      return {
        ...result,
        scratch: join(data, "drill"),
        record: drillRecord((line ?? "").slice(DRILL_RECORD_PREFIX.length)),
      };
    };

    it("skips with no scheduled snapshot, or when the latest holds no dump of its part", () => {
      volume();
      snapshot("20261101T000000Z", "manual");
      const none = drill();
      expect(none.status, none.stderr).toBe(0);
      expect(none.record).toMatchObject({ kind: "scheduled", result: "skipped", reason: "none" });
      snapshot("20261102T000000Z", "scheduled");
      snapshot("20261103T000000Z", "scheduled", false);
      expect(drill().record).toMatchObject({ result: "skipped", reason: "none" });
    });

    it("drills the latest scheduled snapshot, after removing a crashed run's scratch, and records its end", () => {
      volume();
      snapshot("20261101T000000Z", "scheduled");
      snapshot("20261102T000000Z", "scheduled");
      snapshot("20261103T000000Z", "manual");
      snapshot("20261104T000000Z.partial", "scheduled");
      mkdirSync(join(root, ".scratch-data", "drill"), { recursive: true });
      writeFileSync(join(root, ".scratch-data", "drill", "left"), "left");
      // The scratch server can't start here (no postgres user, gosu or su-exec): it fails at start.
      const result = drill();
      expect(result.status, result.stderr).toBe(0);
      expect(result.record).toEqual({
        end: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        start: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        kind: "scheduled",
        result: "failed",
        id: "20261102T000000Z",
        version: hex.slice(0, 12),
        parts: [],
        tables: [],
        removal: "removed",
        cleaned: true,
        reason: "start",
      });
      expect(existsSync(result.scratch)).toBe(false);
    });

    it("skips when the disk or the memory is short, which is never a failure", () => {
      volume();
      snapshot("20261102T000000Z", "scheduled");
      expect(drill({ availableKb: 1048576 }).record).toMatchObject({
        result: "skipped",
        reason: "disk",
        id: "20261102T000000Z",
      });
      expect(drill({ memoryKb: 100000 }).record).toMatchObject({
        result: "skipped",
        reason: "memory",
      });
    });
  });
});
