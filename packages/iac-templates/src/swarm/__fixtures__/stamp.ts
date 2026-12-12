// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/*
 * Runs the Swarm stack's stamp loop against a fake `curl` and `sleep` (stamp.test.ts in a local
 * shell, status.docker.test.ts in the stamp's own image). `docker-api/` holds answers a Docker 28
 * Swarm gave through swarm-status (2026-12-11), for a stack whose app went from busybox 1.38.0
 * (created) to alpine 3.21 (never healthy: updating, rolled back; with stop-first, paused), back to
 * busybox 1.38.0 (redeployed) and on to busybox 1.37.0 (completed).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { testContext } from "../../__fixtures__/plans";
import { portainerTestPlan } from "../../portainer-target/__fixtures__/plans";
import { renderSwarmStack } from "../index";

/** The images of the recorded answers, pinned by digest as the stack's app image is. */
export const API_IMAGES = {
  v1: "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4",
  v2: "alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab",
  v3: "busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec",
} as const;

/** The version the stamp of `image` serves: its digest's first 12 hex digits. */
export function versionOf(image: string): string {
  const start = image.indexOf("@sha256:") + "@sha256:".length;
  return image.slice(start, start + 12);
}

const here = dirname(fileURLToPath(import.meta.url));

/** A recorded answer of Docker's API (`docker-api/<name>`). */
export function apiAnswer(name: string): string {
  return readFileSync(join(here, "docker-api", name), "utf8");
}

/** `shop` on a Portainer Swarm, as the stack tests render it. */
export function stampPlan(): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "tunnel" } });
  return DeployPlanSchema.parse({ ...base, deploy: { ...base.deploy, snapshots: false } });
}

/** The stamp's loop of `plan`'s stack as its shell runs it: Compose turned `$$` into `$`. */
export function stampLoop(plan: DeployPlan = stampPlan()): string {
  const { stack } = renderSwarmStack(plan, testContext(), {
    configs: "external",
    dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
  });
  const doc = parse(stack.content) as { services: { stamp: { entrypoint: string[] } } };
  return (doc.services.stamp.entrypoint[2] ?? "").replaceAll("$$", "$");
}

/** One look of the stamp: what the service and the tasks reads answer; a missing one fails. */
export interface Look {
  service?: string;
  tasks?: string;
}

/**
 * `curl` answers the look's service or tasks read (exit 22 when it has none) and records each URL;
 * `sleep` records what the version file holds after the look (`-` when there is none), and ends
 * the loop after the last look.
 */
const FAKES = [
  "look=0",
  "curl() {",
  "  for url; do :; done",
  '  echo "$url" >> "$WORK/urls"',
  '  case "$url" in',
  '    */services/*) answer="$WORK/look-$look.service" ;;',
  '    */tasks\\?*) answer="$WORK/look-$look.tasks" ;;',
  "    *) return 22 ;;",
  "  esac",
  '  [ -f "$answer" ] || return 22',
  '  cat "$answer"',
  "}",
  "sleep() {",
  '  if [ -f "$WORK/version/version" ]; then cat "$WORK/version/version"; else echo -; fi >> "$WORK/written"',
  "  look=$((look + 1))",
  '  [ "$look" -lt "$LOOKS" ] || exit 0',
  "}",
].join("\n");

/** A shell to run the loop in, which sees the work folder at `at(work)`. */
export interface StampShell {
  at(work: string): string;
  run(
    script: string,
    env: Record<string, string>,
    work: string,
  ): { status: number | null; output: string };
}

/** What the version file held after each look, the URLs read, and the version folder's files. */
export interface StampRun {
  status: number | null;
  output: string;
  written: string[];
  urls: string[];
  files: string[];
}

/** Runs the stamp of `image` in `shell` for `looks`, the version file holding `before` at start. */
export function runStamp(
  shell: StampShell,
  o: { image: string; looks: Look[]; before?: string },
): StampRun {
  const work = mkdtempSync(join(tmpdir(), "opscrew-swarm-stamp-"));
  try {
    mkdirSync(join(work, "version"));
    if (o.before !== undefined) writeFileSync(join(work, "version", "version"), o.before);
    o.looks.forEach((look, n) => {
      if (look.service !== undefined) writeFileSync(join(work, `look-${n}.service`), look.service);
      if (look.tasks !== undefined) writeFileSync(join(work, `look-${n}.tasks`), look.tasks);
    });
    const at = shell.at(work);
    const script = `${FAKES}\n${stampLoop().replaceAll("/version/", `${at}/version/`)}`;
    const result = shell.run(
      script,
      {
        WORK: at,
        LOOKS: String(o.looks.length),
        OPSCREW_APP_IMAGE: o.image,
        OPSCREW_APP_VERSION: versionOf(o.image),
      },
      work,
    );
    const lines = (name: string) =>
      existsSync(join(work, name))
        ? readFileSync(join(work, name), "utf8").trimEnd().split("\n")
        : [];
    return {
      ...result,
      written: lines("written"),
      urls: lines("urls"),
      files: readdirSync(join(work, "version")),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
