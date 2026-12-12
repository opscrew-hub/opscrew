# Tasks: 076 A storage server of its own for an app's private files

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N), [research.md](research.md). The plan's decisions are binding once the lead approves them, and
so are its corrections to the research (plan, "Smaller-solution choices").

**Numbering**: T7601-T7699. `[P]` marks a task that can run beside the others of its wave; `[USn]`
names the spec's user story it serves.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline:** no task reaches a cloud, a registry, a DNS provider, GitHub or a model. Host steps'
  shell is tested against fake tools on `PATH` (as `workflow/__fixtures__/sh.ts` and the ssh-host
  tests do). Docker tests run only with `OPSCREW_DOCKER_TESTS=1` and skip with a clear message
  otherwise; engine tests run only with `OPSCREW_IT=1` and the binaries in `.tools/bin`. T7631 and
  each provider task's "Live confirm" list are the only live steps, and they are the founder's.
- **No secret-shaped literal:** values come from `fakeSecret(kind)` or `{{FAKE:<kind>}}` fixtures;
  the guide's test vector uses the all-zero key.
- **Shared files:** only wave 1 (T7602, T7603) edits `packages/contracts`, `packages/plan-schema`,
  `packages/providers/registry` and the root `scripts/gen-provider*.ts`, after the lead's go-ahead on
  the `[076]` issue. A provider task's regenerated files (`generated/` folders, plan-schema's JSON
  schemas, manifests, generated Markdown blocks) are exempt (AGENTS.md).
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`, root
  configuration, a `package.json`'s dependencies or the lockfile. No new dependency or package is
  needed; if one seems to be, stop and report.
- **Template revisions:** a task that changes a rendered output bumps its template revision in
  `TEMPLATE_REVISIONS` and records `markers/__snapshots__/revisions.txt` again, and says so in its
  report.
- **Scope:** build only what Accept asks for. Report anything else as a finding.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once.
- **Worktrees:** each task gets its own worktree from its dependency's branch. Commit with the
  Co-Authored-By trailer.

**Parallel lanes:**
- Wave 1: T7601 (lead) beside T7602; then T7603.
- Wave 2: T7604, then T7605; T7606 beside them; T7607 after T7605 and T7606 (both host steps edit
  the same ssh-host files).
- Wave 3: T7608, T7609, T7610 and T7611 in parallel; then T7612; then T7613, T7614 and T7615 in
  parallel.
- Wave 4: T7616 (lead) beside T7617; T7618 after both.
- Wave 5: T7619-T7626 in parallel, after T7608.
- Wave 6: T7627, T7628 and T7629 in parallel, each after the tasks it documents (T7627 after
  wave 5 too).

**Spec coverage** (each FR and SC has at least one task):
- FR-7601-FR-7605: T7603; FR-7606: T7610; FR-7607: T7608, T7612; FR-7608: T7610;
- FR-7609: T7608, T7614, wave 5; FR-7610-FR-7612: T7606; FR-7613: T7605, T7606, T7607, T7609;
- FR-7614: T7607; FR-7615: T7605; FR-7616-FR-7621: T7604, T7605; FR-7622: T7604, T7611;
- FR-7623: T7609, T7610; FR-7624: T7605; FR-7625: T7609; FR-7626, FR-7627: T7611;
- FR-7628-FR-7630: T7613; FR-7631-FR-7633: T7617 (and T7610 for the off-site line);
- FR-7632's drill space: T7618; FR-7634-FR-7636: T7618; FR-7637: T7610, T7619;
- FR-7638: T7614; FR-7639-FR-7641: T7615; FR-7642: T7627-T7629 and wave 5's guide lines;
- SC-7601, SC-7602: T7604, T7605, T7628; SC-7603: T7605, T7606, T7609; SC-7604: T7606;
- SC-7605: T7608, T7614, wave 5; SC-7606: T7611, T7613; SC-7607: T7605, T7607, T7630;
- SC-7608: T7618; SC-7609: T7610; SC-7610: T7631.
- Wave 7: T7630 (lead), then T7631 (founder).

## Wave 1: the volume capability and the plan field (shared, its own pull request, merged first)

- [x] T7601 (lead) ADR 0029 addendum D16: the `volume` capability
  - **Accept:** the declaration's `volume` (`minGb`, `maxGb`, `resize`), the definition's
    `offering.volume` and `terraform.volumeModule`, `ModuleCall.volumeIds`, `device_path`'s rule (a
    stable path, confirmed live where undocumented), and the volume as its own module so a server
    replacement moves only the attachment (plan, "Data model"; constitution VI).

- [x] T7602 [P] (shared: contracts, generators, registry) The `volume` capability
  - **Owns:**
    - in `packages/contracts/src/provider.ts`: `ProviderVolumeDeclaration`, `ProviderVolumePricing`,
      `ProviderVolumeModuleSpec`, `ProviderVolumeCall`, `ModuleCall.volumeIds`,
      `CloudProviderDeclaration.volume`, `ProviderOffering.volume`, `ProviderTerraform.volumeModule`;
    - in `packages/contracts/src/connector.ts`: `ProviderExtras.volumePerGbMonth`;
    - in `scripts/gen-providers.ts`: the declaration schema's `volume`;
    - in `scripts/gen-provider-modules.ts`: embedding a package's `volume/` folder as
      `src/generated/volume-module.ts` (as `load-balancer/` is);
    - `packages/providers/registry/src/validate.ts`, `validate.test.ts` and `generate.test.ts`;
    - `packages/contracts/src/generated/cloud-providers.ts` if the generator's output changes.
  - **Reads:** plan "Data model" (the registry's `volume` capability) and design 1; research R9 Q2;
    the `loadBalancer` capability end to end (plan "What the code does today").
  - **Depends:** the lead's go-ahead on the `[076]` issue.
  - **Accept:**
    - `volume: { minGb: int > 0, maxGb: int >= minGb, resize: "online" | "stopped" | "unknown" }` in
      the declaration, refused by the generator with a message naming the field for a missing key,
      an unknown key, a fraction, `maxGb < minGb` or another `resize` (one `generate.test.ts` case
      each); no `sameLocation` (plan, "Smaller-solution choices");
    - `offering.volume: { perGbMonth: number > 0, pricesAsOf: ISO date, pricingSource: https URL
      without a query, billing: "hourly" | "monthly" }`;
    - `volumeModule: { name, files, arguments(call: ProviderVolumeCall) }`; the call names the
      prefix, the server's name, the volume module's and the server module's names;
    - **parity:** a declared `volume` without `offering.volume` or `volumeModule`, and either of them
      without the declaration, is refused at load, with the message style of the `loadBalancer`
      parity (a `validate.test.ts` case each);
    - `gen-provider-modules` embeds `volume/` when the folder exists and writes nothing when it
      doesn't (a test with the fixture provider);
    - with no provider declaring `volume`, `pnpm gen:providers` changes no generated file but the
      contract's copy where its shape changed, and `node scripts/provider-fixture-smoke.mjs`
      passes;
    - every TSDoc says what reads the field.
  - **Verify:** `pnpm gen:providers && pnpm turbo run typecheck --filter=@opscrew/contracts --filter=@opscrew/providers && pnpm --filter @opscrew/providers exec vitest run src/validate.test.ts src/generate.test.ts src/index.test.ts && pnpm --filter @opscrew/contracts exec vitest run && node scripts/provider-fixture-smoke.mjs`.
  - **Effort:** high.

- [x] T7603 (shared: plan-schema) [US1] [US2] [US6] `servers[].storage`
  - **Owns:** a new `packages/plan-schema/src/storage-server.ts` and `storage-server.test.ts`; in
    `plan.ts`, only `ExtraServerSchema`'s `storage` field; in `placement.ts`, only a call to the new
    cross-field check from `checkPlacement`; the exports in `index.ts`;
    `packages/plan-schema/schemas/plan.schema.json` (generated).
  - **Reads:** plan "Data model" (`servers[].storage`); spec FR-7601-FR-7605; `checkServerAddon`
    (`plan.ts:1201`) for the hostname rules; `placement.ts:825` for reading a capability from
    `CLOUD_PROVIDER_DECLARATIONS`.
  - **Depends:** T7602.
  - **Accept:**
    - `storage: { kind: "sftp-links" | "s3", hostname, volumeGb?, dir?, mount? }` with TSDoc;
    - **the volume:** `volumeGb` required on a cloud target, refused on `own`, a whole number within
      the declaration's `minGb`-`maxGb` (the message names both bounds); a cloud provider without
      `volume` refused, the message listing the providers that declare one and offering
      `target: { provider: own }` (tested with a declaration list injected where the check reads
      it, since no real provider declares `volume` yet);
    - **an own server:** `dir` required, absolute, cleaned, not `/`, no `..` segment, not under
      `/srv/apps`, `/srv/edge`, `/srv/data`, `/proc`, `/sys`, `/dev`, `/run`, `/boot` or `/etc`;
      `mount` optional and only with `own`; `volumeGb` refused;
    - **one, and only storage:** a second storage server refused, naming the first; a storage
      server named in `app.servers`, a worker's `servers`, a replica, the monitoring server or
      `network` as an outside member, or holding any service, refused; `s3` needs
      `storage.objectStorage.provider: garage` and that Garage on the storage server; `sftp-links`
      refuses a Garage there (one test each);
    - **the hostname:** inside `dns.zone`; not `dns.domain`, `www.<domain>`, or Gitea's,
      Headscale's or Portainer's hostname; refused without `dns.domain` (one test each);
    - each message is plain English and says what to change;
    - `plan.schema.json` regenerated; `json-schema.test.ts` and every existing fixture pass
      unchanged.
  - **Verify:** `pnpm --filter @opscrew/plan-schema gen:schemas && pnpm turbo run typecheck --filter=@opscrew/plan-schema && pnpm --filter @opscrew/plan-schema exec vitest run src/storage-server.test.ts src/placement.test.ts src/json-schema.test.ts src/schemas.test.ts`.
  - **Effort:** high.

## Wave 2: on the storage server

- [x] T7604 [US1] The verifier
  - **Owns:** a new `packages/server-agent/src/verifier/` (`main.ts`, `verify.ts`, `keys.ts`,
    `sign.ts` and their tests); in `packages/server-agent/scripts/gen-bundle.ts`, a second entry
    writing `src/generated/verifier.ts` (`VERIFIER_SCRIPT`); a new
    `packages/server-agent/src/verifier-bundle.test.ts` (staleness); the export in `src/index.ts`.
  - **Reads:** design 6; spec FR-7616-FR-7622; research R2, R3; `scripts/gen-bundle.ts` and
    `src/bundle.test.ts` as the pattern.
  - **Depends:** nothing (wave 1 need not be merged).
  - **Accept:**
    - `verifyLink({ method, uri, now, keys })` with Node built-ins only, no import from another
      package (a test reads the bundle's imports: only `node:*`);
    - **a table test** with a case accepted and one refused for each rule: GET and HEAD accepted,
      POST, PUT, DELETE refused; the parameters missing, repeated, extra, empty; `exp` with a sign, a
      decimal point, 13 digits; `kid` upper-case, 9 characters, unknown; `sig` upper-case, 63 and 65
      characters, not hex; the path forms `//`, `/./`, `/../`, `%2F`, `%2f`, `%5C`, `%2E`, `%00`,
      `%1F`, `%7F`, lower-case `%c3`, a trailing `/`, a bare `/`, a raw space, 2,049 characters; `/a`,
      `/a/b.c`, `/%C3%A9.pdf` and `/x~y_z-1.txt` accepted;
    - **time:** `now = exp + 30` accepted, `exp + 31` refused; `exp = now + 900` accepted,
      `now + 901` refused;
    - **SC-7602:** a counter around the MAC shows no refused form reaches it;
    - the MAC compared with `crypto.timingSafeEqual` on 32 raw bytes, after the length check;
    - `signLink` (tests and the guide only) and `verifyLink` agree on 1,000 random paths and times;
    - **the test vector** for the guide: the all-zero key (64 `0` characters), `kid` `k1`, path
      `/invoices/2026/a.pdf`, `exp` `1767225600`; the expected `sig` is computed once and checked
      against `openssl dgst -sha256 -mac HMAC -macopt hexkey:<key>` in the test when `openssl` is on
      `PATH` (skipped with a message otherwise); the report gives the signed string and `sig` for
      T7628;
    - **the keys file:** one or two lines, `<kid> <secret>` or `<kid> <secret> <until>`; a key past
      `until` refused; a malformed, empty or missing file refuses every link; a change of the file is
      picked up within 2 seconds with no restart (a test with an injected clock and fs);
    - **the server:** `GET /verify` reads only `X-Forwarded-Method` and `X-Forwarded-Uri`; 204 or 403
      with an empty body; `GET /healthz` 204; anything else 404; `headersTimeout` 5 s and
      `requestTimeout` 10 s; the log has counts by reason only (a test that no path, query or key id
      is written);
    - `pnpm --filter @opscrew/server-agent gen:bundle` writes `src/generated/verifier.ts`, and the
      staleness test fails when it is out of date.
  - **Verify:** `pnpm --filter @opscrew/server-agent gen:bundle && pnpm turbo run typecheck --filter=@opscrew/server-agent && pnpm --filter @opscrew/server-agent exec vitest run src/verifier src/verifier-bundle.test.ts src/bundle.test.ts`.
  - **Effort:** high.

