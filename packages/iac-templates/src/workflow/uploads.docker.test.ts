// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * A deploy's upload to a disk that fills up (#789): the real upload lines of every Git host's
 * pipeline, over SSH and on the machine itself, to the app's server, an extra server and a copy, in
 * the app's folder on a small ext4 disk. Each upload runs with no room, then with 4 KiB more, and so
 * on until it fits. Until then every file of the running version stays as it was, byte for byte,
 * the message says that the disk is full, and nothing of the upload is left. The one that fits puts
 * all of it in place, the env files and `mask.re` in the files they were, and takes away what a
 * killed run left. Then, on a full disk again, the values kept before the upload go back.
 *
 * The container is a server's Ubuntu 24.04, `--privileged` to mount that disk. Runs only with
 * OPSCREW_DOCKER_TESTS=1. It removes its container, and the image if it pulled it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, splitPlan } from "./__fixtures__/plans";
import { scalingPlan } from "./__fixtures__/scaling";
import { skipReason, write } from "./__fixtures__/sh";
import { renderAzurePipeline } from "./azure-pipelines";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import { renderGitLabPipeline } from "./gitlab";
import { valuesBackCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping uploads to a full disk on Docker: ${reason}`);

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";

/** Every string in the parsed YAML `node`, in its order. */
function strings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (node === null || typeof node !== "object") return [];
  return Object.values(node).flatMap(strings);
}

/** The upload in `script`: from where it says how it fails to where all of it is in place. */
function uploadOf(script: string): string {
  const lines = script.split("\n");
  const from = lines.indexOf("upload_failed() {");
  const to = lines.indexOf("OPSCREW_PLACE", from);
  expect(from, script.slice(0, 400)).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return lines.slice(from, to + 1).join("\n");
}

/** The upload in the step `name` of the deploy job in `plan`'s workflow. */
function stepUpload(plan: DeployPlan, name: string): string {
  type Step = { name?: string; run?: string };
  const workflow = parse(workflowWithScripts(plan, testContext()).content) as {
    jobs: Record<string, { steps?: Step[] }>;
  };
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  const run = steps.find((step) => step.name === name)?.run;
  if (run === undefined) throw new Error(`No step ${name}: ${steps.map((s) => s.name).join(", ")}`);
  return uploadOf(run);
}

const pipeline = (content: string) =>
  uploadOf(strings(parseAllDocuments(content).map((one) => one.toJS())).join("\n"));
/** The test plan with its deploys on another Git host. */
const on = (cicd: Record<string, string>) =>
  DeployPlanSchema.parse({ ...testPlan(), cicd: { ...cicd, branch: "main" } });

const UPLOAD = "Upload runtime files and environment";

interface Case {
  name: string;
  plan: () => DeployPlan;
  upload: (plan: DeployPlan) => string;
  shell: "bash" | "sh";
}

const CASES: Case[] = [
  {
    name: "github-ssh",
    plan: () => splitPlan(),
    upload: (plan) => stepUpload(plan, UPLOAD),
    shell: "bash",
  },
  {
    name: "github-on-the-server",
    plan: () => inEnvironment(splitPlan(), { runner: "server" }),
    upload: (plan) =>
      stepUpload(plan, "Copy the runtime files and environment into the app's folder"),
    shell: "bash",
  },
  {
    name: "github-extra-server",
    plan: () => splitPlan(),
    upload: (plan) => stepUpload(plan, "Update the services on the server data"),
    shell: "bash",
  },
  {
    name: "github-copy",
    plan: () => scalingPlan({ scaled: false }),
    upload: (plan) => stepUpload(plan, "Prepare and pre-pull on copy server web-2"),
    shell: "bash",
  },
  {
    name: "gitlab",
    plan: () => on({ provider: "gitlab-ci", registry: "gitlab-registry" }),
    upload: (plan) => pipeline(renderGitLabPipeline(plan, testContext()).content),
    shell: "sh",
  },
  {
    name: "azure",
    plan: () =>
      on({
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
      }),
    upload: (plan) =>
      pipeline(
        renderAzurePipeline(plan, testContext({ github: { owner: "acme/Shop", repo: "Web" } }))
          .content,
      ),
    shell: "bash",
  },
  {
    name: "bitbucket",
    plan: () => on({ provider: "bitbucket-pipelines", registry: "bitbucket-packages" }),
    upload: (plan) => pipeline(renderBitbucketPipeline(plan, testContext()).content),
    shell: "bash",
  },
];

const text = (version: string, name: string, kib: number) =>
  `${`# ${version} of ${name}\n`.repeat(Math.ceil((kib * 1024) / (8 + version.length + name.length)))}`;

/** A certificate and its key, in shape alone. */
const pem = (version: string) =>
  ["CERTIFICATE", "PRIVATE KEY"]
    .map((kind) => `-----BEGIN ${kind}-----\n${version}\n-----END ${kind}-----`)
    .join("\n");

/** `script` of `name` with what it reads: the repository's files and the job's variables, twice. */
function prepare(dir: string, one: Case): void {
  const upload = one.upload(one.plan());
  const names = new Set(
    [...upload.matchAll(/\$\{?(OPSCREW_(?!SSH_DIR)[A-Z0-9_]+)/g)].map(
      (match) => match[1] as string,
    ),
  );
  const copied = upload
    .split("\n")
    .filter((line) => /^(scp|cp -r) /.test(line))
    .flatMap((line) => line.split(" ").map((word) => word.replaceAll("'", "")))
    .filter((word) => word.startsWith("opscrew/"));
  for (const [version, kib] of [
    ["old", 1],
    ["new", 24],
  ] as const) {
    const at = join(dir, one.name, version);
    for (const path of copied) {
      const file = /\.[a-z]+$/.test(path);
      for (const part of file ? [""] : ["/db/my.cnf", "/queue/a.conf"]) {
        write(join(at, "repo", `${path}${part}`), text(version, `${path}${part}`, kib));
      }
      // What doesn't change.
      if (!file) write(join(at, "repo", path, "same.conf"), text("same", path, 4));
    }
    for (const name of names) {
      const env = Array.from(
        { length: kib * 20 },
        (_, i) => `${name}_${i}=${version}-value-${i}-${"x".repeat(24)}`,
      );
      write(join(at, "env", name), name.includes("TLS") ? pem(version) : env.join("\n"));
    }
  }
  write(
    join(dir, one.name, "upload.sh"),
    [
      "set -eu",
      ...(one.shell === "bash" ? ["set -o pipefail", "ssh_opts=(-o BatchMode=yes)"] : []),
      "HOST=server DEPLOY_HOST=server SSH_OPTS= OPSCREW_SSH_DIR=/tmp GITHUB_RUN_ID=42 GITHUB_RUN_ATTEMPT=1",
      "dir=/srv/apps/shop tls=/srv/edge/tls/shop",
      'for _f in "$1"/env/*; do export "$(basename "$_f")=$(cat "$_f")"; done',
      'cd "$1/repo"',
      upload,
      "",
    ].join("\n"),
  );
  write(join(dir, one.name, "back.sh"), `${valuesBackCommands(one.plan()).join("\n")}\n`);
  write(join(dir, one.name, "shell"), one.shell);
}

const DRIVER = `#!/bin/bash
set -euo pipefail
command -v mkfs.ext4 > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends e2fsprogs; } > /dev/null 2>&1
app=/srv/apps/shop
useradd --create-home deploy
mkdir -p "$app" /srv/edge/tls
chown -R deploy:deploy /srv/edge
truncate -s 64M /disk.img
loop="$(losetup -f)"
[ -b "$loop" ] || mknod "$loop" b 7 "\${loop#/dev/loop}"
trap 'cd / && { mountpoint -q "$app" && umount "$app"; } || true' EXIT
cat > /usr/local/bin/ssh <<'SSH'
#!/bin/bash
while [[ "$1" != deploy@* ]]; do shift; done
shift
exec sh -c "$*"
SSH
cat > /usr/local/bin/scp <<'SCP'
#!/bin/bash
words=()
while [ $# -gt 0 ]; do
  case "$1" in -r) ;; -P|-i|-o) shift ;; *) words+=("$1") ;; esac
  shift
