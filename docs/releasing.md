# Releasing OpsCrew

A release is the `opscrew` CLI on npm (`packages/cli`) and the plugins for Claude Code and Codex,
which pin the same version. Follow these steps in order for every release.

## Before you start

- `main` is green: `pnpm check` and `node plugin/validate.mjs` pass, and the last CI runs on `main`
  succeeded.
- Two workflows are green on the candidate, the commit you are about to release. Start each by
  hand, check that the run's commit is the candidate, and watch it to its end:
  - `gh workflow run localhost.yml --ref main`. Its Intel macOS pass otherwise runs only
    weekly or by hand, and a push to `main` skips the Windows and Apple silicon tests.
  - `gh workflow run php-runtimes.yml --ref main`. Both legs (amd64 and arm64) must pass, above all
    when the release enables `swoole` or `roadrunner` in `ENABLED_PHP_RUNTIMES`.
- The Claude Desktop extension packs and starts on its own. The Release run does the same before it
  stages anything, so a failure found only there means tagging again:

  ```bash
  pnpm --filter opscrew run build
  node scripts/pack-mcpb.mjs --release-version "$(node packages/cli/dist/opscrew.js --version | cut -d- -f1)" --out dist/rehearsal.mcpb
  node scripts/pack-mcpb.mjs --check dist/rehearsal.mcpb
  ```

- `node scripts/provider-fixture-smoke.mjs` passes: a provider package alone still adds a provider.
- Every `docs/guide/*.md` page syncs cleanly into `opscrew-hub/opscrew-website`: run
  `OPSCREW_GUIDE_DIR=<opscrew>/docs/guide node scripts/sync-docs.mjs` from the root of a clean
  checkout of `opscrew-website`, with no local edits of your own (then discard the synced pages
  with `git checkout -- . && git clean -fd sites/docs/src/content/docs`, which also drops any
  other uncommitted edit there), so missing `# heading` or link issues are caught before tagging.
- Core's template action pins match any merged Dependabot updates to
  `.github/workflows/opscrew-template-pins.yml`: run
  `node packages/iac-templates/scripts/update-pins.mjs --from-workflow` to copy newer pins (with
  their version comments) into `packages/iac-templates/src/pins.ts`, keep any matching pins in
  `packages/providers/{aws,azure,gcp}` in sync, and verify `pnpm turbo run test --filter=@opscrew/iac-templates --filter=@opscrew/agents`
  passes (`pins-workflow.test.ts` and `providers/pins.test.ts`).