- [x] T7605 [US1] [US3] The storage edge's files
  - **Owns:** a new `packages/iac-templates/src/storage/` (`index.ts`, `compose.ts`, `caddyfile.ts`,
    `storage.test.ts`, `storage.docker.test.ts`, `__snapshots__/`); its export in
    `packages/iac-templates/src/index.ts`.
  - **Reads:** design 5 and 8 ("The edge reaches it"); spec FR-7613, FR-7615, FR-7616, FR-7624;
    research R1, R5; `src/monitoring/` as the pattern of a stack a host step installs; `pins.ts`.
  - **Depends:** T7604.
  - **Accept:**
    - `renderStorageEdge({ kind, app, hostname, root, gid, deployUid, deployGid, garageService? })`
      returns `compose.yaml`, `Caddyfile` and `verifier.mjs` (from `VERIFIER_SCRIPT`), snapshot-tested
      for both kinds;
    - **Caddy:** the pinned image, 64 MB, ports 80, 443, 443/udp, `cap_drop: [ALL]`, `cap_add:
      [NET_BIND_SERVICE]`, `group_add` with the gid, the files folder read-only with
      `create_host_path: false`, no `log` directive, the four headers of FR-7615 (links kind);
    - **the verifier service:** `IMAGES.nodeAlpine`, `read_only: true`, `cap_drop: [ALL]`, the
      deploy user's uid and gid, the keys file read-only, network `verify` (`internal: true`) only, no
      `ports`, a `/healthz` health check;
    - **s3:** `reverse_proxy <garage service>:3900` on the external network `opscrew-storage`, no
      verifier;
    - **Docker test, research open point 6** (each result in the report and in a comment beside the
      assertion):
      1. **the verifier down:** the status Caddy answers (expected 502) is pinned, and no file is
         served;
      2. **the request's other headers:** which of a request's headers (`Cookie`, `Authorization`,
         `Range`) reach the verifier, recorded; the verifier reads none of them;
      3. **`Host` for Garage:** Caddy keeps the client's `Host`, shown by a signed S3 request that
         Garage accepts;
      4. **the verifier's memory:** idle and after 10,000 requests (half valid), read from `docker
         stats`; the memory limit is set to at least twice the peak, rounded up to 16 MB, and the
         figures are in the report;
      5. **an S3 client through Caddy:** a pinned AWS CLI image (by digest, in the test only, never
         shipped) puts, lists and gets an object, and a presigned GET fetched with `wget` returns it,
         path-style, through `https://<test hostname>` (Caddy's internal CA in the test);
    - **Docker test, links:** a file uploaded into the folder is served at once by a valid link with
      the same SHA-256; an expired, forged or POST link gets 403; a link to a folder lists nothing;
      **SC-7602:** `/a%20b.txt` serves `a b.txt`, `/%C3%A9.pdf` serves `é.pdf` and `/x~y_z-1.txt`
      serves that file, each with the named file's SHA-256 (the verifier saw the raw path, and Caddy
      opened the file it names); an `.html` file comes with
      `Content-Security-Policy: sandbox`; with the folder missing, Caddy doesn't start.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/storage src/pins.test.ts && OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/storage/storage.docker.test.ts`.
  - **Effort:** xhigh.

