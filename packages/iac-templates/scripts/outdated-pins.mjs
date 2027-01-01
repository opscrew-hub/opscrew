#!/usr/bin/env node
// Usage: node packages/iac-templates/scripts/outdated-pins.mjs [--all] [--databases]
//
// Lists every pinned image, tool, GitHub Action and package that has something newer, for the
// refresh before each release (docs/releasing.md). It changes nothing. It reads the pins of
// src/pins.ts and every other image digest and action commit in packages/*/src, and asks their
// registries and release pages:
//   refresh  the pinned tag has a new digest (a rebuild, or a patch of a tag such as `mysql:8.4`)
//   patch    a newer patch release of the pinned line
//   newer    a newer minor or major release: someone decides, nothing takes it by itself
//   failed   the check got no answer; look by hand
// --all also lists the pins that are current. --databases checks only the images of the catalog's
// services (databases, caches, queues and search), and exits with 1 when a patch of one is out: the
// weekly run of .github/workflows/database-pins.yml. For those whose tag names a line only
// (`rabbitmq:4.3`), a new digest with a newer version inside is a `patch` too. Every request is anonymous, except GitHub's API with
// GITHUB_TOKEN when it is set (GitHub allows 60 anonymous requests an hour, fewer than this makes).
// It says on stderr how far it is, gives up on a request after 30 seconds, and exits with 1 when a
// check failed. src/addons/earlier-pins.ts is left out: those stay as they were installed.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LINE_PINS } from "../src/catalog/earlier-pins.ts";
import {
  ACTIONS,
  GITHUB_RUNNER_RELEASE,
  HUGO_RELEASE,
  IMAGES,
  LINUXGSM_RELEASE,
  LOCAL_TOOLS,
  LYNIS_DOWNLOADS_PAGE,
  MAILCOW,
  PACKAGE_MANAGERS,
  PECL_EXTENSIONS,
  PLATFORM_RUNNERS,
  PYPI_PACKAGES,
  SOPS_RELEASE,
  TOOL_RELEASES,
  TOOLS,
} from "../src/pins.ts";
import { imageConfig, imageDigest, registryRequest } from "../src/registry.ts";
import { newerVersions, pinsInSource, withTimeout } from "./outdated-pins-lib.ts";
import { SERVICE_PINS, versionInside } from "./service-pins-lib.ts";

const packages = fileURLToPath(new URL("../../", import.meta.url));
const ask = withTimeout(fetch, 30_000);

async function answer(url, headers = {}) {
  const response = await ask(url, { headers });
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response;
}
const json = async (url, headers) => (await answer(url, headers)).json();

const token = process.env.GITHUB_TOKEN;
const github = (path) =>
  json(`https://api.github.com/repos/${path}`, {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });

/** The tags of a GitHub repository's releases, without drafts and prereleases. */
const githubReleases = async (repo) =>
  (await github(`${repo}/releases?per_page=100`))
    .filter((release) => !release.draft && !release.prerelease)
    .map((release) => release.tag_name);

async function tagCommit(repo, tag) {
  let { object } = await github(`${repo}/git/ref/tags/${tag}`);
  while (object.type === "tag") ({ object } = await github(`${repo}/git/tags/${object.sha}`));
  return object.sha;
}

/** Every tag of an image, following the registry's pages. */
async function registryTags(repo) {
  const tags = [];
  let path = "tags/list?n=1000";
  while (path) {
    const response = await registryRequest(ask, repo, path);
    tags.push(...((await response.json()).tags ?? []));
    const next = /<[^>]*\/(tags\/list\?[^>]*)>;\s*rel="?next/.exec(response.headers.get("link"));
    path = next?.[1];
  }
  return tags;
}

/**
 * The newest tags of hexpm/elixir on an Erlang/OTP line, for this Elixir patch and the next three:
 * the repository has far too many tags to list, so Docker Hub searches it by name.
 */
async function elixirTags(tag) {
  const [, minor, patch, otp] = /^(\d+\.\d+\.)(\d+)-erlang-((?:\d+\.)+)\d+-/.exec(tag);
  const tags = [];
  for (let next = Number(patch); next <= Number(patch) + 3; next++) {
    for (let page = 1; page <= 3; page++) {
      const found = await json(
        `https://hub.docker.com/v2/repositories/hexpm/elixir/tags?name=${minor}${next}-erlang-${otp}&ordering=last_updated&page_size=100&page=${page}`,
      );
      tags.push(...found.results.map(({ name }) => name));
      if (!found.next) break;
    }
  }
  return tags;
}

