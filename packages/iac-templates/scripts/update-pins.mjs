#!/usr/bin/env node
// Usage: pnpm --filter @opscrew/iac-templates exec tsx scripts/update-pins.mjs [--keep-packages] [--offers]
//        node packages/iac-templates/scripts/update-pins.mjs --from-workflow [--workflow <path>] [--pins <path>]
//
// With --from-workflow it copies the GitHub Actions pins from
// .github/workflows/opscrew-template-pins.yml into the ACTIONS table of src/pins.ts (commit SHA
// and tag comment), leaving everything else untouched and making no network requests.
//
// Without flags it refreshes src/pins.ts: image digests from the registries (the multi-arch
// index), tool checksums from the GitHub releases (each asset's SHA-256 digest; for a release whose
// notes give only a SHA-1, or that has a `.sha256sum` file beside each asset (tini), the asset is
// downloaded, checked against it and hashed), action commits from the GitHub tags, sops's
// checksums from its GitHub release (each one checked against the release's checksums file),
// Hugo's the same way, the GitHub Actions runner's from its release body (the
// `BEGIN SHA <platform>` markers; a release without one is refused), Lynis's from CISOfy's
// downloads page (checked against the downloaded tarball; a newer release there is only
// reported) and the PECL extensions' tarball checksums from pecl.php.net (PECL publishes none, so
// each tarball is hashed: it fills a `sha256: ""`, which you write when you change a version, and
// refuses a tarball that no longer matches its pinned checksum; it also refuses a PHP minor
// PECL_EXTENSIONS lists that the release's package.xml or the pinned extension installer's
// data/supported-extensions leaves out, and a PHP minor the installer lacks for any of
// PHP_SOURCE_EXTENSIONS). Tags and versions stay as written in pins.ts: change one there first,
// then run this. The Python packages (PYPI_PACKAGES), package
// managers (PACKAGE_MANAGERS: pnpm, Yarn and Bun, npm's `bun` package) and Wrangler
// (TOOLS.wrangler) move to their newest releases on PyPI and npm, majors included; check the
// Dockerfiles' Docker pass after a major moves. With --keep-packages they stay as written too, for a
// refresh that takes patch releases only (scripts/outdated-pins.mjs lists what is newer).
//
// When the image of one of the catalog's services (a database, a cache, a queue) moves, the one it
// replaces goes on EARLIER_PINS of src/catalog/earlier-pins.ts with the version inside it, which the
// script reads from the image, and LINE_PINS gets the new one. So run it after changing a tag by
// hand: a digest you write yourself isn't noticed.
//
// With --offers it refreshes only BUILDPACKS_OFFERS: it reads the pinned Paketo builder's metadata
// label from the registry, then each dependency buildpack's buildpack.toml at the version the
// builder lists, and writes the versions available on the builder's stack.
//
// Every request is anonymous, except GitHub's API with GITHUB_TOKEN when it is set. Tests never run this script; its helpers are in update-pins-lib.ts,
// and its registry requests in src/registry.ts (shared with `opscrew adapt`).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { applyWorkflowActionPins } from "./workflow-pins.ts";