- [x] T7606 [P] [US2] [US6] The `data-volume` host step
  - **Owns:** a new `packages/connectors/ssh-host/src/data-volume.ts` and `data-volume.test.ts`;
    `data-volume` in `HOST_STEP_IDS` (`types.ts`); its step in `plan.ts` and `steps.ts`; its section in
    `inspect.ts` and `parse.ts` (read-only facts: the mount, the marker, size and use).
  - **Reads:** design 4; spec FR-7610-FR-7613, SC-7603, SC-7604; research R9 Q3; the `sshd` step's
    shape (`plan.ts:865-980`).
  - **Depends:** nothing.
  - **Accept:**
    - the step's parameters are in the plan (so in its hash): the device path, the planned size,
      the mount point, the marker text; on an own server `dir` and `mount`;
    - **SC-7604, shell tests with fake `lsblk`, `blkid`, `mkfs.ext4`, `mount`, `mountpoint`, `chattr`,
      `resize2fs`:** an empty disk is formatted once, labelled `opscrew-data`, mounted by UUID and
      marked; ext4 labelled `opscrew-data` is mounted without `mkfs`; another ext4, another file
      system, a partition table, a disk with children, a mounted disk, the root disk, a size more
      than 1 GiB off, and a missing path each stop with a message naming what was found, and no
      `mkfs` runs; `-F` never appears in the script (a test);
    - the fstab line is exactly `UUID=<uuid> /srv/storage ext4
      defaults,nofail,x-systemd.device-timeout=30s 0 2`, written once (a second run adds none);
    - `chattr +i` runs on the empty mount point before the mount, and the marker is written after;
      a marker naming another app or server stops the step;
    - **grow:** a planned size above the file system's runs `resize2fs` on the device while mounted;
    - **own server:** `dir` checked (exists, each component root-owned and not group- or
      other-writable, `mountpoint -q` with `mount: true`, 1 GiB free); each failure stops with the
      fix; no format, no mount, no `chattr`;
    - a second run on a mounted, marked volume changes nothing ("in place");
    - inspection reads mount, marker, size and use without changing anything.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/data-volume.test.ts src/plan.test.ts src/scripts.test.ts src/setup-steps.test.ts`.
  - **Effort:** high.

- [x] T7607 [US1] [US3] The `storage` host step (SFTP and the storage edge)
  - **Owns:** a new `packages/connectors/ssh-host/src/storage.ts`, `storage.test.ts` and
    `storage-sftp-docker.test.ts`; `storage` in `HOST_STEP_IDS`; its step in `plan.ts` and
    `steps.ts`; its inspection section. (No `network-filter.ts` change: the `network` step already
    admits SSH from the private network; plan.md, T7607's decisions.)
  - **Reads:** design 5, 7; spec FR-7614, User Story 1 scenario 5; research R4;
    `sshd-docker.test.ts` and the `sshd` step; how the `monitoring` step installs a stack's files.
  - **Depends:** T7605, T7606 (the same ssh-host files).
  - **Also owns:** the `"storage"` line in `packages/agents/src/drift/host.ts`'s `AREA_TITLES`, so
    agents still typechecks once the new step id exists (as T7606 adds `"data-volume"`).
  - **Also owns:** `packages/connectors/ssh-host/src/scripts.test.ts`'s every-step list and its
    `sh -n` sweep, for both `data-volume` (T7606, 2cbd22111) and `storage`.
  - **Accept:**
    - **the plan names everything:** the group and its gid (the existing one from inspection, else
      a free system gid inspection found), the user, the folders with owners and modes, the drop-in's
      text, the key line, and the storage edge's files from `renderStorageEdge`;
    - **the drop-in** `20-opscrew-storage.conf` as design 7, with `AuthorizedKeysFile
      /etc/ssh/opscrew-storage/authorized_keys` (root:root 0644) and the key line
      `restrict,from="<the network's range>" <public key>`; applied with `sshd -t` and the dead-man
      switch, as the `sshd` step applies its drop-in;
    - **refusals:** an own server with `AllowUsers` or `AllowGroups` (the line to add named); an
      `opscrew-sftp` or `/srv/storage-edge` owned by another app's record;
    - **the edge:** `/srv/storage-edge` written, the network `opscrew-storage` created,
      `docker compose up -d`, and a check that Caddy answers; for `s3`, no SFTP user, and
      `<root>/<app>/garage` made only after the marker check passes (a shell test: with the marker
      missing, the step stops and makes nothing);
    - **the keys folder before the edge starts:** `/srv/storage-edge/keys/` is made, owned by the
      deploy user, before `docker compose up`; T7605's compose mounts that folder (`./keys`), and
      Docker would otherwise make it root-owned and the deploy couldn't write `links.keys` (T7605's
      report, fcbc5a61e). The verifier's memory limit is T7605's `VERIFIER_MEMORY_MB` (64);
    - **Docker test, research open point 6:**
      1. **`%u` in `AuthorizedKeysFile`:** whether sshd accepts it there, recorded in the report (the
         drop-in keeps the literal path either way);
      2. **the `-P` list:** `sftp-server -Q requests` read in the pinned test image; the list that
         refuses `symlink` and `hardlink` (and their `@openssh.com` forms) is set in the drop-in, and
         a client's symlink and hard link are refused;
    - **Docker test, the login:** the app's key from the private range lands in `/files` and can
      upload and read; a password, another key, a TTY, a port forward and a command are refused; the
      same key from another address is refused (`from=`); it can't leave the chroot; a new file is
      0640 and a new folder 0750, group `opscrew-storage`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/storage.test.ts src/network-filter.test.ts src/plan.test.ts && OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/connector-ssh-host exec vitest run src/storage-sftp-docker.test.ts`.
  - **Effort:** xhigh.