const imageTags = (repo, tag) =>
  repo === "hexpm/elixir" ? elixirTags(tag) : shared(`tags ${repo}`, () => registryTags(repo));

const once = new Map();
/** `read()` once per `key`, for pins that share a repository. */
function shared(key, read) {
  if (!once.has(key)) once.set(key, read());
  return once.get(key);
}

const checks = [];
const check = (name, current, read, service = false) =>
  checks.push({ name, current, read, service });
/** A pin that is a version only: `versions()` answers with the published ones. */
const version = (name, current, versions) =>
  check(name, current, async () => newerVersions(current, await versions()));

// Git's list: walking the folder would follow every package's node_modules, for minutes on Windows.
const listed = ["ls-files", "--cached", "--others", "--exclude-standard", "*.ts"];
const files = execFileSync("git", listed, { cwd: packages, encoding: "utf8", maxBuffer: 2 ** 26 })
  .split("\n")
  .filter(
    (path) =>
      /\/src\/.*\.ts$/.test(path) &&
      !/\.test\.ts$|__fixtures__|\/testing\/|\/generated\/|\/earlier-pins\.ts$/.test(path),
  )
  .map((path) => ({ path, text: readFileSync(`${packages}${path}`, "utf8") }));

const names = new Map([
  ...Object.entries(IMAGES).map(([key, { ref }]) => [ref, `IMAGES.${key}`]),
  ...Object.entries(ACTIONS).map(([key, pin]) => [pin, `ACTIONS.${key}`]),
]);
/** The service images, by reference: their key in `IMAGES`. */
const services = new Map(Object.keys(SERVICE_PINS).map((key) => [IMAGES[key].ref, key]));

/** The version inside the new image `digest` of a tag that names a line only, when it is newer. */
async function patchInside(key, ref, repo, tag, digest) {
  const now = LINE_PINS.find((pin) => pin.ref === ref)?.version;
  if (now === undefined) return undefined;
  const next = versionInside(key, tag, await imageConfig(ask, repo, digest));
  return newerVersions(now, [next], 0).patch && `${tag} with ${next} inside (now ${now})`;
}

for (const pin of pinsInSource(files)) {
  const { kind, repo, tag, pinned } = pin;
  const elsewhere = pin.files.filter((path) => path !== "iac-templates/src/pins.ts");
  const ref = kind === "image" ? `${repo}:${tag}@sha256:${pinned}` : `${repo}@${pinned} # ${tag}`;
  const name = [names.get(ref), ...elsewhere].filter(Boolean).join(", ");
  const service = services.get(ref);
  const read = async () => {
    const [now, versions] =
      kind === "image"
        ? await Promise.all([
            shared(`digest ${repo}:${tag}`, () => imageDigest(ask, repo, tag)),
            imageTags(repo, tag),
          ])
        : await Promise.all([
            shared(`commit ${repo} ${tag}`, () => tagCommit(repo, tag)),
            shared(`releases ${repo}`, () => githubReleases(repo)),
          ]);
    const refresh = now.replace("sha256:", "") === pinned ? undefined : now;
    const found = newerVersions(tag, versions, SERVICE_PINS[service]?.line);
    if (service && refresh) found.patch ??= await patchInside(service, ref, repo, tag, refresh);
    return { ...found, refresh };
  };
  check(name, `${repo}:${tag}`, read, service !== undefined);
}

/** A tool pinned by version whose GitHub tag is `tag(version)`. */
const githubTool = (name, current, repo, tag = (v) => v) =>
  version(name, tag(current), () => shared(`releases ${repo}`, () => githubReleases(repo)));