const defaultPinsFile = fileURLToPath(new URL("../src/pins.ts", import.meta.url));
const earlierPinsFile = fileURLToPath(new URL("../src/catalog/earlier-pins.ts", import.meta.url));
const defaultWorkflowFile = fileURLToPath(
  new URL("../../../.github/workflows/opscrew-template-pins.yml", import.meta.url),
);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function flagValue(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a file path.`);
  }
  return value;
}

function formatWithBiome(filePath) {
  const rel = relative(repoRoot, filePath);
  const inRepo = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  if (!inRepo) return;
  const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
  const result = spawnSync(process.execPath, [biome, "format", "--write", filePath], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error("Biome could not format pins.ts; run `pnpm format`.");
    process.exitCode = 1;
  }
}

const args = process.argv.slice(2);
const keepPackages = args.includes("--keep-packages");
const pinsFile = flagValue(args, "--pins") ?? defaultPinsFile;

if (args.includes("--from-workflow")) {
  const workflowFile = flagValue(args, "--workflow") ?? defaultWorkflowFile;
  const before = readFileSync(pinsFile, "utf8");
  const workflowYaml = readFileSync(workflowFile, "utf8");
  const { source, changes } = applyWorkflowActionPins(before, workflowYaml);
  if (source === before) {
    console.log("Every pin in pins.ts is current.");
  } else {
    writeFileSync(pinsFile, source, "utf8");
    formatWithBiome(pinsFile);
    console.log(`Updated pins.ts:\n${changes.join("\n")}`);
  }
  process.exit(process.exitCode ?? 0);
}

const {
  ACTIONS,
  GITHUB_RUNNER_RELEASE,
  HUGO_RELEASE,
  IMAGES,
  LOCAL_TOOLS,
  LYNIS_DOWNLOADS_PAGE,
  PACKAGE_MANAGERS,
  PECL_EXTENSIONS,
  PHP_RUNTIME_IMAGES,
  PHP_SOURCE_EXTENSIONS,
  PYPI_PACKAGES,
  peclTarballUrl,
  SOPS_RELEASE,
  TOOL_RELEASES,
  TOOLS,
  toolDownloadUrl,
} = await import("../src/pins.ts");
const { LINE_PINS } = await import("../src/catalog/earlier-pins.ts");
const { imageConfig, imageDigest, registryRequest } = await import("../src/registry.ts");
const { addEarlierPins, pinnedAs, SERVICE_PINS, setLinePin, versionInside } = await import(
  "./service-pins-lib.ts"
);
const {
  assetSha256,
  buildpackTomlUrl,
  buildpackVersion,
  checkedAssetSha256,
  checksumsFileSha256,
  dependencyVersions,
  formatActionPin,
  installerPhpMinors,
  latestReleaseUrl,
  latestReleaseVersion,
  lynisPublished,
  nextPeclChecksum,
  OFFER_SOURCES,
  parseActionPin,
  parseImageRef,
  peclPhpMinors,
  platformManifest,
  readBuilderConfig,
  releaseBodySha256,
  releaseNotesSha1,
  replaceOffers,
  replacePin,
  setAssetChecksum,
  setPackageVersion,
  setPeclChecksum,
  setToolChecksum,
  setToolVersion,
  verifiedSha256,
} = await import("./update-pins-lib.ts");

/** Each package table of pins.ts, its values and where they are published. */
const PACKAGE_TABLES = [
  { table: "PYPI_PACKAGES", packages: PYPI_PACKAGES, registry: "pypi" },
  { table: "PACKAGE_MANAGERS", packages: PACKAGE_MANAGERS, registry: "npm" },
];

/** `GET` of `/v2/<name>/<path>` on the image's registry, with the global fetch. */
const registry = (repo, path) => registryRequest(fetch, repo, path);

async function github(path) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}.`);
  return response.json();
}

/** The commit a tag points to, following annotated tags. */
async function tagCommit(repo, tag) {
  let { object } = await github(`/repos/${repo}/git/ref/tags/${tag}`);
  while (object.type === "tag")
    ({ object } = await github(`/repos/${repo}/git/tags/${object.sha}`));
  if (object.type !== "commit") throw new Error(`${repo}@${tag} does not point to a commit.`);
  return object.sha;
}

/** The body of `url` as text; throws unless it answers 200. */
async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response.text();
}

/** Downloads an asset and returns its SHA-256 once it matches the published SHA-1 or SHA-256. */
async function downloadedSha256(url, published) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return verifiedSha256(new Uint8Array(await response.arrayBuffer()), published, url);
}