- If any workflow, deploy-step, or check template changed since the last release (other than a pin
  refresh), bump its integer revision in `TEMPLATE_REVISIONS`
  (`packages/iac-templates/src/markers/index.ts`, or `workflowTemplate.revision` in a managed-cloud
  provider package) and record the updated digest table with:

  ```bash
  pnpm --filter @opscrew/iac-templates exec vitest run src/markers/revisions.test.ts -u
  ```

  (or the provider package's `workflow-revision.test.ts -u` for AWS, Azure, or GCP). The guard test
  fails whenever a template's pin-normalized `contentDigest` changes without a revision bump.
- If the release fixes a security issue in a generated workflow template, add an entry to
  `AFFECTED_REVISIONS` (`packages/iac-templates/src/markers/affected.ts`) with `{ id, template,
  revisions, fixedIn, summary }` so `npx opscrew workflows check` flags affected copies offline, and
  name the affected `template@revisions` range and fixed OpsCrew release in the GitHub repository
  security advisory.
- The provider catalogue matches the hosted dashboard. Compare `opscrew providers --json` from
  this build with the last release's (`npx -y opscrew@<last version> providers --json`). A new or
  removed `cloud-server` id, or a change in any provider's `capabilities`, ships only together
  with the hosted dashboard's matching change in the same release (ADR 0041 D11).
- The dated price tables (`packages/providers/*/src/static-prices.ts`) match the providers' own
  pages: read every table again, first those of providers without a price API (Contabo, netcup,
  OVHcloud VPS, IONOS, UpCloud). Compare the same term and tax basis with the total the order page
  shows, choose each region OpsCrew offers there (a location fee can be missing from the overview
  page), and check the setup fee and what the IPv4 address costs. Then set the date read.
- [e2e-coverage.md](e2e-coverage.md) lists every live test that covers what changed since the last
  release: the runs done, and those still open. A live test may follow the release (the founder's
  rule); an open one is listed there as not tested live. A test that ran and failed is fixed first.
- You have npm 11.15 or later (`npx -y npm@11.21.1` works too) and are logged in to npm with 2FA:
  `npm whoami` prints your user. Approving and unpublishing ask for a 2FA code; a token that
  bypasses 2FA cannot do either.

## Refresh the pins

Do this before every release, early enough to run the container tests. Everything OpsCrew puts on
users' servers and in their pipelines is pinned in `packages/iac-templates/src/pins.ts`, so an app
gets a security fix in an image only after the pin moves.

1. **List what is outdated:**

   ```bash
   GITHUB_TOKEN="$(gh auth token)" node packages/iac-templates/scripts/outdated-pins.mjs
   ```

   It changes nothing. `refresh` is the same tag with a newer build, `patch` a newer patch of the
   same line, `newer` a newer minor or major. Add `--all` to list current pins too, or `--databases`
   for the images of the catalog's services alone: databases, caches, queues and search engines. The
   workflow "Database pins" runs that every Monday and is red when a patch of one is out.
2. **Take every `refresh` and `patch`.** Read the release notes between the two versions first, on the
   project's own pages, for security fixes and for changes to stored data. Leave each `newer` alone
   unless the pinned line no longer gets fixes, and say so in the pull request.
3. **Write them:** change the tags and versions in `pins.ts` by hand, then let the script read the
   digests, checksums and commits:

   ```bash
   pnpm --filter @opscrew/iac-templates exec tsx scripts/update-pins.mjs --keep-packages
   ```

   Without `--keep-packages` it also moves the PyPI and npm packages to their newest release, major
   versions included. After a new `paketoBuilder`, run it again with `--offers` and read which
   language versions the builder dropped: `provision` stops for an app on one of them, so name them in
   the changelog.
   When an add-on's image moves to another version (Portainer, Headscale, Beszel, Gitea, Prometheus,
   Loki, Grafana or Alloy), add the one before it to
   `packages/iac-templates/src/addons/earlier-pins.ts`: add-ons already installed stay on it.
   When the image of one of the catalog's services moves, the script adds the one it replaces to
   `packages/iac-templates/src/catalog/earlier-pins.ts`, with the version inside: `provision` moves the
   databases that still run an image on that list, and never one it doesn't know. So change only the
   tag by hand and leave the digest to the script, and commit both files together.
4. **Update the copies.** The first command names every file that repeats a pin: the packages under
   `packages/providers`, and tests that start an image themselves.
5. **Write the release notes by hand.** The script can't know what a patch asks of users. For each
   database that moved, read what its project says between the two versions: a `REINDEX`, an index or
   setting that changed, a collation refresh after a new ICU. Put it into the changelog and into
   `docs/guide/supply-chain.md`, "When an image changes".
6. **Bump a revision** only when the guard test reports one (see "Before you start"). A refresh of the
   pins alone needs none: the test compares the templates without them. Two tests keep a hash of whole
   files, pins included: refresh their snapshots with `vitest run -u src/python/regression.test.ts
   src/workflow/linuxgsm-servers.test.ts`, and check that nothing else in them changed.
7. **Run the container tests on GitHub** for every image that moved, above all the databases, the
   caches and the web servers, then the whole suite:

   ```bash
   gh workflow run docker-tests.yml --ref <branch> -f package=<package> -f files="<files>"
   gh workflow run full-check.yml --ref <branch>
   ```

8. **Tell users** in the changelog which databases and web servers moved: each restarts once when an
   app takes the new image (`docs/guide/supply-chain.md`, "When an image changes").

## 1. Choose the version

Until 1.0, raise the patch number (0.1.1 to 0.1.2). Raise the minor number (0.1.2 to 0.2.0) when
projects set up by the last release must be redone, for example when the files in `opscrew/`
change shape.

## 2. Write the changelog

List what changed since the last release:

```bash
git log --format='%h %s' v<last version>..HEAD
```

Add a section for the new version at the top of [CHANGELOG.md](../CHANGELOG.md), dated today
(UTC), and a link for it at the bottom. Write it for OpsCrew's users:
- sort the entries under Added, Changed, Fixed, Removed and Security (leave out empty headings);
- take them from the `feat`, `fix` and `perf` commits and from the guide pages that changed;
  leave out tests, refactors, specs and CI;
- say what a user notices, in plain words: name commands, flags and files, never task IDs or
  internal function names;
- link the guide page where a feature has one;
- include the Claude Code plugin's changes.