## Wave 3: infrastructure and the agents

- [x] T7608 [P] [US2] The volume in the infrastructure root
  - **Owns:** in `packages/iac-templates/src/infra/servers.ts`, the storage server's module call
    (`web`, `http_allowed_cidrs`, `volumeIds`, its comment) and `module "volume_<server>"`; a new
    `packages/iac-templates/src/infra/storage-server.ts` and `storage-server.test.ts` (the root
    variable `<server>_volume_gb`, the `storage_volume` output, the hostname's DNS records); the
    derived storage-server cases in `infra/infra.test.ts`; a new `infra/storage-replace.test.ts`
    (engine, `OPSCREW_IT=1`) that reads `infra/__fixtures__/volume-state/<id>.json` for every
    provider whose declaration has `volume`; the snapshots they change.
  - **Reads:** design 2; spec FR-7605, FR-7607, FR-7609; `extraServerModules`, `dnsModule`,
    `caaIssuers`, `CAA_ISSUERS`; `load-balancer/index.ts` as the pattern of a module read from the
    registry; plan question Q1.
  - **Depends:** wave 1 merged.
  - **Accept:**
    - with a stub provider definition that declares `volume` (injected in the test), the rendered
      root has `module "volume_files"` with the provider's arguments, `size_gb =
      var.files_volume_gb`, `delete_protection` from the server's variable, the server module call
      with `web = true`, open HTTP CIDRs and `volume_ids` when the provider's `moduleArguments` uses
      it, and the `storage_volume` output (snapshots);
    - **DNS:** a second records-module call for `hostname`, proxied off, no `www`, Caddy's CAA
      issuers, at the storage server's addresses; with `dns.provider: none`, no record (design shows
      them); the report answers plan Q1 for `bunny`, `gcore` and `dnssrv` (whether their records path
      takes a second name);
    - **an own storage server:** no volume module; its records at the address from
      `.opscrew/server.json`, as the own root's are;
    - **unchanged:** a plan without a storage server renders byte for byte as before (every
      existing snapshot passes without `-u`);
    - `infra.test.ts` validates, with both engines, a storage-server variant of the plan for every
      provider whose declaration has `volume` (none yet: the case list is empty and says so); each
      case's name holds the provider's id, so wave 5's `-t <id>` selects it;
    - `storage-replace.test.ts` (case names holding the provider's id, as above) fails for a
      provider that declares `volume` and has no state fixture, and otherwise plans offline (`-refresh=false`, placeholder token) a server
      replacement from the fixture and asserts no delete or replace of any `module.volume_*`
      resource.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/infra/storage-server.test.ts src/infra/servers.test.ts src/infra/dns-plan.test.ts src/infra/infra.test.ts src/infra/layouts.test.ts src/infra/storage-replace.test.ts`.
  - **Effort:** xhigh.

- [x] T7609 [P] [US3] Garage on a storage server
  - **Owns:** in `packages/iac-templates/src/catalog/entries.ts`, Garage's `address` for a storage
    server; in `packages/iac-templates/src/runtime/index.ts` (`renderServerCompose`), Garage's named
    volume bound to `<root>/<app>/garage` and its external network `opscrew-storage` on a storage
    server; in the server deploy steps (`workflow/`), the marker check before a storage server
    changes; their tests, snapshots and `revisions.txt`.
  - **Reads:** design 8; spec FR-7623-FR-7625; research R5; `GARAGE`, `garageToml`,
    `conventionalVariables`.
  - **Depends:** wave 1 merged.
  - **Accept:**
    - `AWS_ENDPOINT_URL_S3` is `https://<hostname>` for a Garage on a storage server, and unchanged
      elsewhere (a test each);
    - the volume is `driver: local` with `driver_opts: { type: none, o: bind, device:
      <root>/<app>/garage }`; Garage joins `opscrew-storage` as an external network; no admin API
      (no `admin` section, no port 3903);
    - **SC-7603:** nothing in the deploy creates `<root>/<app>/garage` or any folder under the
      storage root (a test of the rendered steps), so Garage can't start while the volume is
      missing (T7607 makes the folder on the mounted volume);
    - **the deploy:** before any change on a storage server, the deploy checks the marker (and
      `mountpoint` where it applies) and stops with "the storage volume isn't mounted on <server>;
      run `npx opscrew status`" (a shell test with a fake server for each case); other servers'
      steps are unchanged;
    - the server deploy's template revision bumped and `revisions.txt` recorded; every other output
      unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/catalog/placement.test.ts src/runtime/placement.test.ts src/runtime/components.test.ts src/workflow/servers.test.ts src/markers/revisions.test.ts`.
  - **Effort:** high.

- [x] T7610 [P] [US1] [US2] [US3] Design: the storage server's size, defaults, refusals and cost
  - **Owns:** a new `packages/agents/src/design/storage-server.ts` and `storage-server.test.ts`; the
    lines in `design/run.ts`, `design/servers.ts` and `design/cost.ts` that call it; for `s3`, the
    Garage service and `storage.objectStorage` added in `design/components.ts`.
  - **Reads:** design 8 ("Design adds it") and 14; spec FR-7605, FR-7606, FR-7608, FR-7637, FR-7633,
    SC-7609; how design sizes an extra server and keeps `servers` on later designs.
  - **Depends:** wave 1 merged.
  - **Owns, extended (lead, 2026-12-11):** `packages/agents/src/design/{placement-edits,placement}.ts`, as
    calls into `storage-server.ts`; and the `.opscrew/storage-servers.json` record's schema and
    reader (`{ version: 1, servers: { [name]: { kind, provider } } }`; missing means none, damaged
    stops design), which feeds the kind and provider refusals.
  - **Accept:**
    - **defaults:** the app's server's location; the smallest type with at least 2 GB that holds
      Caddy and the verifier (or Garage) and `SYSTEM_RESERVE_MB` (`shared/memory.ts`); a type the
      user names is kept; `hostname` = `storage.<dns.domain>`; a later design keeps `storage` as
      written;
    - **refusals before any change** (one test each): a lower `volumeGb`, a changed `kind`,
      `target.provider` or `target.location` of a provisioned storage server, each with what to do
      instead;
    - **DNS providers (plan, "The lead's answers", Q1):** design refuses a storage server whose DNS
      provider's records path can't take a second name (T7608's finding), naming the DNS providers
      that work (one test);
    - **cost (SC-7609):** a table test over every provider that declares `volume` (with a stub list
      while none does): the total is the server's price plus `volumeGb x perGbMonth`; the live price
      (`ProviderExtras.volumePerGbMonth`) wins over the static one; the line reads "storage volume,
      <n> GB" with hourly or monthly billing and "billed while detached"; the budget counts it;
    - **off-site:** with `snapshots.offsite` on, a line for the volume's size times the copies
      kept, priced where OpsCrew prices the off-site bucket, else the size alone;
    - **snapshots on the volume:** the summary says the files can use about `volumeGb / (keep + 1)`;
    - **resize:** with `resize` `stopped` or `unknown`, the summary says a grow stops the server;
    - **s3:** the plan holds Garage on the storage server and `storage.objectStorage` with
      `provider: garage`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/design/storage-server.test.ts src/design/servers.test.ts src/design/run.test.ts src/design/snapshots.test.ts`.
  - **Effort:** xhigh.

- [x] T7611 [P] [US1] The app's values and the generated secrets
  - **Owns:** a new `packages/agents/src/storage-server/values.ts` and `values.test.ts`; in
    `packages/agents/src/shared/app-secrets.ts`, a `storage` entry in `generated_values.json`'s
    schema (the key id counter, the secret, the SFTP key pair), as `MonitoringValuesSchema` is
    one; the lines that add the `STORAGE_*` values to the app's values; a new
    `storage-server/keys-file.ts` (the keys file writer) and its test.
  - **Reads:** design 9; plan "The app's values"; spec FR-7626, FR-7627, SC-7606;
    `rotate/edge-origin-token.ts` (`installSnippetOnServer`, `nextEdgeOriginTokenFile`) and how the
    deploy key is generated.
  - **Depends:** wave 1 merged.
  - **Owns, extended (lead, 2026-12-11):** `packages/agents/src/shared/app-env.ts`'s `storageServer`
    option; `packages/agents/src/provision/secrets.ts` (passing it through, and `storage` in
    `KEPT_VALUES`); `packages/agents/src/storage-server/__fixtures__/`.
  - **Accept:**
    - the eight `STORAGE_*` values of the plan's table, the secret ones as secrets; `STORAGE_SFTP_HOST`
      the storage server's private address; `STORAGE_SFTP_HOST_KEY` the pinned host key's
      `<type> <base64>`;
    - the secret is 32 bytes from the injected randomness, as 64 lower-case hex; key ids `k1`, `k2`,
      …; the SFTP key pair made as the deploy key is, in OpenSSH format;
    - `writeLinkKeys(deps, plan, lines)` writes over the deploy login from standard input, under a
      lock, `umask 077`, through a temporary file and a rename (a test with a fake remote shell);
      the value never appears in the command text;
    - **SC-7606:** a test runs the flow with `fakeSecret` values and searches the reporter's output,
      the audit entries, every rendered file and the remote command texts for them: none found.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/storage-server`.
  - **Effort:** high.

- [ ] T7612 [US1] [US2] [US3] [US6] Provision: the order, the host plans and the keys file
  - **Owns:** a new `packages/agents/src/storage-server/provision.ts` and `provision.test.ts`; the
    lines in `provision/run.ts` and `provision/servers.ts` that call it; the `data-volume` and
    `storage` host plans' inputs (device path from the `storage_volume` output, the network's range,
    the deploy user's ids, the SFTP public key).
  - **Reads:** design 10, 4, 5, 7; spec User Stories 1, 2, 3, 6; `monitoringHostPlans`' order and its
    `--plan-only` text; `serverHostPlans`.
  - **Depends:** T7606, T7607, T7608, T7609, T7610, T7611.
  - **Accept:**
    - **order** (a test with fakes): the infrastructure plan, then the join's host plans, the
      network, `data-volume`, `storage`, then the keys file and the app's values, then the
      deploy-setup pull request; each host plan shown and approved by its hash;
    - with `--plan-only`, the host plans that need the server or the volume's device path wait, with
      the monitoring's wording;
    - a grow: the infrastructure plan's resize, then `data-volume`'s `resize2fs`;
    - **a shrink:** an infrastructure plan whose JSON lowers `size_gb` on any `module.volume_*`
      resource (a volume grown in the provider's console) is refused before the approval, with the
      volume's size and "raise `volumeGb` to at least <n>" (a test with a fake engine);
    - an own storage server: no infrastructure for it, `data-volume` checks `dir`;
    - the keys file is written once the `storage` step applied, and again only when its lines change;
    - **the edge files match the plan** (#295's review): the edge is rendered with
      `renderStorageEdge` from the same `inspectStorageServer` facts passed to `planStorage`, with a
      test that the plan's group `gid` equals Compose's `group_add` and the verifier's `user` is the
      deploy user's ids.
    - **added by the lead (2026-12-11):** once it applies a storage server, provision writes its
      kind and provider to `.opscrew/storage-servers.json` (T7610's schema), and a test shows a
      later design refuses changing either;
    - **from wave 3's review (2026-12-11):**
      - **an own storage server's address:** with Cloudflare DNS, the engine gets
        `files_server_ipv4` and `files_server_ipv6` (the root declares them with no default) from
        `.opscrew/server.json`'s `ownServers[name]` through `setAddressVariables(env, address,
        "<name>_")`, with a test that a plan for an own storage server runs with `-input=false`;
      - **`dns.provider: none`:** design and provision show the A and AAAA records to add for
        `storage.<domain>` with the server's addresses (spec, `dns.provider: none`; design 2),
        a test each;
      - **the recorded size and location:** provision adds `location` and `volumeGb` to the
        server's entry in `.opscrew/storage-servers.json` once the apply succeeds, and T7610's
        check reads them from there instead of the rendered `terraform.tfvars.json` (a declined
        or `--plan-only` run then can't let a shrink or a move through); a test of each;
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/storage-server src/provision/servers.test.ts src/provision/provision.test.ts src/provision/split.test.ts`.
  - **Effort:** xhigh.

- [ ] T7613 [P] [US7] Rotation: `storage-links` and `storage-sftp`
  - **Owns:** a new `packages/agents/src/rotate/storage.ts` and `storage.test.ts`; the two entries in
    `rotate/inventory.ts` and its test; their names in `packages/cli/src/commands/rotate.ts` and its
    test.
  - **Reads:** design 11; spec FR-7628-FR-7630; `rotateEdgeOriginToken` and
    `nextEdgeOriginTokenFile`.
  - **Depends:** T7612.
  - **Accept:**
    - **`storage-links`:** the staged next id and secret; the keys file `<new>`, `<old>`; the app's
      values and a redeploy; after its health, `<new>`, `<old> <until>` with `until` = health time +
      930 (an injected clock); a rerun after a stop at each step resumes there and plans the same
      hash; a later write drops expired lines;
    - **`storage-sftp`:** the `storage` host plan with both keys, the app's values and a redeploy,
      then the plan with the new key only;
    - the inventory lists both with what they change; the `s3` kind lists Garage's key as today;
    - no value is printed or audited (a search as in T7611).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/agents exec vitest run src/rotate/storage.test.ts src/rotate/inventory.test.ts && pnpm --filter opscrew exec vitest run src/commands/rotate.test.ts`.
  - **Effort:** high.

- [ ] T7614 [P] [US2] [US6] Destroy and removal: the volume's typed name
  - **Owns:** in `packages/agents/src/provision/servers.ts`, `removalConfirmPhrase` and
    `removalNotes`; in `packages/agents/src/destroy/servers.ts` and `destroy/own.ts`, the volume line
    and the own server's undo of the storage step; their tests; a new
    `packages/cli/src/commands/destroy-storage-server.test.ts`.
  - **Reads:** design 15; spec FR-7638, SC-7605, User Story 2 scenario 5; R9 Q4 and the lead's
    decision (a).
  - **Depends:** T7612.
  - **Accept:**
    - a saved plan that deletes or replaces any resource of `module.volume_<server>` asks for
      `<app>-<server>-volume` beside the server's name, in provision and in destroy, interactively and
      with `--confirm` (a test each); a plan that only changes the attachment doesn't ask for it;
    - the summary lists the volume first with its size and the newest off-site copy's date, or "no
      off-site copy";
    - Hetzner's volume protection is lifted in the same lift plan as the server's;
    - **own server:** destroy's undo removes the storage edge (with the keys file), the SFTP user
      and group, the drop-in, `authorized_keys` and the crontab line, and keeps `<dir>` unless
      `--delete-data`.
    - **added by the lead (2026-12-11):** removing a storage server also removes its entry from
      `.opscrew/storage-servers.json` (T7610's record), with a test;
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/agents exec vitest run src/provision/servers.test.ts src/destroy/servers.test.ts src/destroy/own.test.ts && pnpm --filter opscrew exec vitest run src/commands/destroy-storage-server.test.ts src/commands/destroy-servers.test.ts`.
  - **Effort:** high.

- [ ] T7615 [P] [US1] [US2] Status, drift, secure and the scheduled check
  - **Owns:** a new `packages/agents/src/storage-server/status.ts` and its test; the lines in
    `status/servers.ts`, `drift/`, `secure/servers.ts` and `check/host.ts` that call it; their tests.
  - **Reads:** design 16; spec FR-7639-FR-7641; the `data-volume` step's read-only facts.
  - **Depends:** T7612.
  - **Accept:**
    - **status:** a "Storage server" block with kind, hostname, volume size and use, mounted and
      marked, the edge answering, the last snapshot and drill;
    - **drift:** a size changed in the console, a detached volume and a renamed one each show as
      drift; a missing mount or marker shows from the host check;
    - **secure:** 403 without a link (from the storage server itself), the drop-in's values from
      `sshd -T`, Garage's admin port not listening; each failure a finding with the fix;
    - **scheduled check:** its disk alert covers the storage folder's file system.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/storage-server src/status/servers.test.ts src/drift src/secure/servers.test.ts src/check/host.test.ts`.
  - **Effort:** high.

## Wave 4: backups and drills

- [ ] T7616 (lead) ADR 0034 addendum: the storage server's drill
  - **Accept:** D3 gains the storage server's row (`sftp-links`: the archive restores intact and one
    file is served by a signed link from the copy; `s3`: Garage starts on the copy and holds the
    recorded objects and size); D4's typed name `<app>-storage-drill`; D1, D2 and D5's bounds named
    as covering it unchanged, so it stays the same standing approval (plan, lead task L2).

