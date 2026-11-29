import { rm } from "node:fs/promises";
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex, writeFileAtomic } from "@opscrew/core";
import { appDir, shellQuote } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  type PendingPostgresRelease,
  PendingSchema,
  pendingPostgresFile,
} from "./postgres-rebuild-stage";

export const POSTGRES_CHECKPOINT = ".opscrew-postgres-release.json";
const text = (record: PendingPostgresRelease) => canonicalJson(PendingSchema.parse(record)) + "\n";
export const checkpointDigest = (record: PendingPostgresRelease) => sha256Hex(text(record));
const failed = () =>
  new OpsCrewError(
    "PHASE_PRECONDITION",
    "The server's protected PostgreSQL release record changed or could not be verified. Read the plan again with the same environment.",
  );

function preamble(plan: DeployPlan) {
  return [
    "set -eu",
    "umask 077",
    `cd ${shellQuote(appDir(plan))}`,
    `p=${POSTGRES_CHECKPOINT}`,
    'test ! -L "$p"; if [ -e "$p" ]; then test -f "$p" && test "$(stat -c %a:%u:%h "$p")" = "600:$(id -u):1" && test "$(stat -c %s "$p")" -lt 131072 || exit 1; fi',
  ];
}

export async function hostCheckpoint(remote: RemoteExec, plan: DeployPlan) {
  const script = [...preamble(plan), 'if [ -f "$p" ]; then cat "$p"; else echo absent; fi'].join(
    "\n",
  );
  const result = await remote.run("sh -s", { input: script + "\n" });
  if (result.timedOut || result.exitCode !== 0) throw failed();
  if (result.stdout.trim() === "absent") return undefined;
  try {
    return PendingSchema.parse(JSON.parse(result.stdout));
  } catch {
    throw failed();
  }
}

/** The server owns the record. A compare-and-swap under the deployment lock precedes the local cache. */
export async function saveCheckpoint(
  deps: PhaseDeps,
  remote: RemoteExec,
  plan: DeployPlan,
  old: PendingPostgresRelease | undefined,
  next: PendingPostgresRelease | undefined,
  guards: readonly string[] = [],
) {
  const wanted = next ? checkpointDigest(next) : "absent";
  const before = old ? checkpointDigest(old) : "absent";
  const script = [
    ...preamble(plan),
    "exec 7>.start.lock; flock -n 7 || exit 1",
    'actual=absent; if [ -e "$p" ]; then actual="$(sha256sum "$p" | cut -d " " -f 1)"; fi',
    `if [ "$actual" != ${wanted} ]; then`,
    `  test "$actual" = ${before}`,
    ...guards,
    ...(next
      ? [
          '  tmp="$(mktemp .opscrew-pg-record.XXXXXXXX)"',
          `  printf %s ${shellQuote(Buffer.from(text(next), "utf8").toString("base64"))} | base64 -d > "$tmp"`,
          `  test "$(sha256sum "$tmp" | cut -d " " -f 1)" = ${wanted}`,
          '  sync -f "$tmp"; mv -T "$tmp" "$p"',
        ]
      : ['  rm -f "$p"']),
    "  sync -f .",
    "fi",
    `printf '%s\\n' ${wanted}`,
  ].join("\n");
  // If final cleanup is interrupted, a fresh workstation can still discover the server record.
  if (!next) await rm(pendingPostgresFile(deps), { force: true });
  const result = await remote.run("sh -s", { input: script + "\n" });
  if (result.timedOut || result.exitCode !== 0 || result.stdout.trim() !== wanted) throw failed();
  if (next) await writeFileAtomic(pendingPostgresFile(deps), text(next));
}