The GitHub release's notes (step 5) and the forum's announcement (step 7) are made from this
section.

## 3. Bump the version and tag it

1. Set `version` in `packages/cli/package.json`.
2. Commit the changelog and the version together as `chore(release): <version>`.
3. Tag that commit and push both:

   ```bash
   git tag -a v<version> -m "OpsCrew <version>"
   git push origin main v<version>
   ```

The tag starts the Release workflow (`.github/workflows/release.yml`). It checks that the tag
matches `packages/cli`'s version, builds the CLI, packs the Claude Desktop extension and checks that
it starts on its own, and stages the CLI on npm through trusted publishing, with no token. Watch it to the end with `gh run watch`.

## 4. Approve the staged version

The staged version is not public until a maintainer approves it:

```bash
npm stage list opscrew
npm stage approve <stage-id>
```

Or approve it on npmjs.com, under the package's Staged Packages. Then check that it is out:

```bash
npm view opscrew dist-tags.latest
npx -y opscrew@latest --version
```

To run the workflow again for the same version, first remove the staged one with
`npm stage reject <stage-id>`: npm refuses a version that is already staged.

## 5. Publish the GitHub release

Do this after step 4, when npm has the version. First check that this prints `<version>`:

```bash
npm view opscrew@<version> version
```

Then publish the release on GitHub from the existing tag, with the changelog's section as its
notes. **Every release has two files attached** (the founder, 2026-12-26): the Claude Desktop
extension and its SHA-256 checksum, both from the Release run:

```bash
gh run download <run id> -n opscrew-mcpb -D release-files
(cd release-files && sha256sum -c opscrew-<version>.mcpb.sha256)
node scripts/release-notes.mjs <version> > release-notes.md
gh release create v<version> --verify-tag --title "OpsCrew <version>" --notes-file release-notes.md \
  release-files/opscrew-<version>.mcpb release-files/opscrew-<version>.mcpb.sha256
rm release-notes.md release-files/opscrew-<version>.mcpb release-files/opscrew-<version>.mcpb.sha256
rmdir release-files
```

The script makes the section's links absolute, at the tag, and adds the compare link. Check that
both files are there: `gh release view v<version> --json assets -q '.assets[].name'`.

