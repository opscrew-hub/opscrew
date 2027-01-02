/**
 * Bug #341: after a successful deploy, remove old unused images of the app's own repository on
 * every server where the app's image runs (app server, extra copy/worker servers, and localhost),
 * keeping image IDs referenced by `$APP_IMAGE` and every app folder's `.env` and `.env.previous`
 * on the server, never touching other repositories, never passing `-f` to `docker rmi`, and
 * treating any removal failure as a warning.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { copyServerSwitchCommands, pruneAppImagesCommands, switchCommands } from "./switch";

const BASH_AVAILABLE = spawnSync("sh", ["-c", "exit 0"]).status === 0;

function toPosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, (_, d: string) => `/${d.toLowerCase()}/`);
}

function runPrune(opts: {
  appImage: string;
  envCurrent?: string;
  envPrevious?: string;
  /** Sibling app folders under `apps/<name>` with `.env` / `.env.previous` (shared server). */
  siblings?: Record<string, { env?: string; envPrevious?: string }>;
  /** Stored images as `<id>|<repo>|<tag>|<digest>` (optional 5th field: alias repo for inspect). */
  images: readonly string[];
  /** Image IDs for which `docker rmi` fails (e.g. still used by another container). */
  inUseIds?: readonly string[];
  /** Image IDs' commit labels. */
  commits?: Readonly<Record<string, string>>;
  /** Image IDs whose release succeeded, the last first. */
  released?: readonly string[];
  plan?: Pick<DeployPlan, "environment">;
  /** Simulate `docker images` exiting non-zero. */
  imagesExitCode?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-prune-imgs-"));
  try {
    const bin = join(dir, "bin");
    const apps = join(dir, "apps");
    const work = join(apps, "shop-staging");
    mkdirSync(bin, { recursive: true });
    mkdirSync(work, { recursive: true });

    if (opts.envCurrent !== undefined) {
      writeFileSync(join(work, ".env"), `APP_IMAGE=${opts.envCurrent}\n`);
    }
    if (opts.envPrevious !== undefined) {
      writeFileSync(join(work, ".env.previous"), `APP_IMAGE=${opts.envPrevious}\n`);
    }
    if (opts.released !== undefined) {
      mkdirSync(join(work, ".opscrew-release"));
      writeFileSync(join(work, ".opscrew-release", "released"), `${opts.released.join("\n")}\n`);
    }
    for (const [name, files] of Object.entries(opts.siblings ?? {})) {
      const sibling = join(apps, name);
      mkdirSync(sibling, { recursive: true });
      if (files.env !== undefined) {
        writeFileSync(join(sibling, ".env"), `APP_IMAGE=${files.env}\n`);
      }
      if (files.envPrevious !== undefined) {
        writeFileSync(join(sibling, ".env.previous"), `APP_IMAGE=${files.envPrevious}\n`);
      }
    }

    const imagesFile = join(dir, "images.txt");
    const inUseFile = join(dir, "in-use.txt");
    const commitsFile = join(dir, "commits.txt");
    writeFileSync(
      commitsFile,
      Object.entries(opts.commits ?? {})
        .map(([id, commit]) => `${id} ${commit}\n`)
        .join(""),
    );
    const logFile = join(dir, "docker.log");
    writeFileSync(imagesFile, `${opts.images.join("\n")}\n`);
    writeFileSync(inUseFile, `${(opts.inUseIds ?? []).join("\n")}\n`);
    writeFileSync(logFile, "");

    const dockerStub = join(bin, "docker");
    writeFileSync(
      dockerStub,
      `#!/bin/sh
set -eu
IMAGES_FILE=${JSON.stringify(toPosix(imagesFile))}
IN_USE_FILE=${JSON.stringify(toPosix(inUseFile))}
COMMITS_FILE=${JSON.stringify(toPosix(commitsFile))}
LOG_FILE=${JSON.stringify(toPosix(logFile))}
IMAGES_EXIT=${String(opts.imagesExitCode ?? 0)}
printf '%s\\n' "$*" >> "$LOG_FILE"
case "$1" in
  image)
    # docker image inspect --format '{{.Id}}' <ref>
    ref="$5"
    norm_ref="\${ref#docker.io/}"
    while IFS='|' read -r id repo tag digest; do
      [ -n "$id" ] || continue
      norm_repo="\${repo#docker.io/}"
      if [ "$ref" = "$repo@$digest" ] || [ "$ref" = "$repo:$tag" ] || [ "$ref" = "$id" ] || [ "$norm_ref" = "$norm_repo@$digest" ] || [ "$norm_ref" = "$norm_repo:$tag" ]; then
        case "$4" in
          *Labels*) sed -n "s/^$id //p" "$COMMITS_FILE" ;;
          *) printf '%s\\n' "$id" ;;
        esac
        exit 0
      fi
    done < "$IMAGES_FILE"
    exit 1 ;;
  images)
    if [ "$IMAGES_EXIT" -ne 0 ]; then exit "$IMAGES_EXIT"; fi
    # docker images --no-trunc --format '{{.ID}}' <repo>
    repo=""
    for a do repo="$a"; done
    norm_q="\${repo#docker.io/}"
    while IFS='|' read -r id r t d; do
      [ -n "$id" ] || continue
      norm_r="\${r#docker.io/}"
      if [ "$r" = "$repo" ] || [ "$norm_r" = "$norm_q" ]; then
        printf '%s\\n' "$id"
      fi
    done < "$IMAGES_FILE"
    exit 0 ;;
  rmi)
    shift
    for a do
      case "$a" in
        -f|--force) echo "forbidden -f" >&2; exit 99 ;;
      esac
    done
    target="$1"
    if grep -qxF -- "$target" "$IN_USE_FILE" 2>/dev/null; then
      echo "Error response from daemon: conflict: unable to delete $target (image is being used)" >&2
      exit 1
    fi
    exit 0 ;;
esac
exit 1
`,
    );
    chmodSync(dockerStub, 0o755);

    const script = [
      "set -eu",
      `PATH=${JSON.stringify(toPosix(bin))}:"$PATH"`,
      `cd ${JSON.stringify(toPosix(work))}`,
      `APP_IMAGE=${JSON.stringify(opts.appImage)}`,
      ...pruneAppImagesCommands(opts.plan),
    ].join("\n");

    const res = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    const log = readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "", log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("post-deploy per-repo old image cleanup (#341)", () => {
  it("renders per-repo ID cleanup in switchCommands (one app and shared server) and copyServerSwitchCommands, never docker image prune -a", () => {
    const single = testPlan();
    const singleScript = switchCommands(single, []).join("\n");
    expect(singleScript).toContain("docker images --no-trunc --format '{{.ID}}'");
    expect(singleScript).toContain('docker rmi "$_img_id"');
    expect(singleScript).toContain("for _env_file in ../*/.env ../*/.env.previous; do");
    expect(singleScript).not.toContain("docker image prune -a");
    expect(singleScript).not.toContain("docker rmi -f");

    const secondApp: DeployPlan = {
      ...single,
      app: { ...single.app, name: "blog" },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        edge: "caddy",
        shares: { app: "shop", provider: "hetzner" },
      },
    };
    const sharedScript = switchCommands(secondApp, []).join("\n");
    expect(sharedScript).toContain("docker images --no-trunc --format '{{.ID}}'");
    expect(sharedScript).toContain('docker rmi "$_img_id"');
    expect(sharedScript).not.toContain("docker image prune -a");

    // Copy server (extra web copy) also cleans up old app images after switching.
    const scaled: DeployPlan = {
      ...single,
      app: { ...single.app, servers: ["web2"] },
      servers: [
        {
          name: "web2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      network: {
        range: "10.99.0.0/24",
        publicSsh: true,
        members: [
          { name: "app", address: "10.99.0.1", port: 51820, publicKey: `${"A".repeat(43)}=` },
          { name: "web2", address: "10.99.0.2", port: 51820, publicKey: `${"B".repeat(43)}=` },
        ],
        devices: [],
        grants: [],
      },
    };
    const copyScript = copyServerSwitchCommands(scaled, "web2").join("\n");
    expect(copyScript).toContain("docker images --no-trunc --format '{{.ID}}'");
    expect(copyScript).toContain('docker rmi "$_img_id"');
    expect(copyScript).not.toContain("docker image prune -a");
  });

  it("skips old-image cleanup on preview deploys and guards canary deploys inside MODE != canary", () => {
    const plan = testPlan();
    const previewScript = switchCommands(plan, [], undefined, { preview: true }).join("\n");
    expect(previewScript).not.toContain("docker rmi");

    const canaryPlan: DeployPlan = {
      ...plan,
      scaling: { canary: { enabled: true } },
    };
    const canaryScript = switchCommands(canaryPlan, []).join("\n");
    const guardIdx = canaryScript.lastIndexOf('if [ "$MODE" != canary ]; then');
    const pruneIdx = canaryScript.indexOf('docker rmi "$_img_id"');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(pruneIdx).toBeGreaterThan(guardIdx);
    const afterGuard = canaryScript.slice(guardIdx);
    const guardMatch = /\nfi(?:\n|$)/.exec(afterGuard);
    expect(guardMatch).not.toBeNull();
    expect(afterGuard.slice(0, guardMatch?.index)).toContain('docker rmi "$_img_id"');
  });

  it.skipIf(!BASH_AVAILABLE)(
    "keeps the last released image of another commit where the app's user releases it (123)",
    () => {
      const repo = "localhost/opscrew/shop";
      const id = (digit: string) => `sha256:${digit.repeat(64)}`;
      const named = (digit: string) => `${repo}:sha256-${digit.repeat(64)}`;
      const row = (digit: string) => `${id(digit)}|${repo}|sha256-${digit.repeat(64)}|`;
      // Commit b was released twice, so `.env.previous` names b as well; a ran before it.
      const input = {
        appImage: named("4"),
        envCurrent: named("4"),
        envPrevious: named("3"),
        images: ["4", "3", "2", "1"].map(row),
        commits: { [id("4")]: "b", [id("3")]: "b", [id("2")]: "a", [id("1")]: "0" },
        released: [id("3"), id("2"), id("1")],
      };
      const plan = {
        environment: {
          deploySource: { from: "main" },
          runner: "none",
          secrets: "server",
        },
      } as Pick<DeployPlan, "environment">;
      const removed = (log: readonly string[]) => log.filter((line) => line.startsWith("rmi "));
      const kept = runPrune({ ...input, plan });
      expect(kept.status, kept.stderr).toBe(0);
      expect(removed(kept.log)).toEqual([`rmi ${id("1")}`]);
      expect(removed(runPrune(input).log)).toEqual([`rmi ${id("1")}`, `rmi ${id("2")}`]);
      // A newer image that was sent for a release that never started takes nobody's place.
      const never = runPrune({
        ...input,
        plan,
        images: ["5", "4", "3", "2", "1"].map(row),
        commits: { ...input.commits, [id("5")]: "c" },
      });
      expect(removed(never.log)).toEqual([`rmi ${id("1")}`, `rmi ${id("5")}`]);
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "keeps current and previous images across sibling environments sharing one repository, removes older images of that repo, and never touches other repos",
    () => {
      const repo = "ghcr.io/acme/shop";
      const d1 = `sha256:${"1".repeat(64)}`;
      const d2 = `sha256:${"2".repeat(64)}`;
      const d4 = `sha256:${"4".repeat(64)}`;
      const d5 = `sha256:${"5".repeat(64)}`;
      const d6 = `sha256:${"6".repeat(64)}`;
      const d7 = `sha256:${"7".repeat(64)}`;
      const otherD = `sha256:${"9".repeat(64)}`;

      // Prod runs d5 with rollback d4; staging deploys d7 with rollback d6 on the same server.
      const res = runPrune({
        appImage: `${repo}@${d7}`,
        envCurrent: `${repo}@${d7}`,
        envPrevious: `${repo}@${d6}`,
        siblings: {
          shop: {
            env: `${repo}@${d5}`,
            envPrevious: `${repo}@${d4}`,
          },
        },
        images: [
          `sha256:id7|${repo}|<none>|${d7}`,
          `sha256:id6|${repo}|<none>|${d6}`,
          `sha256:id5|${repo}|<none>|${d5}`,
          `sha256:id4|${repo}|<none>|${d4}`,
          `sha256:id2|${repo}|<none>|${d2}`,
          `sha256:id1|${repo}|<none>|${d1}`,
          `sha256:id1|${repo}|v1|${d1}`, // duplicate ID to prove deduplication
          `sha256:pg1|postgres|17|<none>`,
          `sha256:other|ghcr.io/acme/blog|<none>|${otherD}`,
        ],
      });

      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).not.toContain("::warning::");
      const rmiCalls = res.log.filter((l) => l.startsWith("rmi "));
      expect(rmiCalls.sort()).toEqual(["rmi sha256:id1", "rmi sha256:id2"]);
      // Never touched prod's running d5 or prod's rollback d4, nor other repos.
      expect(res.log.some((l) => l.includes("sha256:id4"))).toBe(false);
      expect(res.log.some((l) => l.includes("sha256:id5"))).toBe(false);
      expect(res.log.some((l) => l.includes("postgres") || l.includes("blog"))).toBe(false);
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "keeps by image ID when Docker Hub lists user/app while APP_IMAGE uses docker.io/user/app",
    () => {
      const dCur = `sha256:${"a".repeat(64)}`;
      const dOld = `sha256:${"b".repeat(64)}`;
      const res = runPrune({
        appImage: `docker.io/acme/shop@${dCur}`,
        envCurrent: `docker.io/acme/shop@${dCur}`,
        images: [`sha256:id-cur|acme/shop|latest|${dCur}`, `sha256:id-old|acme/shop|old|${dOld}`],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.log.filter((l) => l.startsWith("rmi "))).toEqual(["rmi sha256:id-old"]);
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "strips port-bearing registry tags cleanly (localhost:5000/acme/shop:v3) and warns without failing when an image is still in use",
    () => {
      const repo = "localhost:5000/acme/shop";
      const res = runPrune({
        appImage: `${repo}:v3`,
        envPrevious: `${repo}:v2`,
        images: [
          `sha256:id3|${repo}|v3|<none>`,
          `sha256:id2|${repo}|v2|<none>`,
          `sha256:id1|${repo}|v1|<none>`,
        ],
        inUseIds: ["sha256:id1"],
      });

      expect(res.status, res.stderr).toBe(0);
      expect(res.log).toContain("rmi sha256:id1");
      expect(res.stdout).toContain(`::warning::Could not remove one or more old images of ${repo}`);
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "succeeds silently when docker images returns empty or exits non-zero",
    () => {
      const empty = runPrune({
        appImage: "ghcr.io/acme/shop:v1",
        images: [],
      });
      expect(empty.status, empty.stderr).toBe(0);
      expect(empty.stdout).not.toContain("::warning::");
      expect(empty.log.filter((l) => l.startsWith("rmi "))).toEqual([]);

      const failing = runPrune({
        appImage: "ghcr.io/acme/shop:v1",
        images: ["sha256:id1|ghcr.io/acme/shop|v0|<none>"],
        imagesExitCode: 1,
      });
      expect(failing.status, failing.stderr).toBe(0);
      expect(failing.stdout).not.toContain("::warning::");
      expect(failing.log.filter((l) => l.startsWith("rmi "))).toEqual([]);
    },
  );
});