done
last="\${words[-1]}"; unset 'words[-1]'
exec cp -r "\${words[@]}" "\${last#*:}"
SCP
chmod 0755 /usr/local/bin/ssh /usr/local/bin/scp
as_deploy() { setpriv --reuid deploy --regid deploy --clear-groups "$@"; }
# What the app's folder holds: each file with its mode, owner and text.
sums() { (cd "$app" && find . -type f ! -name fill ! -path './.values.before/*' -exec stat -c '%n %a %U' {} + -exec sha256sum {} + | sort); }
fill() { as_deploy dd if=/dev/zero of="$app/fill" bs=4k 2> /dev/null || true; sync; }
for case in /t/*/; do
  name="$(basename "$case")"; shell="$(cat "$case/shell")"
  mkfs.ext4 -q -F /disk.img
  mount -o loop /disk.img "$app"
  chown deploy:deploy "$app"
  upload() { as_deploy "$shell" "$case/upload.sh" "$case/$1" > /tmp/out 2>&1; }
  upload old || { cat /tmp/out; echo "$name: the first upload failed"; umount "$app"; continue; }
  as_deploy sh -c "echo APP_IMAGE=old > $app/.env"
  before="$(sums)"
  inodes="$(cd "$app" && stat -c '%n %i' *.env mask.re 2> /dev/null || true)"
  fill
  failed=0; changed=0; silent=0; left=0
  for free in $(seq 0 400); do
    truncate -s "$(( $(stat -c %s "$app/fill") - (free > 0 ? 4096 : 0) ))" "$app/fill"
    sync
    if [ "$free" -gt 0 ] && as_deploy mkdir "$app/.upload" 2> /dev/null; then as_deploy touch "$app/.upload/left.env" 2> /dev/null || true; fi
    if upload new; then break; fi
    failed=$((failed + 1))
    [ "$(sums)" = "$before" ] || { changed=$((changed + 1)); diff <(echo "$before") <(sums) | head -5; }
    grep -q "The disk of .* is full, so OpsCrew could not put the new version's files there" /tmp/out || { silent=$((silent + 1)); cat /tmp/out; }
    [ ! -e "$app/.upload" ] || left=$((left + 1))
  done
  echo "$name: changed $changed, without the message $silent, left behind $left"
  [ "$failed" -ge 5 ] && echo "$name: failed often enough" || echo "$name: failed only $failed times"
  [ "$free" -lt 400 ] && echo "$name: fits in the end"
  if [ -e "$app/.upload" ] || [ -e "$app/left.env" ]; then echo "$name: leftovers"; fi
  if grep -rlE '^# old |=old-value' "$app" --exclude=fill --exclude='*.previous' --exclude-dir=.values.before; then echo "$name: old text"; fi
  [ "$(cd "$app" && stat -c '%n %i' *.env mask.re 2> /dev/null || true)" = "$inodes" ] && echo "$name: the same env files"
  if [ -f "$app/app.env" ]; then
    grep -q "=old-value" "$app/app.env.previous" && echo "$name: keeps the earlier values"
  fi
  if [ -d "$app/.values.before" ]; then
    fill
    as_deploy env OPSCREW_APPS_DIR=/srv/apps sh "$case/back.sh" 42.1 > /tmp/out 2>&1 || { echo "$name: back ended $?"; cat /tmp/out; }
    grep -q "=old-value" "$app/app.env" && ! grep -q "=new-value" "$app/app.env" && echo "$name: the values are back"
  fi
  umount "$app"
done
`;

describe.skipIf(reason !== undefined)("an upload to a disk that fills up", () => {
  let dir = "";
  let said = "";
  const pulled = reason === undefined && !hasImage(UBUNTU);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-upload-disk-"));
    for (const one of CASES) prepare(join(dir, "t"), one);
    write(join(dir, "driver.sh"), DRIVER);
    if (pulled) docker(["pull", "-q", UBUNTU]);
    said = docker([
      ...["run", "--rm", "--privileged", "-v", `${join(dir, "t")}:/t:ro`],
      ...["-v", `${join(dir, "driver.sh")}:/driver.sh:ro`, UBUNTU, "bash", "/driver.sh"],
    ]);
  }, 900_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
  });

  it.each(CASES.map(({ name }) => name))("leaves the running version's files whole: %s", (name) => {
    const lines = said.split("\n").filter((line) => line.startsWith(`${name}: `));
    const values =
      name === "github-extra-server"
        ? []
        : [
            `${name}: keeps the earlier values`,
            ...(name.startsWith("github") ? [`${name}: the values are back`] : []),
          ];
    expect(lines, said).toEqual([
      `${name}: changed 0, without the message 0, left behind 0`,
      `${name}: failed often enough`,
      `${name}: fits in the end`,
      `${name}: the same env files`,
      ...values,
    ]);
  });
});