/** Digests, commits, checksums and package versions; returns the new source and what changed. */
async function updatePins(source) {
  const changes = [];
  const notes = [];
  for (const [key, { ref }] of Object.entries(IMAGES)) {
    const { repo, tag } = parseImageRef(ref);
    const next = `${repo}:${tag}@${await imageDigest(fetch, repo, tag)}`;
    if (next === ref) continue;
    source = replacePin(source, ref, next);
    changes.push(`IMAGES.${key}: ${next}`);
  }
  for (const [key, value] of Object.entries(ACTIONS)) {
    const action = parseActionPin(value);
    const next = formatActionPin({ ...action, sha: await tagCommit(action.repo, action.tag) });
    if (next === value) continue;
    source = replacePin(source, value, next);
    changes.push(`ACTIONS.${key}: ${next}`);
  }
  for (const [key, where] of Object.entries(TOOL_RELEASES)) {
    const tool = TOOLS[key];
    const release = await github(`/repos/${where.repo}/releases/tags/${where.tag(tool.version)}`);
    for (const arch of ["amd64", "arm64"]) {
      const asset = where.asset[arch](tool.version);
      const url = toolDownloadUrl(key, arch);
      const sha256 = where.sha1InReleaseNotes
        ? await downloadedSha256(url, releaseNotesSha1(release.body, asset))
        : where.sha256SumFile
          ? await downloadedSha256(
              url,
              checksumsFileSha256(await fetchText(`${url}.sha256sum`), asset),
            )
          : assetSha256(release, asset);
      if (sha256 === tool.sha256[arch]) continue;
      source = setToolChecksum(source, key, arch, sha256);
      changes.push(`TOOLS.${key}.sha256.${arch}: ${sha256}`);
    }
  }
  const sops = LOCAL_TOOLS.sops;
  const sopsTag = SOPS_RELEASE.tag(sops.version);
  const sopsRelease = await github(`/repos/${SOPS_RELEASE.repo}/releases/tags/${sopsTag}`);
  const checksums = await fetchText(
    `https://github.com/${SOPS_RELEASE.repo}/releases/download/${sopsTag}/${SOPS_RELEASE.checksums(sops.version)}`,
  );
  for (const [platform, asset] of Object.entries(SOPS_RELEASE.asset)) {
    const sha256 = checkedAssetSha256(sopsRelease, checksums, asset(sops.version));
    if (sha256 === sops.assets[platform].sha256) continue;
    source = setAssetChecksum(source, "sopsAsset", platform, sha256);
    changes.push(`LOCAL_TOOLS.sops.${platform}: ${sha256}`);
  }
  const hugo = TOOLS.hugo;
  const hugoTag = HUGO_RELEASE.tag(hugo.version);
  const hugoRelease = await github(`/repos/${HUGO_RELEASE.repo}/releases/tags/${hugoTag}`);
  const hugoChecksums = await fetchText(
    `https://github.com/${HUGO_RELEASE.repo}/releases/download/${hugoTag}/${HUGO_RELEASE.checksums(hugo.version)}`,
  );
  const hugoSha256 = checkedAssetSha256(
    hugoRelease,
    hugoChecksums,
    HUGO_RELEASE.asset(hugo.version),
  );
  if (hugoSha256 !== hugo.sha256) {
    source = setToolChecksum(source, "hugo", "sha256", hugoSha256);
    changes.push(`TOOLS.hugo.sha256: ${hugoSha256}`);
  }
  if (!keepPackages) {
    const wranglerUrl = latestReleaseUrl("npm", "wrangler");
    const wranglerAnswer = await fetch(wranglerUrl);
    if (!wranglerAnswer.ok) throw new Error(`${wranglerUrl} answered ${wranglerAnswer.status}.`);
    const wrangler = latestReleaseVersion("npm", await wranglerAnswer.json());
    if (wrangler !== TOOLS.wrangler.version) {
      source = setToolVersion(source, "wrangler", wrangler);
      changes.push(`TOOLS.wrangler: ${TOOLS.wrangler.version} → ${wrangler}`);
    }
  }
  const runner = TOOLS.githubRunner;
  const runnerRelease = await github(
    `/repos/${GITHUB_RUNNER_RELEASE.repo}/releases/tags/${GITHUB_RUNNER_RELEASE.tag(runner.version)}`,
  );
  for (const [platform, { sha256: pinned }] of Object.entries(runner.assets)) {
    const sha256 = releaseBodySha256(runnerRelease.body, platform);
    if (sha256 === pinned) continue;
    source = setAssetChecksum(source, "runnerAsset", platform, sha256);
    changes.push(`TOOLS.githubRunner.${platform}: ${sha256}`);
  }
  const lynis = TOOLS.lynis;
  const published = lynisPublished(await fetchText(LYNIS_DOWNLOADS_PAGE));
  if (published.version !== lynis.version) {
    notes.push(
      `Lynis ${published.version} is out; TOOLS.lynis stays at ${lynis.version} until you change its version and url.`,
    );
  } else {
    const sha256 = await downloadedSha256(lynis.url, published.sha256);
    if (sha256 !== lynis.sha256) {
      source = setToolChecksum(source, "lynis", "sha256", sha256);
      changes.push(`TOOLS.lynis.sha256: ${sha256}`);
    }
  }
  const minors = Object.keys(PHP_RUNTIME_IMAGES);
  const installer = parseImageRef(IMAGES.phpExtensionInstaller.ref).tag;
  const supported = await fetchText(
    `https://raw.githubusercontent.com/mlocati/docker-php-extension-installer/${installer}/data/supported-extensions`,
  );
  for (const name of PHP_SOURCE_EXTENSIONS) {
    const missing = minors.filter((m) => !installerPhpMinors(supported, name).includes(m));
    if (missing.length > 0) {
      throw new Error(`The extension installer ${installer} lacks ${name} for PHP ${missing}.`);
    }
  }
  for (const [name, pin] of Object.entries(PECL_EXTENSIONS)) {
    const packageXml = await fetchText(
      `https://pecl.php.net/rest/r/${name}/package.${pin.version}.xml`,
    );
    const declared = peclPhpMinors(packageXml, minors);
    const installable = installerPhpMinors(supported, name);
    const refused = pin.php.filter((m) => !declared.includes(m) || !installable.includes(m));
    if (refused.length > 0) {
      throw new Error(
        `PECL_EXTENSIONS.${name} lists PHP ${refused}, which ${name} ${pin.version}'s package.xml or the extension installer ${installer} leaves out.`,
      );
    }
    const response = await fetch(peclTarballUrl(name, pin.version));
    if (!response.ok) throw new Error(`${response.url} answered ${response.status}.`);
    const sha256 = createHash("sha256")
      .update(new Uint8Array(await response.arrayBuffer()))
      .digest("hex");
    if (nextPeclChecksum(name, pin.version, pin.sha256, sha256) === pin.sha256) continue;
    source = setPeclChecksum(source, name, sha256);
    changes.push(`PECL_EXTENSIONS.${name}.sha256: ${sha256}`);
  }
  for (const { table, packages, registry } of keepPackages ? [] : PACKAGE_TABLES) {
    for (const [name, version] of Object.entries(packages)) {
      const url = latestReleaseUrl(registry, name);
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
      const next = latestReleaseVersion(registry, await response.json());
      if (next === version) continue;
      source = setPackageVersion(source, table, name, next);
      changes.push(`${table}.${name}: ${version} → ${next}`);
    }
  }
  return { source, changes, notes };
}