The extension isn't signed, because Claude Desktop can't recognize a signature yet
([feature 065's plan](../specs/065-desktop-clients/plan.md) has the details). Look at
[mcpb#277](https://github.com/modelcontextprotocol/mcpb/issues/277) before a release: once it is
fixed and shipped, ask the founder about signing.

### Publish the security advisories

Only once `npm view opscrew@<version> version` prints `<version>`, publish the draft advisories of
the security fixes in this release, in the repository's Security tab. Each one names `<version>` as
the fixed release, so publishing it earlier would tell people to update to a version they can't get.

## 6. Update the plugins for Claude Code, Codex and Google Antigravity

Do this after npm has the version: the Claude plugin's lockfile records its integrity from the
registry, and the Codex and Antigravity plugins download that version with npx.

1. Set the new version in each plugin:
   - **Claude Code:** `version` in `plugin/.claude-plugin/plugin.json` and
     `.claude-plugin/marketplace.json`, and the exact `opscrew` version in `plugin/package.json`.
   - **Codex:** `version` in `plugin/.codex-plugin/plugin.json` and
     `.agents/plugins/marketplace.json`.
   - **Google Antigravity:** `version` in `plugin/.antigravity-plugin/plugin.json`.
   - Run `pnpm gen:providers` (`gen:manifests`) to update the pinned `opscrew@<version>` server
     entries in `plugin/.codex-plugin/plugin.json` and `plugin/mcp_config.json` (and provider
     `keywords` across Claude Code and Antigravity).
2. Regenerate the lockfile: run `npm install --package-lock-only --ignore-scripts` in `plugin/`.
3. Check them: `node plugin/validate.mjs` (all three plugins), `claude plugin validate plugin`,
   `agy plugin validate plugin` (when `agy` is installed), and
   `npx vitest run --root packages/cli src/mcp-clients/codex-plugin.test.ts src/mcp-clients/antigravity-plugin.test.ts`,
   which fails when any plugin's server or versions differ from the Claude plugin's.
4. Install it as Claude Code does: copy `plugin/package.json` and `plugin/package-lock.json` into
   an empty folder outside the repository and run `npm ci --ignore-scripts` there. Check that
   `node node_modules/opscrew/dist/opscrew.js --version` prints the new version, and that the size
   the plugin's README and [the plugin's guide page](guide/claude-code-plugin.md) give still holds.
5. Commit as `chore(plugin): <version>` and push. Watch the CI runs the push starts.

## 7. Update the organisation's profile

The profile at github.com/opscrew-hub (`profile/README.md` in `opscrew-hub/.github`) lists only
what a released version has. Once npm has the version:

1. Bring its lists in line with this release: the cloud server providers (as `npx opscrew
providers --json` from the new version lists them), the managed clouds, the Git platforms and the AI
apps the plugins support. Link each to its guide page, as the existing entries do.
2. Check its other facts against the changelog, and drop or reword any the release changed.
3. Commit to `opscrew-hub/.github` and push, then open the profile to check it.

## 8. Announce it on the forum

Once npm has the version, post it in the Announcements category of
[OpsCrew's forum](https://discuss.opscrew.dev). The script makes the post from the changelog's
section: its opening paragraphs, the first sentence of each entry, and a link to the GitHub
release. Read it first, then post it:

```bash
node scripts/forum-announce.mjs <version>
node --env-file=.env.release scripts/forum-announce.mjs <version> --post
```

`--post` posts as the forum's `admin`, with the forum's API key from `OPSCREW_FORUM_API_KEY` in
the Git-ignored `.env.release`. It prints the post's address, or the existing post's when the
version was announced already. The key is a row in the forum database's `api_keys` table, which
Flarum has no screen for: to replace it, delete that row and add a new one with a 40-character
random key for user 1.

## 9. Sync and deploy the docs site (`docs.opscrew.dev`)

`docs.opscrew.dev` is built from `opscrew-hub/opscrew-website` (`sites/docs/src/content/docs/`),
which keeps a synced copy of `docs/guide/*.md` from the latest released tag. Once the tag is
pushed and the release is live:

**Publish the site only when everything the release needs is live:** the version on npm, the GitHub
release with its files, the plugins, and whatever else the guide's new pages depend on. A page must
not tell a reader to use something they can't yet.

1. In a clean checkout of `opscrew-hub/opscrew-website` (`main`):

   ```bash
   node scripts/sync-docs.mjs v<version>
   pnpm --filter docs build
   ```

   If `sync-docs.mjs` rejects any guide page (for example, a missing `# heading`), fix the page on
   `main` in `opscrew` (so the next tag includes it), extract the tagged `docs/guide` folder with
   the fixed page overlaid, and sync with `OPSCREW_GUIDE_DIR=<folder> node scripts/sync-docs.mjs`
   instead of re-tagging.
2. Check `sites/docs/src/site.mjs` if new top-level guide pages should be placed in a specific
   sidebar group (otherwise Astro Starlight places them under "More").
3. Do the other steps of that repository's README, "At each OpsCrew release": the integrations
   registry, and the provider pages' facts with `pnpm sync-providers <version>`. A provider the
   release adds needs its page there.
4. Commit as `chore(docs): sync v<version> guide` and push to `opscrew-hub/opscrew-website` `main`.
5. Watch the `OpsCrew deploy docs` workflow to green and verify any new guide URLs on
   `https://docs.opscrew.dev/<slug>/` return HTTP 200.

## Option: prepare steps 5 and 6 before the approval

This is not the default. Use it when the approval will come later, for example overnight, so
that little is left to do after approving.

1. **Step 5, as a draft.** Run step 5's commands but skip the `npm view` check, and add `--draft`
   to `gh release create`, with the two files attached as there.

   Only the repository's maintainers can see a draft, so nobody reads of a version npm doesn't
   have yet. Don't publish the draft yet.
2. **Step 6, with the staged tarball.** The Release run keeps the staged tarball as its
   `opscrew-tarball` artifact. Download it with
   `gh run download <run id> -n opscrew-tarball -D <folder>`. Then run
   `node scripts/plugin-lock.mjs <folder>/opscrew-<version>.tgz` in place of step 6's lockfile
   command: it pins the plugin to that version with the tarball's integrity. Skip step 6's
   install check (item 4), which needs the version on npm, and do it after the approval. Until
   the approval, installing the plugin fails, because npm doesn't have the version yet.
3. **Step 4.** Approve the staged version.
4. **After the approval, publish the draft.** Check that `npm view opscrew@<version> version`
   prints `<version>`, then publish the draft:

   ```bash
   gh release edit v<version> --draft=false
   ```

   Then do step 6's install check, then step 7. The announcement links to the GitHub release,
   so publish the release before you announce it.