- [ ] T7617 [P] [US4] Snapshots on the storage server
  - **Owns:** in `packages/iac-templates/src/workflow/snapshot-script.ts`, the `storage-files` part
    and the storage server's snapshot folder; Garage's bucket figures before its stop; the space check
    on the volume; their tests, `snapshot-script.docker.test.ts` cases, snapshots and `revisions.txt`;
    in `packages/agents/src/snapshot/` and `provision/disk-guard.ts`, the part's record and the
    volume's space; their tests.
  - **Reads:** design 12; spec FR-7631-FR-7633, User Story 4; research R7, R9 Q5; how `game-data.tar`
    is copied by a container as root.
  - **Depends:** T7612.
  - **Accept:**
    - `storage-files.tar` of `<root>/<app>/files` in `<root>/.snapshots/<id>/`, taken by a container
      as root, owners and modes kept; the record holds the count, the total size and the archive's
      SHA-256; the keys file is not in it (a test);
    - `s3`: Garage's existing part into `<root>/.snapshots`, with `garage bucket info`'s object
      count and size read just before the stop (the Docker test pins the output's fields);
    - **space:** less than the folder's size plus 1 GiB free on the volume takes nothing and says how
      much is needed;
    - the off-site copy includes the part unchanged (a test of the upload list);
    - **Docker test:** a folder with nested files, a space and a UTF-8 name restores byte for byte
      with owners and modes; the recorded figures match.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/agents && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/snapshot-script.test.ts src/workflow/snapshots.test.ts src/markers/revisions.test.ts && OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/snapshot-script.docker.test.ts && pnpm --filter @opscrew/agents exec vitest run src/snapshot src/provision/disk-guard.test.ts src/status/snapshots.test.ts`.
  - **Effort:** xhigh.

- [ ] T7618 [US5] Restore drills of the storage server
  - **Owns:** in `packages/iac-templates/src/drill/` and `workflow/snapshot-script.ts`, the storage
    server's drill; in `packages/connectors/ssh-host/src/plan.ts`, the drills step's crontab line on
    the storage server; in `packages/agents/src/snapshot/drill.ts`, `drill-core.ts` and
    `status/drill.ts`, the routing of `--only <storage part>` and the record's reader; in
    `packages/agents/src/check/uptime.ts`, the scheduled check's read of the storage server's drill
    record; in `packages/agents/src/storage-server/provision.ts`, the storage server's drills host
    plan; in design's summary, the storage server's drill line; in
    `packages/cli/src/commands/restore.ts`, the report's line; their tests and
    `snapshot-drill.docker.test.ts` cases.
  - **Reads:** design 13, 10; spec FR-7632, FR-7634-FR-7636, User Story 5, SC-7608; ADR 0034 and
    T7616's addendum; the drill's existing bounds in `snapshot-script.ts` and the drills step's
    `DRILL_*` constants in ssh-host.
  - **Depends:** T7616, T7617, T7605.
  - **Accept:**
    - `restore --drill --only <storage part>` opens the storage server's session and runs there
      through a drills host plan with `allowDestroy` and `<app>-storage-drill` typed; plain
      `--drill` is unchanged and its report names the storage part's command;
    - **`sftp-links` proof:** the archive's SHA-256, extraction into `<root>/.drill/<id>/`, count and
      size, then `<app>-storage-drill` (Caddy and the verifier on an `internal: true` network, no
      published port) serves the first file by sorted path through a link signed on the server with a
      throwaway secret, fetched with the Caddy image's `wget` from that network; its SHA-256 equals
      the restored file's; an empty part passes and says nothing was served;
    - **`s3` proof:** a throwaway Garage on an `internal: true` network starts on the copy and
      `garage bucket info` matches the recorded figures;
    - **SC-7608, Docker tests:** each kind passes on a good snapshot; one changed byte in the archive
      fails as "didn't restore"; a Garage copy missing an object fails as "restored, not proven";
    - **bounds:** only its own names, the latest snapshot, no outside network, its leftovers removed
      (a crashed run's too), skipped under the lock or without memory, 30 minutes at most; the
      throwaway secret never leaves the server and is removed;
    - **space (FR-7632):** less free space on the volume than the archive's size plus 1 GiB skips
      the drill and says how much is needed (a shell test);
    - **schedule:** with drills on a schedule, provision adds the drills host plan to the storage
      server's host plans (after `storage`), and the storage server's deploy user's crontab gets the
      line; `<root>/.snapshots/drills.log` holds each run; `opscrew status` and the scheduled check
      read it from the storage server;
    - **who can exceed the bounds (constitution I):** the storage server's drills host plan and
      design's summary say that root and the deploy user on the storage server can, as they say it
      for the app's server (a test of each text).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/iac-templates exec vitest run src/drill src/workflow/snapshot-drill.test.ts src/markers/revisions.test.ts && OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/snapshot-drill.docker.test.ts && pnpm --filter @opscrew/connector-ssh-host exec vitest run src/drills.test.ts src/plan.test.ts && pnpm --filter @opscrew/agents exec vitest run src/snapshot/drill.test.ts src/status/drill.test.ts src/check src/storage-server src/design/snapshots.test.ts && pnpm --filter opscrew exec vitest run src/commands/restore.test.ts`.
  - **Effort:** xhigh.

## Wave 5: the provider volume modules (one task per provider, in parallel)

Each task below **owns** the provider's package (`declaration.json`'s `volume`, a new `volume/`
folder, `static-prices.ts`'s `offering.volume`, the definition's `terraform.volumeModule` and, where
it attaches on the server, `moduleArguments`' `volume_ids` and the server module's variable, their
tests and `src/generated/`), its guide page `docs/guide/<id>.md` ("Block storage" line), its state
fixture `packages/iac-templates/src/infra/__fixtures__/volume-state/<id>.json`, and the files
`pnpm gen:providers` regenerates. **Reads:** plan design 3 and its table; research R9 (the row and
"Not settled"); the provider's pinned Terraform docs. **Depends:** wave 1 merged and T7608.

