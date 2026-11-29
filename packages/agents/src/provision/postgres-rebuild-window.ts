import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { appDir, IMAGES, processServices, shellQuote } from "@opscrew/iac-templates";
import { postgresGenerationFolder } from "@opscrew/plan-schema";
import { z } from "zod";
import { bytesText, type RebuildInput, rebuildMinutes, rebuildPaths } from "./postgres-rebuild";
import type { PendingPostgresRelease } from "./postgres-rebuild-stage";

const name = z.string().regex(/^[a-z][a-z0-9-]*$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const Writer = z.strictObject({
  service: name,
  id: hash,
  policy: z.enum(["no", "always", "unless-stopped", "on-failure"]),
  retries: z.number().int().nonnegative(),
});
export const Window = z.strictObject({
  hash,
  release: z.string().regex(/^[a-f0-9]{40}$/),
  writers: z.array(Writer),
  lines: z.array(z.string()),
  estimates: z.array(z.string()),
  previous: hash.optional(),
});
export type PostgresWindow = z.infer<typeof Window>;

/** Read physical bytes, including WAL and every database, on the source immediately before fencing. */
export function windowCapacity(input: RebuildInput, recovered = false): string[] {
  const root = rebuildPaths(input.plan, input.change.service)
    .source.split("/")
    .slice(0, -1)
    .join("/");
  return [
    `used="$(docker exec ${recovered ? '"$recovered"' : shellQuote(hash.parse(input.facts.container))} du -sk /var/lib/postgresql/data | awk 'NR==1 {print $1}')"`,
    `free="$(df -Pk ${shellQuote(root)} | awk 'NR==2 {print $4}')"`,
    'for n in "$used" "$free"; do case "$n" in (""|*[!0-9]*) exit 1;; esac; done',
    'test "$used" -gt 0 && test "$free" -ge "$((4*used+1048576))" || { echo "Insufficient free disk for the frozen copy, archives and rebuilt cluster." >&2; exit 1; }',
  ];
}

/** Bind every running writer and its original restart policy before asking for downtime. */
export async function postgresWindow(
  remote: RemoteExec,
  input: RebuildInput,
  pending: PendingPostgresRelease,
  commit: string,
  previous?: string,
): Promise<PostgresWindow> {
  const { plan, facts, change } = input;
  const names = [...new Set(["app", ...processServices(plan), change.service.name])];
  const paths = rebuildPaths(plan, change.service);
  if (previous) hash.parse(previous);
  name.array().parse(names);
  const look = [
    "set -eu",
    `cd ${shellQuote(appDir(plan))}`,
    `parent="$(dirname ${shellQuote(paths.source)})"; test "$(readlink -f "$parent")" = "$parent" && test -x "$parent" && test -w "$parent" || exit 74`,
    ...(previous
      ? [
          `prior=${shellQuote(`${paths.candidate}/window-${previous}`)}; test "$(cat "$prior/state")" = recovered && test "$(cat "$prior/identity")" = ${shellQuote(previous)}`,
          'recovered="$(cat "$prior/recovered-source")"; printf "recovered %s\\n" "$recovered"',
        ]
      : []),
    `releasing="$(docker ps -q --filter ${shellQuote(`label=com.docker.compose.project=${plan.app.name}`)} --filter label=com.docker.compose.service=release)"; test -z "$releasing"`,
    `for service in ${names.map(shellQuote).join(" ")}; do`,
    '  ids="$(docker compose ps --status running -q "$service")"',
    '  for id in $ids; do printf "%s " "$service"; docker inspect -f \'{{.Id}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.RestartPolicy.MaximumRetryCount}}\' "$id"; done',
    "done",
    ...windowCapacity(input, previous !== undefined),
    'echo "space $free $used"',
  ].join("\n");
  const r = await remote.run("sh -s", { input: look + "\n", timeoutMs: 120000 });
  if (r.exitCode === 74 && !r.timedOut)
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The deploy login cannot fence the original PostgreSQL source under its protected data parent. Keep the source running and use the supported host-administrator workflow before cutover.",
    );
  if (r.timedOut || r.exitCode !== 0)
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The live database writers could not be verified, or a release command is still running.",
    );
  let free = 0;
  let physical = 0;
  let sourceId = previous ? undefined : facts.container;
  const writers = [];
  for (const row of r.stdout.trim().split(/\r?\n/)) {
    const [service, id, policy, retries] = row.split(" ");
    if (service === "recovered" && previous) {
      sourceId = hash.parse(id);
      continue;
    }
    if (service === "space") {
      free = Number(id) * 1024;
      physical = Number(policy) * 1024;
      continue;
    }
    const writer = Writer.parse({ service, id, policy, retries: Number(retries) });
    if (!names.includes(writer.service))
      throw new OpsCrewError("PHASE_PRECONDITION", "Unexpected database writer service.");
    writers.push(writer);
  }
  writers.sort((a, b) => a.id.localeCompare(b.id));
  const databases = writers.filter((w) => w.service === change.service.name);
  if (
    databases.length !== 1 ||
    databases[0]?.id !== sourceId ||
    !writers.some((w) => w.service === "app")
  )
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The running database or app no longer matches this rehearsal.",
    );
  if (
    !Number.isSafeInteger(physical) ||
    physical <= 0 ||
    !Number.isSafeInteger(free) ||
    free < 4 * physical + 1024 ** 3
  )
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The cutover needs room for the frozen cluster copy, final archive, index build and restored cluster, plus 1 GiB.",
    );
  const lines = [
    `Stop the app and its running writers (${writers.map((w) => w.service).join(", ")}) on ${plan.app.name}, then disable the original database's restarts and fence its mount.`,
    `Retain ${paths.source} as an intact protected copy. Clone the stopped cluster read-only using its original image and take a new logical backup after all writes ended.`,
    `Restore and compare rows, sequences, large objects, ownership, grants, row-level policies, functions and triggers. Serve the verified generation at ${postgresGenerationFolder(plan.app.name, change.service.name, pending.rehearsal)} using committed release ${commit}.`,
    "Before the new database can accept any writer, a failed cutover recovers the original. Afterwards recovery rolls forward to preserve new writes. Keep both backups and the old cluster.",
    "The application is unavailable during the final copy and restore. The change uses local disk, and rebuilding indexes with glibc can fail when text comparison changes.",
  ];
  const approval = sha256Hex(
    canonicalJson({
      kind: "postgres-extension-activate",
      version: 1,
      stage: pending.stage,
      app: plan.app.name,
      environment: input.environment,
      source: facts.container,
      sourceImage: facts.image,
      compose: pending.targetCompose,
      archive: pending.archive,
      rehearsal: pending.rehearsal,
      helper: IMAGES.python.ref,
      target: IMAGES.pgvector.ref,
      release: commit,
      previous: previous ?? null,
      writers,
      lines,
    }),
  );
  return Window.parse({
    hash: approval,
    release: commit,
    writers,
    lines,
    estimates: [
      `The source cluster occupies ${bytesText(physical)}. The destination filesystem has ${bytesText(free)} free. Allow about ${rebuildMinutes(physical) * 2} minutes for this window, depending on storage throughput and index size.`,
    ],
    ...(previous ? { previous } : {}),
  });
}
