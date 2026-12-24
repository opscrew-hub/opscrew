/**
 * `snapshot.sh offsite <id>` against a local S3 (024 plan.md 7., D10): the pinned Garage on Docker
 * stands in for the off-server copies' bucket, reached at its address on Docker's default network.
 * - The script fetches the pinned age with the pinned rclone image, checks its hashes, and streams
 *   each file the snapshot's `about.json` names, then `about.json`, through `age -r <recipient>`
 *   into `rclone rcat`, the key only in the mode-600 `offsite.env`. Each object holds age's
 *   ciphertext only, and decrypts with the test's own age key to exactly the snapshot's file, both
 *   with the real age and with OpsCrew's own decryption in Node.
 * - A second copy of the same id removes its `about.json.age` first (a first one, where there is
 *   none, too) and ends whole.
 * - On DigitalOcean Spaces, whose bucket expires nothing itself, the copies older than the
 *   retention go after the upload, and the new ones stay.
 * Neither the script's output nor its log holds the bucket's key.
 *
 * It pulls the pinned images and fetches age from GitHub, so it runs only with
 * OPSCREW_DOCKER_TESTS=1. It removes its container and the images it pulled.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { ageDecryptStream, generateAgeIdentity } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { withServices } from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import { inEnvironment, splitPlan } from "./__fixtures__/plans";
import { FAKE_DF, FAKE_FLOCK, fakeBin, skipReason, write } from "./__fixtures__/sh";
import {
  OFFSITE_ENV_FILE,
  RESTORE_APPROVAL_FILE,
  restoreApprovalLine,
  snapshotScript,
} from "./snapshot-script";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the off-server copy on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const GARAGE = `opscrew-t2406-garage-${RUN}`;
const BUCKET = "shop-staging-backups";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `shop` in staging with PostgreSQL `db`, its snapshots copied off to `offsite`'s bucket. */
function offsitePlan(offsite: NonNullable<DeployPlan["snapshots"]>["offsite"]): DeployPlan {
  const base = inEnvironment(withServices([{ kind: "postgres", name: "db" }]), {
    name: "staging",
  });
  return DeployPlanSchema.parse({ ...base, snapshots: { offsite } });
}

/** The images this test pulled, removed at the end. */
const pulled: string[] = [];
let dir: string | undefined;

afterAll(() => {
  spawnSync("docker", ["rm", "-f", "-v", GARAGE], { encoding: "utf8" });
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  for (const ref of pulled) spawnSync("docker", ["image", "rm", ref], { encoding: "utf8" });
});