**Every provider task's Accept** includes:
- the module creates one volume named `<app>-<server>-volume` (the name destroy asks to be typed) at the server's location with `size_gb` and
  the labels, attaches it as the table says, and outputs `volume_id` and `device_path` (a string);
- registry conformance passes; the module's arguments are snapshot-tested;
- `infra.test.ts` validates the storage-server root with both engines (`OPSCREW_IT=1`);
- `storage-replace.test.ts` plans a server replacement offline from the state fixture with no delete
  or replace of the volume; if the provider's plan needs the API even with `-refresh=false`, the
  task says so and the case moves to the live list;
- every fact R9 couldn't settle is written from the provider's official page or API docs with the
  URL and the read date, or, where only a live run can tell (a device path, a behaviour), as the
  documented expectation marked "to confirm live"; **a price with no official figure stops the
  declaration:** the task builds and tests the module, leaves `volume` out of `declaration.json`,
  and reports it for the lead;
- the guide page's "Block storage" line: the size range, the price with its date, how a grow
  behaves, and the token scope the volume needs;
- **live confirm, every provider** (#295's review): the volume's size is in GiB (`lsblk` bytes equal
  `size_gb` × 2^30). `data-volume` allows 1 GiB of difference, so a provider that sizes in decimal
  GB fails closed from 15 GB on; such a provider needs its own tolerance.

