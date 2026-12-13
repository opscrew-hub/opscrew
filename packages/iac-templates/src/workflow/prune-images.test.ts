/**
 * Bug #341: after a successful deploy, remove old unused images of the app's own repository on
 * every server where the app's image runs (app server, extra copy/worker servers, and localhost),
 * keeping the running image and the previous rollback image(s), never touching other repositories,
 * never passing `-f` to `docker rmi`, and treating any removal failure as a warning.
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
  envPrevious?: string;
  releasePreviousDigest?: string;
  /** Stored images as `<id>|<repo>|<tag>|<digest>`. */
  images: readonly string[];
  /** Image refs for which `docker rmi` fails (e.g. still used by another container). */
  inUseRefs?: readonly string[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-prune-imgs-"));
  try {
    const bin = join(dir, "bin");
    const work = join(dir, "app");
    mkdirSync(bin, { recursive: true });
    mkdirSync(work, { recursive: true });

    if (opts.envPrevious !== undefined) {
      writeFileSync(join(work, ".env.previous"), `APP_IMAGE=${opts.envPrevious}\n`);
    }
    if (opts.releasePreviousDigest !== undefined) {
      writeFileSync(
        join(work, ".release.previous"),
        `${JSON.stringify({ digest: opts.releasePreviousDigest, at: "2026-12-13T00:00:00Z" })}\n`,
      );
    }

    const imagesFile = join(dir, "images.txt");
    const inUseFile = join(dir, "in-use.txt");
    const logFile = join(dir, "docker.log");
    writeFileSync(imagesFile, `${opts.images.join("\n")}\n`);
    writeFileSync(inUseFile, `${(opts.inUseRefs ?? []).join("\n")}\n`);
    writeFileSync(logFile, "");

    const dockerStub = join(bin, "docker");
    writeFileSync(
      dockerStub,
      `#!/bin/sh
set -eu
IMAGES_FILE=${JSON.stringify(toPosix(imagesFile))}
IN_USE_FILE=${JSON.stringify(toPosix(inUseFile))}
LOG_FILE=${JSON.stringify(toPosix(logFile))}
printf '%s\\n' "$*" >> "$LOG_FILE"
case "$1" in
  image)
    # docker image inspect --format '{{.Id}}' <ref>
    ref="$5"
    while IFS='|' read -r id repo tag digest; do
      [ -n "$id" ] || continue
      if [ "$ref" = "$repo@$digest" ] || [ "$ref" = "$repo:$tag" ] || [ "$ref" = "$id" ]; then
        printf '%s\\n' "$id"
        exit 0
      fi
    done < "$IMAGES_FILE"
    exit 1 ;;
  images)
    # docker images --no-trunc --digests --format '...' <repo>
    repo=""
    for a do repo="$a"; done
    while IFS='|' read -r id r t d; do
      [ -n "$id" ] || continue
      if [ "$r" = "$repo" ]; then
        printf '%s|%s|%s|%s\\n' "$id" "$r" "$t" "$d"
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
      ...pruneAppImagesCommands(),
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
  it("renders per-repo cleanup in switchCommands (one app and two apps sharing a server) and copyServerSwitchCommands, never docker image prune -a", () => {
    const single = testPlan();
    const singleScript = switchCommands(single, []).join("\n");
    expect(singleScript).toContain("docker images --no-trunc --digests");
    expect(singleScript).toContain('docker rmi "$_img_ref"');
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
    expect(sharedScript).toContain("docker images --no-trunc --digests");
    expect(sharedScript).toContain('docker rmi "$_img_ref"');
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
    expect(copyScript).toContain("docker images --no-trunc --digests");
    expect(copyScript).toContain('docker rmi "$_img_ref"');
    expect(copyScript).not.toContain("docker image prune -a");

    // Preview deploys skip app-level pruning (previews have their own lifecycle).
    const previewScript = switchCommands(single, [], undefined, { preview: true }).join("\n");
    expect(previewScript).not.toContain('docker rmi "$_img_ref"');
  });

  it.skipIf(!BASH_AVAILABLE)(
    "keeps running, .env.previous, and .release.previous images; removes older ones without -f; leaves other repos alone",
    () => {
      const repo = "ghcr.io/acme/shop";
      const dCur = `sha256:${"a".repeat(64)}`;
      const dPrev = `sha256:${"b".repeat(64)}`;
      const dRelPrev = `sha256:${"c".repeat(64)}`;
      const dOld1 = `sha256:${"d".repeat(64)}`;
      const dOld2 = `sha256:${"e".repeat(64)}`;
      const dOther = `sha256:${"f".repeat(64)}`;

      const res = runPrune({
        appImage: `${repo}@${dCur}`,
        envPrevious: `${repo}@${dPrev}`,
        releasePreviousDigest: dRelPrev,
        images: [
          `sha256:${"1".repeat(64)}|${repo}|<none>|${dCur}`,
          `sha256:${"2".repeat(64)}|${repo}|<none>|${dPrev}`,
          `sha256:${"3".repeat(64)}|${repo}|<none>|${dRelPrev}`,
          `sha256:${"4".repeat(64)}|${repo}|<none>|${dOld1}`,
          `sha256:${"5".repeat(64)}|${repo}|<none>|${dOld2}`,
          `sha256:${"6".repeat(64)}|ghcr.io/acme/other-app|<none>|${dOther}`,
          `sha256:${"7".repeat(64)}|postgres|16|<none>`,
        ],
      });

      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).not.toContain("::warning::");
      const rmiCalls = res.log.filter((l) => l.startsWith("rmi "));
      expect(rmiCalls).toEqual([`rmi ${repo}@${dOld1}`, `rmi ${repo}@${dOld2}`]);
      // Only queried this app's repository, never another app or postgres.
      const listCalls = res.log.filter((l) => l.startsWith("images "));
      expect(listCalls).toHaveLength(1);
      expect(listCalls[0]).toContain(repo);
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "cleans up old localhost tagged builds (opscrew-local/<app>:<id>) while keeping current and previous",
    () => {
      const res = runPrune({
        appImage: "opscrew-local/shop:aaaaaaaaaaaa",
        envPrevious: "opscrew-local/shop:bbbbbbbbbbbb",
        images: [
          `sha256:${"1".repeat(64)}|opscrew-local/shop|aaaaaaaaaaaa|<none>`,
          `sha256:${"2".repeat(64)}|opscrew-local/shop|bbbbbbbbbbbb|<none>`,
          `sha256:${"3".repeat(64)}|opscrew-local/shop|cccccccccccc|<none>`,
          `sha256:${"4".repeat(64)}|opscrew-local/other|dddddddddddd|<none>`,
        ],
      });

      expect(res.status, res.stderr).toBe(0);
      expect(res.log.filter((l) => l.startsWith("rmi "))).toEqual([
        "rmi opscrew-local/shop:cccccccccccc",
      ]);
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "warns and exits 0 when docker rmi fails (e.g. another container uses an older image of the same repo)",
    () => {
      const repo = "ghcr.io/acme/shop";
      const dCur = `sha256:${"a".repeat(64)}`;
      const dPrev = `sha256:${"b".repeat(64)}`;
      const dInUse = `sha256:${"d".repeat(64)}`;
      const dFree = `sha256:${"e".repeat(64)}`;

      const res = runPrune({
        appImage: `${repo}@${dCur}`,
        envPrevious: `${repo}@${dPrev}`,
        images: [
          `sha256:${"1".repeat(64)}|${repo}|<none>|${dCur}`,
          `sha256:${"2".repeat(64)}|${repo}|<none>|${dPrev}`,
          `sha256:${"4".repeat(64)}|${repo}|<none>|${dInUse}`,
          `sha256:${"5".repeat(64)}|${repo}|<none>|${dFree}`,
        ],
        inUseRefs: [`${repo}@${dInUse}`],
      });

      expect(res.status).toBe(0);
      expect(res.stdout).toContain("::warning::Could not remove one or more old images");
      // Still attempted and removed the free older image.
      expect(res.log.filter((l) => l.startsWith("rmi "))).toEqual([
        `rmi ${repo}@${dInUse}`,
        `rmi ${repo}@${dFree}`,
      ]);
    },
  );
});