for (const [key, { repo, tag }] of Object.entries(TOOL_RELEASES)) {
  githubTool(`TOOLS.${key}`, TOOLS[key].version, repo, tag);
}
githubTool("TOOLS.cosign", TOOLS.cosign.version, "sigstore/cosign");
githubTool("TOOLS.linuxgsm", TOOLS.linuxgsm.version, LINUXGSM_RELEASE.repo);
githubTool("TOOLS.hugo", TOOLS.hugo.version, HUGO_RELEASE.repo, HUGO_RELEASE.tag);
const runner = GITHUB_RUNNER_RELEASE;
githubTool("TOOLS.githubRunner", TOOLS.githubRunner.version, runner.repo, runner.tag);
githubTool("LOCAL_TOOLS.sops", LOCAL_TOOLS.sops.version, SOPS_RELEASE.repo, SOPS_RELEASE.tag);
// mailcow's tags are months with a letter (2026-12a), so its latest release is only compared.
check("MAILCOW", MAILCOW.tag, async () => {
  const { tag_name: latest } = await github("mailcow/mailcow-dockerized/releases/latest");
  return latest === MAILCOW.tag ? {} : { newest: latest };
});
version("TOOLS.lynis", TOOLS.lynis.version, async () => [
  .../lynis-(\d+\.\d+\.\d+)\.tar\.gz/g.exec(await (await answer(LYNIS_DOWNLOADS_PAGE)).text()),
]);

const platformReleases = {
  gitlab: "https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-runner/releases?per_page=100",
  forgejo: "https://code.forgejo.org/api/v1/repos/forgejo/runner/releases?limit=50",
  gitea: "https://gitea.com/api/v1/repos/gitea/runner/releases?limit=50",
};
for (const [id, pin] of Object.entries(PLATFORM_RUNNERS)) {
  version(`PLATFORM_RUNNERS.${id}`, `v${pin.version}`, async () => {
    if (!platformReleases[id]) throw new Error(`No release page is known for ${id}'s runner.`);
    return (await json(platformReleases[id])).map((release) => release.tag_name);
  });
  if (!pin.node) continue;
  version(`PLATFORM_RUNNERS.${id}.node`, `v${pin.node.version}`, async () =>
    (await json("https://nodejs.org/dist/index.json")).map((release) => release.version),
  );
}

for (const [name, pin] of Object.entries(PECL_EXTENSIONS)) {
  version(`PECL_EXTENSIONS.${name}`, pin.version, async () => {
    const xml = await (await answer(`https://pecl.php.net/rest/r/${name}/allreleases.xml`)).text();
    return [...xml.matchAll(/<v>([^<]+)<\/v>\s*<s>stable<\/s>/g)].map(([, v]) => v);
  });
}
for (const [name, current] of Object.entries(PYPI_PACKAGES)) {
  version(`PYPI_PACKAGES.${name}`, current, async () => {
    const { releases } = await json(`https://pypi.org/pypi/${name}/json`);
    return Object.keys(releases).filter((v) => releases[v].some((file) => !file.yanked));
  });
}
const npm = { ...PACKAGE_MANAGERS, wrangler: TOOLS.wrangler.version };
for (const [name, current] of Object.entries({ ...npm, "@m-lab/ndt7": TOOLS.mlabNdt7.version })) {
  version(`npm ${name}`, current, async () =>
    Object.entries((await json(`https://registry.npmjs.org/${name}`)).versions)
      .filter(([, manifest]) => !manifest.deprecated)
      .map(([v]) => v),
  );
}

const showAll = process.argv.includes("--all");
const databases = process.argv.includes("--databases");
const chosen = databases ? checks.filter((each) => each.service) : checks;
const lines = [];
let failed = 0;
let outdated = 0;
let patches = 0;
let done = 0;
const queue = chosen.map((entry, index) => ({ ...entry, index }));
async function work() {
  for (let entry = queue.shift(); entry; entry = queue.shift()) {
    const { name, current, index, read } = entry;
    let found;
    try {
      const { refresh, patch, newest } = await read();
      found = [
        refresh && `  refresh  ${refresh}`,
        patch && `  patch    ${patch}`,
        newest && `  newer    ${newest}`,
      ].filter(Boolean);
      if (found.length > 0) outdated++;
      if (patch) patches++;
    } catch (error) {
      failed++;
      found = [`  failed   ${error instanceof Error ? error.message : error}`];
    }
    done++;
    if (done % 20 === 0 || done === chosen.length) {
      console.error(`${done} of ${chosen.length} pins checked`);
    }
    if (found.length > 0 || showAll) lines[index] = [`${name}: ${current}`, ...found].join("\n");
  }
}
await Promise.all(Array.from({ length: 8 }, work));
for (const line of lines) if (line) console.log(line);
console.log(`\n${chosen.length} pins checked: ${outdated} have something newer, ${failed} failed.`);
if (databases && patches > 0) {
  console.error('Take each patch above: docs/releasing.md, "Refresh the pins".');
}
if (failed > 0 || (databases && patches > 0)) process.exitCode = 1;