**Every provider task's Verify:** `pnpm gen:providers && pnpm turbo run typecheck --filter=@opscrew/provider-<id> --filter=@opscrew/providers && pnpm --filter @opscrew/provider-<id> exec vitest run && pnpm --filter @opscrew/providers exec vitest run src/index.test.ts src/validate.test.ts && OPSCREW_IT=1 PATH="$PWD/.tools/bin:$PATH" pnpm --filter @opscrew/iac-templates exec vitest run src/infra/infra.test.ts src/infra/storage-replace.test.ts -t <id>`, with `<id>` the provider's id.

- [ ] T7619 [P] [US2] Hetzner Cloud
  - **Accept (beyond the common list):** `hcloud_volume` with `delete_protection` from the server's
    variable and `hcloud_volume_attachment`; min 10, max 10240, `resize: "online"`; `device_path` from
    `linux_device`; no token scope beyond today's; the live price from `GET /pricing`
    (`volume.price_per_gb_month`) into `ProviderExtras.volumePerGbMonth` in `src/catalog.ts`, tested
    with the recorded `pricing.json` fixture; the static fallback read from Hetzner's block storage
    page with its date.
  - **Live confirm:** the static price; `linux_device` on the server; a grow while mounted.
  - **Effort:** high.

- [ ] T7620 [P] [US2] DigitalOcean
  - **Accept:** `digitalocean_volume` and `digitalocean_volume_attachment`; min 1, max 16384; $0.10
    per GiB-month (2026-11-11, `docs.digitalocean.com/products/volumes/details/pricing/`);
    `resize: "unknown"` (the docs say to unmount first); the token's added scopes
    (`block_storage:create`, `:read`, `:update`, `:delete`, `block_storage_action:create`) in
    `DIGITALOCEAN_SCOPES` (`src/client.ts`) and the guide; `device_path` `/dev/disk/by-id/scsi-0DO_Volume_<name>` as the
    expectation.
  - **Live confirm:** the device path's prefix; whether a grow works mounted (then `online`).
  - **Effort:** high.

