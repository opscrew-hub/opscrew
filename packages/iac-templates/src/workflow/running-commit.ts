// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import type { DeployPlan } from "@opscrew/plan-schema";
import { isOwnSwarmPlan, ownSwarmImageTag } from "../swarm/own";
import { environmentName, imageSubpath, run } from "./shared";

/**
 * awk's program that prints the `revision` of each `"vcs": {…}` object in the provenance (its text
 * on one line), when they all name the same one. BuildKit's SLSA v1 provenance keeps the commit
 * buildx read from the checkout at `runDetails.metadata.buildkit_metadata.vcs.revision` (research
 * R5); the request's `"vcs:revision"` argument is another key. A multi-platform image has one such
 * object per platform.
 */
const VCS_REVISION = [
  "{",
  '  while (match($0, /"vcs": *[{][^{}]*[}]/)) {',
  "    vcs = substr($0, RSTART, RLENGTH); $0 = substr($0, RSTART + RLENGTH)",
  '    if (match(vcs, /"revision": *"[^"]*"/)) {',
  '      r = substr(vcs, RSTART, RLENGTH); sub(/^"revision": *"/, "", r); sub(/"$/, "", r)',
  "      if (!(r in seen)) { seen[r] = 1; n++ }",
  "    }",
  "  }",
  "}",
  "END { if (n == 1) for (r in seen) print r }",
];

/**
 * The step `running`, for the `changes` job after a registry login with `packages: read`: one
 * `docker buildx imagetools inspect` of the app's image labelled `opscrew-<env>` (the image the
 * `label` job tagged after the last healthy deploy) gives the label's digest and its provenance.
 * The step outputs `commit`, the commit the provenance names, and `digest`, the label's
 * `<name>@sha256:…`, and logs both. With no label, no provenance, no revision or several, a
 * revision or digest of another form, or a registry error, it outputs and prints nothing, so the
 * job deploys. POSIX shell, for any runner.
 */
export function readRunningCommit(plan: DeployPlan): string[] {
  const environment = environmentName(plan);
  // GitHub doesn't know what an own Docker Swarm runs: the newest version built for it counts.
  const tag = isOwnSwarmPlan(plan) ? ownSwarmImageTag(environment) : `opscrew-${environment}`;
  return [
    "- id: running",
    "  name: Read the commit the running version was built from",
    ...run([
      `name="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')${imageSubpath(plan)}"`,
      "# One read, so the digest and the provenance are the same image's even if the label moves.",
      `if ! inspected="$(docker buildx imagetools inspect "$name:${tag}" --format '{{.Manifest.Digest}}{{"\\n"}}{{json .Provenance}}' 2> /dev/null)"; then exit 0; fi`,
      `digest="$(printf '%s\\n' "$inspected" | sed -n 1p | grep -Ex 'sha256:[0-9a-f]{64}')" || exit 0`,
      "commit=\"$(printf '%s\\n' \"$inspected\" | sed 1d | tr -d '\\r\\n' | awk '",
      ...VCS_REVISION.map((line) => `  ${line}`),
      "' | grep -Ex '[0-9a-f]{40}')\" || exit 0",
      `{ echo "commit=$commit"; echo "digest=$name@$digest"; } >> "$GITHUB_OUTPUT"`,
      'echo "The running image $name@$digest was built from $commit."',
    ]),
  ];
}