/** BUILDPACKS_OFFERS from the pinned builder (its amd64 image; both arches list the same). */
async function updateOffers(source) {
  const { repo, digest } = parseImageRef(IMAGES.paketoBuilder.ref);
  if (digest === undefined) throw new Error("Pin IMAGES.paketoBuilder by digest first.");
  const index = await (await registry(repo, `manifests/sha256:${digest}`)).json();
  const manifest = await (
    await registry(repo, `manifests/${platformManifest(index, "amd64")}`)
  ).json();
  const config = await (await registry(repo, `blobs/${manifest.config.digest}`)).json();
  const builder = readBuilderConfig(config);
  const offers = {};
  for (const [language, { buildpack, dependency }] of Object.entries(OFFER_SOURCES)) {
    const url = buildpackTomlUrl(buildpack, buildpackVersion(builder, buildpack));
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
    offers[language] = dependencyVersions(await response.text(), dependency, builder.stack);
  }
  const changes = Object.entries(offers).map(([language, v]) => `${language}: ${v.join(", ")}`);
  return { source: replaceOffers(source, offers), changes };
}

/** pins.ts as last committed, which has the tag a changed image was pinned under; "" without Git. */
function committedPins() {
  const path = relative(repoRoot, pinsFile).replaceAll("\\", "/");
  const shown = spawnSync("git", ["show", `HEAD:${path}`], { cwd: repoRoot, encoding: "utf8" });
  return shown.status === 0 ? shown.stdout : "";
}

/** earlier-pins.ts (`list`) after the services' images moved from IMAGES to those in `source`. */
async function updateEarlierPins(list, source) {
  const committed = committedPins();
  const replaced = [];
  for (const key of Object.keys(SERVICE_PINS)) {
    const was = parseImageRef(IMAGES[key].ref);
    const inside = async ({ repo, tag, digest }) =>
      versionInside(key, tag, await imageConfig(fetch, repo, `sha256:${digest}`));
    const ref = pinnedAs(source.slice(source.indexOf(`\n  ${key}: {`)), was.repo);
    if (ref === undefined) throw new Error(`pins.ts has no image for ${key} any more.`);
    const now = parseImageRef(ref);
    if (now.digest !== was.digest) {
      const old = pinnedAs(committed, was.repo, was.digest) ?? IMAGES[key].ref;
      replaced.push({ ref: old, version: await inside(parseImageRef(old)) });
    }
    const line = LINE_PINS.find((pin) => parseImageRef(pin.ref).repo === now.repo);
    if (line !== undefined && line.ref !== ref) {
      list = setLinePin(list, { ref, version: await inside(now) });
    }
  }
  return addEarlierPins(list, replaced, new Date().toISOString().slice(0, 10));
}

const before = readFileSync(pinsFile, "utf8");
const offersOnly = args.includes("--offers");
const {
  source,
  changes,
  notes = [],
} = offersOnly ? await updateOffers(before) : await updatePins(before);
for (const note of notes) console.log(note);
if (!offersOnly && pinsFile === defaultPinsFile) {
  const list = readFileSync(earlierPinsFile, "utf8");
  const next = await updateEarlierPins(list, source);
  if (next !== list) {
    writeFileSync(earlierPinsFile, next, "utf8");
    formatWithBiome(earlierPinsFile);
    console.log("Updated catalog/earlier-pins.ts with the services' images that moved.");
  }
}

if (source === before) {
  console.log("Every pin in pins.ts is current.");
} else {
  writeFileSync(pinsFile, source, "utf8");
  formatWithBiome(pinsFile);
  console.log(`Updated pins.ts:\n${changes.join("\n")}`);
}