- [ ] T7621 [P] [US2] Linode (Akamai)
  - **Accept:** `linode_volume` with `linode_id`; min 10, max 10240 (the API's); $0.10 per GB-month;
    `resize: "stopped"`; `volumes:read_write` added to the connector's `scopes` (`src/connector.ts`)
    and the guide; `device_path` from
    `filesystem_path`.
  - **Live confirm:** re-attaching to a replaced server (`linode_id` changing) keeps the volume, if
    the offline plan can't show it; the price page's date.
  - **Effort:** high.

- [ ] T7622 [P] [US2] Vultr
  - **Accept:** `vultr_block_storage` with `attached_to_instance` and `live = true`; min 1 (NVMe), max
    10240; price, `resize` and the token's needs from Vultr's official pages with dates, or as R9's
    "not read" rule says.
  - **Live confirm:** price, device path, token scope, resize, and re-attaching to a replaced server.
  - **Effort:** high.

- [ ] T7623 [P] [US2] Scaleway
  - **Accept:** `scaleway_block_volume`, attached by `additional_volume_ids` on
    `scaleway_instance_server` (the server module's `volume_ids`); min 5, max 15000; the IAM
    permission set from Scaleway's docs; **the replacement:** the offline plan shows the server's
    replacement doesn't delete the volume (an API terminate deletes attached volumes), or the module
    detaches it first; if neither can be shown, `volume` stays out of the declaration and the task
    reports it.
  - **Live confirm:** price, device path, the permission set, resize, the replacement.
  - **Effort:** high.

- [ ] T7624 [P] [US2] UpCloud
  - **Accept:** `upcloud_storage` attached by `storage_devices` on `upcloud_server`; min 1, max 4096,
    1 GiB steps; no token change; `device_path` by the storage's serial as UpCloud documents it, else
    marked for the live check.
  - **Live confirm:** price, device path, resize, and the replaced server keeping its volume (the offline replacement plan is skipped: the provider reads the account when it is configured, #325).
  - **Effort:** high.

- [ ] T7625 [P] [US2] IONOS Cloud
  - **Accept:** `ionoscloud_volume` with `server_id`, `disc_virtio_hot_plug` on the server and
    `expose_serial`; sizes, price and resize from IONOS's docs with dates; `device_path` by the serial.
  - **Live confirm:** sizes, price, device path, resize, re-attaching to a replaced server, and the replaced server keeping its volume (the offline replacement plan is skipped: the module reads `ionoscloud_image`, #325).
  - **Effort:** high.

- [ ] T7626 [P] [US2] OVHcloud
  - **Accept:** `ovh_cloud_storage_block_volume` attached by `volume_ids` on `ovh_cloud_instance`;
    min 10, max 12000; whether the project policy (`publicCloudProject:apiovh:*`) covers the volume
    API, from OVHcloud's docs.
  - **Live confirm:** price, device path, the policy, resize, and the replaced server keeping its volume (the offline replacement plan is skipped: the module reads the flavour and image data sources, #325).
  - **Effort:** high.

## Wave 6: the guide

- [ ] T7627 [P] [US1] [US2] [US3] [US6] [US7] The storage server page
  - **Owns:** a new `docs/guide/storage-server.md`; in `docs/guide/split-placement.md`, one
    pointer paragraph; in `docs/guide/index.md`, its link; in `packages/cli/src/manifests.ts`, the
    generated block `volume-clouds` (`offering.volume !== undefined`) and its test.
  - **Reads:** spec; plan designs 1-11, 14, 15, 17; the pages it links.
  - **Depends:** T7610, T7612, T7613, T7614 (the page describes what they built); wave 5 (the
    generated list).
  - **Accept:**
    - what it is and when to choose it over a bucket; the plan for both kinds and for a server you
      own; `npx opscrew design` and `provision` with each approval;
    - **volumes and their cost:** the generated list of providers with volumes, the line design
      shows, hourly or monthly billing, billed while detached, growing (and when it stops the
      server), never shrinking, the snapshots' share of the volume, and the providers without
      volumes with the own-server way;
    - **the SFTP user:** the values, connecting from the app (private network only), `/files`, the
      folder's modes, what is refused; an example with `sftp` and the private key from the values;
    - **S3:** the values, path-style, the endpoint for presigned links, the admin API off;
    - links to `signed-links.md`; rotation of both credentials and the old key's 930 seconds;
      destroy with both typed names; who on the server can exceed the bounds; what can go wrong;
    - `pnpm --filter opscrew gen:manifests` fills the block with every provider whose definition
      has `offering.volume`, as `backup-clouds` lists `offering.providerBackups` (run after wave 5,
      so the providers that shipped a volume are listed); the guard against lists of three or more
      providers passes;
    - what happens when the verifier is down, as T7605's Docker test found.
  - **Verify:** `pnpm --filter opscrew gen:manifests && pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts src/manifests.test.ts`.
  - **Effort:** medium.

- [ ] T7628 [P] [US1] The signing scheme, exactly
  - **Owns:** a new `docs/guide/signed-links.md`; a new
    `packages/server-agent/src/verifier/guide-vector.test.ts` that reads the page's vector.
  - **Reads:** spec FR-7617-FR-7622; plan design 6; T7604's report (the vector).
  - **Depends:** T7604.
  - **Accept:**
    - the link, the parameters with their forms, the signed string (four lines, LF, no trailing LF,
      UTF-8), the path's encoding rule (every byte outside `A-Z a-z 0-9 . _ ~ -` as upper-case
      `%XX`, `/` only as the separator), HMAC-SHA256 under the 32 bytes the secret's hex encodes,
      lower-case hex, GET and HEAD, the 15-minute cap, the 30 seconds after expiry, the 2-5 minutes
      advised, key ids and rotation;
    - a step-by-step example; the test vector (the all-zero key, `k1`, `/invoices/2026/a.pdf`,
      `exp` `1767225600`, the signed string and the `sig`); the test parses the vector from the page
      and checks it with `signLink` and `verifyLink`;
    - a shell signer with `openssl` and a Node.js signer, each under 15 lines, using placeholder
      values; the shell one run by the test with the vector where `openssl` exists;
    - why: no secret in the URL, nothing to configure in Caddy, the server's cap.
  - **Verify:** `pnpm lint && pnpm --filter @opscrew/server-agent exec vitest run src/verifier/guide-vector.test.ts && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

- [ ] T7629 [P] [US4] [US5] Backups and drills in the snapshots guide
  - **Owns:** in `docs/guide/snapshots.md`, the storage server's rows in "What a snapshot holds",
    "Where its snapshots are", "What a drill proves" and "On a schedule", and a short "A storage
    server" section.
  - **Reads:** spec FR-7631-FR-7636; plan designs 12, 13; T7616's addendum.
  - **Depends:** T7617, T7618.
  - **Accept:** the part of each kind, where it is kept (on the volume), the space it needs, the
    off-site copy and its size, `restore --drill --only <part>`, the typed name
    `<app>-storage-drill`, each kind's proof, and the schedule on the storage server, with who on
    the storage server can exceed its bounds (root and the deploy user; constitution I); "parts on
    other servers aren't drilled" corrected for the storage server.
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

## Wave 7: the gate and the live pass

- [ ] T7630 (lead) Review, `/simplify`, the gate and `AGENTS.md`
  - **Accept:**
    - wave 1 reviewed and merged alone, then waves 2-6 (wave 5 alone if the lead prefers);
    - each wave reviewed by an Opus reviewer before its pull request merges; `/simplify` over the
      feature's diff;
    - `pnpm check` green, then the Docker tests (`OPSCREW_DOCKER_TESTS=1`) and the engine tests
      (`OPSCREW_IT=1`);
    - every snapshot and `revisions.txt` change explained in its pull request;
    - `AGENTS.md`'s "Where things are" gains `packages/agents/src/storage-server` and the verifier in
      `packages/server-agent` (plan, lead task L3); the plan's questions Q1-Q6 answered in plan.md (done 2026-12-10);
    - **SC-7607:** the seven Docker results from T7605's and T7607's reports recorded in plan.md's
      "Docker-proved points" table (implementers can't edit `specs/**`).
    - the dashboard told which providers have volumes once 076 ships (plan, "The lead's answers",
      Q2).

- [ ] T7631 (Live, the founder's account: it costs money) One storage server end to end
  - **Needs:** a Hetzner Cloud project and a test domain on Cloudflare; a 10 GB volume and the
    smallest 2 GB type, removed at the end. No secret, address or account id in the pull request or
    the issue.
  - **Steps:**
    1. `sftp-links`: design, provision; upload a file over SFTP from the app's server; open a link
       the guide's shell signer made; open it again after expiry (403).
    2. Grow the volume to 20 GB; the file is still served.
    3. A snapshot, an off-site copy, and `restore --drill --only <part>`.
    4. `rotate storage-links`; an old link still opens until it expires.
    5. `opscrew destroy` with both typed names; the volume is gone in Hetzner's console.
    6. Optional, the same with `s3`: an S3 client's put, get and presigned GET.
  - **Accept:** each step's result in `docs/e2e-coverage.md` ("N of M steps"); each provider task's
    "Live confirm" list recorded as passed or failed, and fixes as new tasks.