describe.skipIf(reason !== undefined)("the off-server copy on Docker", { timeout: 900_000 }, () => {
  it("uploads each file encrypted to the recipient, about.json last, which the test's key opens", async () => {
    for (const ref of [IMAGES.garage.ref, IMAGES.rclone.ref]) {
      if (spawnSync("docker", ["image", "inspect", ref]).status !== 0) pulled.push(ref);
    }
    dir = mkdtempSync(join(tmpdir(), "opscrew-offsite-")).replaceAll("\\", "/");
    const keyId = `GK${randomBytes(12).toString("hex")}`;
    const secret = randomBytes(32).toString("hex");
    write(
      `${dir}/garage.toml`,
      [
        'metadata_dir = "/var/lib/garage/meta"',
        'data_dir = "/var/lib/garage/data"',
        'db_engine = "sqlite"',
        "replication_factor = 1",
        'rpc_bind_addr = "0.0.0.0:3901"',
        'rpc_public_addr = "127.0.0.1:3901"',
        "",
        "[s3_api]",
        // The region every client signs with: the plans name it, as a real bucket's location.
        's3_region = "garage"',
        'api_bind_addr = "0.0.0.0:3900"',
        "",
      ].join("\n"),
    );
    docker([
      "run",
      "-d",
      "--name",
      GARAGE,
      "-e",
      `GARAGE_RPC_SECRET=${randomBytes(32).toString("hex")}`,
      "-e",
      `GARAGE_DEFAULT_ACCESS_KEY=${keyId}`,
      "-e",
      `GARAGE_DEFAULT_SECRET_KEY=${secret}`,
      "-e",
      `GARAGE_DEFAULT_BUCKET=${BUCKET}`,
      "-v",
      `${dir}/garage.toml:/etc/garage.toml:ro`,
      IMAGES.garage.ref,
      "/garage",
      "server",
      "--single-node",
      "--default-bucket",
    ]);
    const address = docker([
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      GARAGE,
    ]);
    expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    const { identity, recipient } = generateAgeIdentity();
    const login = [
      `OPSCREW_OFFSITE_ENDPOINT=http://${address}:3900`,
      `OPSCREW_OFFSITE_ACCESS_KEY_ID=${keyId}`,
      `OPSCREW_OFFSITE_SECRET_ACCESS_KEY=${secret}`,
      `OPSCREW_OFFSITE_RECIPIENT=${recipient}`,
    ];
    // The test's own rclone remote `bucket:`, with the same key.
    const remote = [
      "RCLONE_CONFIG_BUCKET_TYPE=s3",
      "RCLONE_CONFIG_BUCKET_PROVIDER=Other",
      `RCLONE_CONFIG_BUCKET_ENDPOINT=http://${address}:3900`,
      "RCLONE_CONFIG_BUCKET_REGION=garage",
      `RCLONE_CONFIG_BUCKET_ACCESS_KEY_ID=${keyId}`,
      `RCLONE_CONFIG_BUCKET_SECRET_ACCESS_KEY=${secret}`,
      "HOME=/tmp",
    ].flatMap((variable) => ["-e", variable]);
    /** `script` in the pinned rclone image with the bucket's login, `/tools` the app's age. */
    const rclone = (app: string, script: string, input?: string) =>
      docker(
        [
          "run",
          "--rm",
          "-i",
          ...remote,
          "-v",
          `${app}/.offsite:/tools:ro`,
          "--entrypoint",
          "sh",
          IMAGES.rclone.ref,
          "-c",
          script,
        ],
        { input },
      );
    // The bucket answers once Garage made it.
    for (let attempt = 0; ; attempt++) {
      const listed = spawnSync(
        "docker",
        ["run", "--rm", ...remote, IMAGES.rclone.ref, "lsf", `bucket:${BUCKET}`],
        { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
      );
      if (listed.status === 0) break;
      if (attempt === 30) throw new Error(`Garage never served the bucket: ${listed.stderr}`);
      await sleep(2_000);
    }

    /** `plan`'s app folder with its script, `offsite.env` and a snapshot `id` of `bytes`. */
    const app = (plan: DeployPlan, name: string, id: string, bytes: Buffer) => {
      const folder = `${dir}/${name}/apps/${plan.app.name}`;
      write(`${folder}/snapshot.sh`, `${snapshotScript(plan).join("\n")}\n`);
      write(`${folder}/${OFFSITE_ENV_FILE}`, `${login.join("\n")}\n`);
      chmodSync(`${folder}/${OFFSITE_ENV_FILE}`, 0o600);
      snapshot(folder, id, bytes);
      return folder;
    };
    const snapshot = (folder: string, id: string, bytes: Buffer) => {
      mkdirSync(`${folder}/.snapshots/${id}`, { recursive: true });
      writeFileSync(`${folder}/.snapshots/${id}/db.dump`, bytes);
      write(`${folder}/.snapshots/${id}/taken`, "2026-11-07T00:00:00Z\n");
      write(
        `${folder}/.snapshots/${id}/about.json`,
        `${JSON.stringify({
          id,
          kind: "manual",
          taken: "2026-11-07T00:00:00Z",
          version: `sha256:${"c".repeat(64)}`,
          services: [{ name: "db", kind: "postgres", file: "db.dump", size: bytes.length }],
        })}\n`,
      );
    };
    const offsite = (folder: string, id: string) => {
      const result = spawnSync("sh", [`${folder}/snapshot.sh`, "offsite", id], {
        cwd: folder,
        env: {
          ...process.env,
          MSYS_NO_PATHCONV: "1",
          MSYS2_ARG_CONV_EXCL: "*",
          OPSCREW_APPS_DIR: folder.slice(0, folder.lastIndexOf("/")),
        },
        encoding: "utf8",
        timeout: 600_000,
      });
      // The upload's whole output (the script prints only its last error), shown when this fails.
      const log = readFileSync(`${folder}/.snapshots/offsite.log`, "utf8");
      return { status: result.status, output: `${result.stdout}${result.stderr}`, log };
    };
    const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

    // Hetzner (a bucket that expires copies itself), a dump of 7 MB: a multipart upload.
    const id = "20261107T000000Z";
    const dump = randomBytes(7 * 1024 * 1024);
    const hetzner = app(
      offsitePlan({ provider: "hetzner", bucket: BUCKET, region: "garage" }),
      "hetzner",
      id,
      dump,
    );
    const uploaded = offsite(hetzner, id);
    expect(uploaded.status, `${uploaded.output}\n${uploaded.log}`).toBe(0);
    expect(existsSync(`${hetzner}/.snapshots/${id}/offsite.done`)).toBe(true);
    // Again: the id's about.json.age goes first, now that there is one, and the copy is whole.
    const again = offsite(hetzner, id);
    expect(again.status, `${again.output}\n${again.log}`).toBe(0);
    expect(existsSync(`${hetzner}/.offsite/age.tar.gz`)).toBe(true);
    for (const text of [uploaded.output, uploaded.log]) expect(text).not.toContain(secret);

    const objects = rclone(hetzner, `rclone lsf -R bucket:${BUCKET}/backups/${id}`).split("\n");
    expect(objects.sort()).toEqual(["about.json.age", "db.dump.age"]);
    const header = rclone(
      hetzner,
      `rclone cat bucket:${BUCKET}/backups/${id}/db.dump.age | head -c 21`,
    );
    expect(header).toBe("age-encryption.org/v1");
    const decrypted = rclone(
      hetzner,
      [
        "set -e",
        "umask 077",
        "cat > /tmp/id",
        "tar -xzf /tools/age.tar.gz -C /tmp age/age",
        "for f in db.dump about.json; do",
        `  rclone cat bucket:${BUCKET}/backups/${id}/$f.age | /tmp/age/age -d -i /tmp/id | sha256sum | cut -d ' ' -f 1`,
        "done",
      ].join("\n"),
      `${identity}\n`,
    ).split("\n");
    expect(decrypted).toEqual([
      sha(dump),
      sha(readFileSync(`${hetzner}/.snapshots/${id}/about.json`)),
    ]);
    // The real age's copy opens in Node too, as `opscrew restore --from offsite` reads it.
    for (const [file, expected] of [
      ["db.dump", sha(dump)],
      ["about.json", sha(readFileSync(`${hetzner}/.snapshots/${id}/about.json`))],
    ]) {
      const raw = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          ...remote,
          IMAGES.rclone.ref,
          "cat",
          `bucket:${BUCKET}/backups/${id}/${file}.age`,
        ],
        { env: { ...process.env, MSYS_NO_PATHCONV: "1" }, maxBuffer: 64 * 1024 * 1024 },
      );
      expect(raw.status, String(raw.stderr)).toBe(0);
      const decrypt = ageDecryptStream(identity);
      const [plain] = await Promise.all([
        buffer(decrypt),
        pipeline(Readable.from([raw.stdout]), decrypt),
      ]);
      expect(sha(plain)).toBe(expected);
    }

    // Spaces: an old copy goes after the next upload, the new copies stay.
    rclone(
      hetzner,
      [
        "set -e",
        `echo old | rclone rcat bucket:${BUCKET}/backups/20250101T000000Z/db.dump.age`,
        `rclone touch -t 2025-01-01T00:00:00 bucket:${BUCKET}/backups/20250101T000000Z/db.dump.age`,
      ].join("\n"),
    );
    const later = "20261107T010000Z";
    const spaces = app(
      offsitePlan({ provider: "digitalocean", bucket: BUCKET, region: "garage" }),
      "spaces",
      later,
      randomBytes(1024),
    );
    const pruned = offsite(spaces, later);
    expect(pruned.status, `${pruned.output}\n${pruned.log}`).toBe(0);
    for (const text of [pruned.output, pruned.log]) expect(text).not.toContain(secret);
    const left = rclone(spaces, `rclone lsf -R bucket:${BUCKET}/backups`)
      .split("\n")
      .filter((line) => !line.endsWith("/"))
      .sort();
    expect(left).toEqual([
      `${id}/about.json.age`,
      `${id}/db.dump.age`,
      `${later}/about.json.age`,
      `${later}/db.dump.age`,
    ]);

    // The user's own S3-compatible bucket (T2756), as rclone's Other provider at the endpoint its
    // offsite.env names, in the environment's own folder: the server deletes the copies older than
    // the retention there, and never touches the rest of the bucket.
    const folder = `${BUCKET}/shop-staging/backups`;
    rclone(
      hetzner,
      [
        "set -e",
        `echo old | rclone rcat bucket:${folder}/20250102T000000Z/db.dump.age`,
        `rclone touch -t 2025-01-02T00:00:00 bucket:${folder}/20250102T000000Z/db.dump.age`,
      ].join("\n"),
    );
    const latest = "20261107T020000Z";
    const own = app(
      offsitePlan({
        provider: "s3",
        endpoint: "https://garage.invalid",
        bucket: BUCKET,
        region: "garage",
      }),
      "own",
      latest,
      randomBytes(1024),
    );
    const owned = offsite(own, latest);
    expect(owned.status, `${owned.output}\n${owned.log}`).toBe(0);
    for (const text of [owned.output, owned.log]) expect(text).not.toContain(secret);
    const files = (path: string) =>
      rclone(own, `rclone lsf -R bucket:${path}`)
        .split("\n")
        .filter((line) => !line.endsWith("/"))
        .sort();
    expect(files(folder)).toEqual([`${latest}/about.json.age`, `${latest}/db.dump.age`]);
    expect(files(`${BUCKET}/backups`)).toEqual(left);

    // Pin Garage's `bucket info` output format used by the storage-server snapshot script (B8).
    const bucketInfo = docker(["exec", GARAGE, "/garage", "bucket", "info", BUCKET]);
    const objectsLine = bucketInfo.split("\n").find((line) => /^Objects:\s*\d+$/.test(line.trim()));
    const sizeLine = bucketInfo.split("\n").find((line) => /^Size:\s*\S+/.test(line.trim()));
    expect(objectsLine, bucketInfo).toBeDefined();
    expect(sizeLine, bucketInfo).toBeDefined();
    expect(Number(objectsLine?.split(":")[1]?.trim())).toBeGreaterThanOrEqual(6);
  });

  it("snapshots and restores storage-files with nested paths, spaces, and UTF-8 names (B8)", () => {
    if (spawnSync("docker", ["image", "inspect", IMAGES.busybox.ref]).status !== 0) {
      pulled.push(IMAGES.busybox.ref);
    }
    const baseDir = mkdtempSync(join(tmpdir(), "opscrew-storage-files-")).replaceAll("\\", "/");
    try {
      const split = splitPlan();
      const storagePlan = DeployPlanSchema.parse({
        ...split,
        services: split.services.filter((s) => s.server !== "data"),
        servers: [
          {
            name: "data",
            target: { provider: "own", mode: "vps-compose", arch: "amd64" },
            storage: {
              kind: "sftp-links",
              hostname: "files.example.com",
              dir: "/srv/storage",
            },
          },
          ...(split.servers ?? []).filter((s) => s.name !== "data"),
        ],
      });
      const appFolder = `${baseDir}/apps/${storagePlan.app.name}`;
      const storageRoot = `${baseDir}/storage`;
      const storageDir = `${storageRoot}/${storagePlan.app.name}/files`;
      write(`${storageRoot}/.opscrew-volume`, `opscrew-volume 1 ${storagePlan.app.name} data\n`);
      const nestedA = `${storageDir}/nested/deep/two words.txt`;
      const nestedB = `${storageDir}/nested/café-über.bin`;
      const contentA = Buffer.from("hello storage world\n", "utf8");
      const contentB = randomBytes(2048);
      mkdirSync(`${storageDir}/nested/deep`, { recursive: true });
      writeFileSync(nestedA, contentA);
      writeFileSync(nestedB, contentB);
      chmodSync(nestedA, 0o640);
      chmodSync(nestedB, 0o600);
      // Set a distinct unusual numeric owner on one file so the tar round-trip proves owner
      // preservation on Linux filesystems (F11, N1; ignored on NTFS bind mounts on Windows).
      docker([
        "run",
        "--rm",
        "-v",
        `${storageDir}:/data`,
        IMAGES.busybox.ref,
        "sh",
        "-c",
        "chown 4321:4321 '/data/nested/deep/two words.txt' || true",
      ]);
      const beforeMeta = docker([
        "run",
        "--rm",
        "-v",
        `${storageDir}:/data:ro`,
        IMAGES.busybox.ref,
        "sh",
        "-c",
        "stat -c '%a %u:%g %s' '/data/nested/deep/two words.txt' '/data/nested/café-über.bin'",
      ]);
      if (process.platform === "linux") {
        expect(beforeMeta).toContain("4321:4321");
      }

      const scriptText = snapshotScript(storagePlan, "data")
        .join("\n")
        .replaceAll("/srv/storage", storageRoot);
      write(`${appFolder}/snapshot.sh`, `${scriptText}\n`);
      write(`${appFolder}/.env`, `APP_IMAGE=ghcr.io/acme/shop@sha256:${"a".repeat(64)}\n`);

      fakeBin(baseDir, { flock: FAKE_FLOCK, df: FAKE_DF });
      const runSnap = (args: string[]) =>
        spawnSync(
          "sh",
          [
            "-c",
            'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec sh "$0" "$@"',
            `${appFolder}/snapshot.sh`,
            ...args,
          ],
          {
            cwd: appFolder,
            env: {
              ...process.env,
              WORK: baseDir,
              MSYS_NO_PATHCONV: "1",
              MSYS2_ARG_CONV_EXCL: "*",
              OPSCREW_APPS_DIR: `${baseDir}/apps`,
            },
            encoding: "utf8",
            timeout: 300_000,
          },
        );

      const taken = runSnap(["take", "manual"]);
      expect(taken.status, `${taken.stdout}${taken.stderr}`).toBe(0);
      const id = taken.stdout.trim();
      expect(id).toMatch(/^\d{8}T\d{6}Z$/);

      const about = JSON.parse(
        readFileSync(`${storageRoot}/.snapshots/${id}/about.json`, "utf8"),
      ) as {
        services: { name: string; files?: number; bytes?: number; sha256?: string; file: string }[];
      };
      const entry = about.services.find((s) => s.name === "data");
      expect(entry).toBeDefined();
      expect(entry?.files).toBe(2);
      expect(entry?.bytes).toBe(contentA.length + contentB.length);
      const archiveSha = createHash("sha256")
        .update(readFileSync(`${storageRoot}/.snapshots/${id}/storage-files.tar`))
        .digest("hex");
      expect(entry?.sha256).toBe(archiveSha);

      // Mutate and remove files, then restore through the approved restore path.
      rmSync(nestedA, { force: true });
      writeFileSync(nestedB, Buffer.from("corrupted"));
      const approval = restoreApprovalLine(id, undefined, Math.floor(Date.now() / 1000) + 1800);
      write(`${appFolder}/${RESTORE_APPROVAL_FILE}`, `${approval}\n`);
      write(`${storageRoot}/${RESTORE_APPROVAL_FILE}`, `${approval}\n`);

      const restored = runSnap(["restore", id]);
      expect(restored.status, `${restored.stdout}${restored.stderr}`).toBe(0);
      // The first file is its owner's again (4321, mode 640), which this process may not be: a
      // container reads it as that owner, as the server's SFTP login or app does.
      const read = (file: string, user: string) =>
        Buffer.from(
          docker([
            "run",
            "--rm",
            "--user",
            user,
            "-v",
            `${storageDir}:/data:ro`,
            IMAGES.busybox.ref,
            "base64",
            file,
          ]),
          "base64",
        );
      const owner = process.platform === "linux" ? "4321:4321" : "0:0";
      expect(read("/data/nested/deep/two words.txt", owner)).toEqual(contentA);
      expect(readFileSync(nestedB)).toEqual(contentB);
      const afterMeta = docker([
        "run",
        "--rm",
        "-v",
        `${storageDir}:/data:ro`,
        IMAGES.busybox.ref,
        "sh",
        "-c",
        "stat -c '%a %u:%g %s' '/data/nested/deep/two words.txt' '/data/nested/café-über.bin'",
      ]);
      expect(afterMeta).toBe(beforeMeta);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
