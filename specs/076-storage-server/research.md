# 076 research: a storage server of its own for an app's private files

Read 2026-12-10 from official sources only, with few fetches:
- Caddy docs: `https://caddyserver.com/docs/caddyfile/directives/forward_auth`, `.../reverse_proxy`,
  `.../file_server`, `https://caddyserver.com/docs/caddyfile/matchers`; the repositories of the
  GitHub organisation `github.com/caddyserver` (listed with `gh api orgs/caddyserver/repos`).
- OpenSSH: `https://man.openbsd.org/sshd_config`, `https://man.openbsd.org/sftp-server`.
- Garage: `https://garagehq.deuxfleurs.fr/documentation/quick-start/`,
  `.../reference-manual/configuration/`, `.../reference-manual/admin-api/`,
  `.../cookbook/reverse-proxy/`, `.../cookbook/real-world/`.
- MinIO: `https://github.com/minio/minio` (its README, releases and commits, read with `gh api`).
- RFC 2104 `https://www.rfc-editor.org/rfc/rfc2104`; Cloudflare's `is_timed_hmac_valid_v0`,
  `https://developers.cloudflare.com/ruleset-engine/rules-language/functions/`; AWS's presigned-URL
  query authentication, `https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html`
  (comparison only); Node's `crypto.timingSafeEqual`,
  `https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptotimingsafeequala-b`.

Nothing was run: no Caddy, sshd or Garage was started, so every behaviour below is from the docs
and is marked where a test must still prove it. No secret, address or account appears here.

OpsCrew today (read in the repository):
- **An extra server** (`servers[]`, `packages/plan-schema/src/plan.ts`) exists only to hold
  `services[].server`; its module is rendered with `web = false` ("no web traffic, only its
  services on the private network", `packages/iac-templates/src/infra/servers.ts`); it has no
  edge (`/srv/edge`), no DNS record and no site. A user-owned one is `provider: own, mode:
  vps-compose` and gets a host plan.
- **Garage** is a catalog service (`packages/iac-templates/src/catalog/entries.ts`, `GARAGE`):
  image pinned at 2.4, one node, `replication_factor = 1`, started with `--single-node
  --default-bucket` (or `--default-access-key`), a key made from the env, rotation by renaming the
  key (`GARAGE_KEY`); it is placeable on an extra server (`catalog/placement.test.ts`); its
  `AWS_*` variables are the conventional app values.
- **The edge** is the stock Caddy image pinned by digest (`packages/iac-templates/src/pins.ts`,
  `IMAGES.caddy`, 2.11.7-alpine), 64 MB, with per-app site files and a two-token rotation pattern
  for a shared secret (`edge/origin-token.ts`: a file of one or two lines).
- **The server agent** (`packages/server-agent`) is one esbuild bundle of Node's built-ins
  (`agent.mjs`, target node24), run in a container on the pinned `node:24-alpine` image
  (`IMAGES.nodeAlpine`); ADR 0036.
- **Snapshots** (feature 024, `docs/guide/snapshots.md`): per-kind files in `.snapshots` where the
  data is (also on another server for a database placed there), age-encrypted off-site copies
  (`snapshots.offsite`), restore drills (ADR 0034). On a split plan "parts on other servers aren't
  drilled". A whole-server snapshot excludes attached volumes.
- **Volumes:** OpsCrew creates no provider volume today (no volume resource in `iac-templates`;
  the Hetzner connector only lists them).

---

## R1. Caddy checks a signed link through `forward_auth` to a small verifier

- **Decision:** the storage server's Caddy site is one route: `forward_auth <verifier>:<port> {
  uri /verify; header_up X-Forwarded-Method {method}; header_up X-Forwarded-Uri {uri} }` followed
  by `file_server` on the storage folder (a read-only mount). The verifier is a small OpsCrew
  service in the edge's Compose project on an internal network; it publishes no port. It answers
  204 for a valid link and 403 otherwise.
- **Facts (sources):**
  - `forward_auth` "makes a `GET` request to the configured upstream with the `uri` rewritten";
    the original method and URI are forwarded with `header_up X-Forwarded-Method {method}` and
    `header_up X-Forwarded-Uri {uri}`; success is any 2xx status; any other status is copied back
    to the client. (forward_auth doc.)
  - The doc says nothing about an unreachable auth upstream. `forward_auth` is built on
    `reverse_proxy`, whose page lists `dial_timeout 3s`, no `response_header_timeout` and retries
    off by default, and does not state the status of a failed dial. Either way no 2xx comes back,
    so the file is not served: it fails closed. **Which error status** a dead verifier gives is
    not in the docs; a test pins it.
  - Latency: one extra request on the server's internal network per file. The docs give no
    number; none is claimed.
  - What the verifier receives: method GET (always; the real method is in `X-Forwarded-Method`),
    the URI (path and query, in `X-Forwarded-Uri`) and the `Host`. Whether Caddy sends the
    request's other headers to the auth upstream is not stated; the verifier needs none.
- **Reason:** it uses the stock pinned Caddy image, needs no module and is the documented way to
  let another service decide; file serving stays Caddy's own.
- **Rejected:**
  - **A Caddy module.** The official `github.com/caddyserver` organisation (26 non-archived
    repositories: caddy, forwardproxy, certmagic, cache-handler, replace-response, ntlm-transport,
    circuitbreaker, transform-encoder, the adapters and others) has none for signed or
    HMAC-checked links. A third-party module needs `xcaddy`, a custom image and a new pin, which
    counts against the stock image.
  - **The `expression` matcher (CEL).** The matchers page describes CEL over request fields and
    documents no HMAC function, so a link can't be verified in the Caddyfile. (Only that page was
    read; a function list elsewhere was not checked.)
  - **The verifier serving the file itself, Caddy only proxying.** It removes any path
    disagreement (R2) but makes OpsCrew carry a file server (ranges, conditional requests, large
    files in Node). The larger solution; R2's strict path form removes the disagreement without it.
  - **nginx `secure_link`:** ruled out by the founder (MD5 only).
- **Sources:** forward_auth, reverse_proxy and matchers docs; the Caddy organisation's repository
  list.

## R2. The signing scheme (the guide documents exactly this)

- **Decision:** HMAC-SHA256 over a fixed string, hex-encoded, in three query parameters.
  - **The link:** `https://storage.<domain>/<path>?exp=<unix seconds>&kid=<key id>&sig=<64 hex>`.
  - **The signed string,** four lines joined by LF (no trailing LF), UTF-8 bytes:
    ```
    OPSCREW-STORAGE-1
    GET
    <the raw request path exactly as in the link, starting with "/", before "?">
    <exp>
    ```
    `sig` is the lower-case hex of `HMAC-SHA256(secret[kid], that string)`. The key id only picks
    the secret and is not in the string. A link is valid for GET and HEAD (both are checked as
    `GET`); any other method is refused.
  - **Parameters:** exactly `exp`, `kid` and `sig`, each once, in any order; a repeated, missing
    or other parameter is refused. `exp` is decimal digits, Unix seconds UTC. `kid` is one to
    eight characters of `[a-z0-9]`.
  - **Expiry and skew:** valid while `now <= exp + 30` (30 seconds' skew, past the expiry only),
    and refused when `exp > now + 900` (the longest lifetime the server honours is 15 minutes
    whatever the app signed). The guide advises 2 to 5 minutes. Both numbers are OpsCrew's choice
    (the roadmap says "minutes"; no source); the server's clock is the time sync every OpsCrew
    server already runs.
  - **Constant time:** the verifier compares the 32 raw MAC bytes with `crypto.timingSafeEqual`,
    after checking the lengths are equal (it throws on unequal lengths). A `sig` that is not
    exactly 64 hex characters is refused before the comparison. (The Node page was too long for
    the fetch to reach this function; the behaviour is from the Node API as documented, not
    re-read here.)
  - **Secret:** 32 random bytes as 64 hex characters. RFC 2104 says a key shorter than the hash
    output length L (32 bytes for SHA-256) "is strongly discouraged" and a longer one adds no
    strength.
  - **Path form: one canonical shape, anything else refused,** so the verifier and Caddy agree
    without sharing code. The verifier checks the raw `X-Forwarded-Uri` path: `/` then one or more
    segments separated by single `/`; each segment is one or more of `A-Za-z0-9._~-` or `%XX`
    (upper-case hex); no segment is `.` or `..`; no `%2F`, `%5C`, `%2E` or `%00`, and no encoded
    control byte; no empty segment (no `//`); no trailing `/`. Anything else gets 403 before any
    MAC work.
    - **Why:** Caddy's `path` matcher cleans dot segments, merges multiple slashes, decodes
      percent-escapes and is case-insensitive (matchers doc); `file_server` "prevents directory
      traversal from path components, but symbolic links within the root can still allow accesses
      outside of the root" and "a site root does not carry sandbox guarantees" (file_server doc).
      With a form that has no dot segment, no double slash and no encoded separator, nothing is
      left for Caddy to clean or decode differently. The MAC covers the raw bytes, so a path
      written another way has another MAC.
    - **No `path` matcher guards the files:** one `forward_auth` + `file_server` route covers every
      path. The storage folder must hold no symlink the SFTP user made (R4 refuses symlink
      requests; the exact `-P` list is proven by a Docker test).
  - **Rotation:** the verifier reads a secrets file of one or two lines `<kid> <secret>` (the
    shape of `origin-token.caddy`'s two lines). A rotation adds the new key id first, keeps the
    old line for one maximum lifetime plus skew (930 s), then removes it; the app switches to
    the new `kid` as soon as it has the new value. A link made with the old `kid` verifies until
    it expires.
- **Comparison with prior art (not copied):**
  - AWS SigV4 query authentication: `X-Amz-Algorithm`, `-Credential`, `-Date`, `-Expires` (1 to
    604800 seconds), `-SignedHeaders`, `-Signature` (lower-case hex of an HMAC-SHA256) over a
    canonical request (method, URI-encoded path, sorted query, headers). Far larger than a file
    link needs. The page fetch returned only a stub, so these details are from AWS's API as I
    know it and are not re-read.
  - Cloudflare `is_timed_hmac_valid_v0(key, message+separator+timestamp+MAC, ttl, now, ...)`: the
    MAC is Base64 (URL-safe unpadded, 43 characters, flag `s`) over the URI and a timestamp; the
    lifetime (`ttl`) is the rule's, not the link's. Same idea (HMAC over path and time); OpsCrew
    signs an absolute `exp` so the server enforces its cap.
- **Encoding:** hex, because it needs no URL-safe variant, padding or case rule and every
  language has it. Base64url would save 21 characters; not worth a second encoding to document.
- **Rejected:** trying both secrets with no key id (a forger gets two tries per request and every
  bad link costs two MACs; an id costs a few characters); signing the host (secrets are per app);
  signing the query (the link has none); any method but GET and HEAD; MD5 or SHA-1.
- **Sources:** forward_auth, matchers and file_server docs; RFC 2104 sections 2 and 3; the
  Cloudflare and AWS pages (comparison only).

## R3. The verifier is a Node script bundled like the server agent

- **Decision:** `verifier.mjs`, one esbuild bundle of Node's built-in modules only (`node:http`,
  `node:crypto`, `node:fs`), built like `packages/server-agent` (a generator script, target
  `node24`, a test that fails when the committed bundle is stale), run on the pinned
  `node:24-alpine` image in the edge's Compose project: read-only root, `cap_drop: ALL`, no
  published port, its secrets file mounted read-only.
- **Reason:** OpsCrew already generates, tests and ships exactly one such program and already
  pins that image, so no runtime is added; the verifier's logic is unit-tested with the
  repository's own tools (TypeScript, zod, Vitest). OpsCrew's other server helpers are POSIX `sh`
  (`opscrew-acme-dns01`, the DNS updater), the wrong tool for strict parsing and HMAC.
- **Memory:** a Node process with no dependencies and one route is small, but no official figure
  exists to cite, so none is claimed: the limit is set like Caddy's (`CADDY_MEMORY_MB = 64`) and
  measured in a Docker test. On a 2 to 4 GB server, Caddy plus the verifier plus the system's
  share leave nearly all memory to the page cache that serves the files.
- **Rejected:** Go (a new toolchain and image); shell; a host-installed script (nothing else
  does it); Caddy's JSON config (cannot compute an HMAC, R1).
- **Sources:** the repository (server-agent bundle, pins).

## R4. SFTP: OpenSSH `internal-sftp`, chrooted, key-only

- **Decision:** a per-app user (`opscrew-sftp-<app>`, shell `/usr/sbin/nologin`, no password) and
  one drop-in, `/etc/ssh/sshd_config.d/20-opscrew-storage.conf`, holding only:
  ```
  Match User opscrew-sftp-<app>
      ChrootDirectory /srv/storage/<app>
      ForceCommand internal-sftp -d /files -u 0027
      AuthenticationMethods publickey
      PasswordAuthentication no
      AllowTcpForwarding no
      X11Forwarding no
      PermitTTY no
  ```
  It goes in through a new guarded host-plan step (like the `sshd` step: dead-man switch,
  `sshd -t`), approved by hash.
- **Facts (sources):**
  - `ChrootDirectory` "checks that all components of the pathname are root-owned directories
    which are not writable by group or others", unconditionally; it takes `%u`; with the
    in-process server "no additional configuration of the environment is necessary".
    (sshd_config(5).) So `/srv`, `/srv/storage` and `/srv/storage/<app>` are `root:root` 0755;
    the user writes only inside `/srv/storage/<app>/files`.
  - `ForceCommand internal-sftp` "will force the use of an in-process SFTP server that requires
    no support files when used with `ChrootDirectory`". sftp-server's `-d start_directory` is
    "useful in conjunction with the `ChrootDirectory` option", `-u umask` sets the umask of new
    files, `-R` is read-only, `-p` and `-P` allow or deny named requests. (sftp-server(8).)
  - Only a subset of keywords may follow `Match`; `AllowTcpForwarding`, `AuthenticationMethods`,
    `ChrootDirectory`, `ForceCommand`, `PasswordAuthentication`, `PermitTTY`, `X11Forwarding` and
    `AuthorizedKeysFile` are in it. (sshd_config(5).)
  - `AuthorizedKeysFile` is "an absolute path or one relative to the user's home directory";
    `StrictModes` checks the user's files and home. Keys go in a root-owned file outside the
    chroot, so the SFTP user can't change its own key. Whether a token such as `%u` is accepted in
    `AuthorizedKeysFile` was not confirmed from the page text read; a Docker test on the pattern
    of `sshd-docker.test.ts` settles it.
- **How Caddy's container reads the files:** `files` is owned by the SFTP user and a group
  `opscrew-storage` (fixed gid, created by the host plan), folders 0750 and files 0640 (which
  `-u 0027` gives new ones); Caddy's service gets `group_add: ["<gid>"]` and the folder as a
  read-only bind mount. The edge's services use `hardened()` (no-new-privileges, no capability
  drop), so Caddy could read as root anyway; the group is the least-privilege path and keeps
  working if capabilities are dropped later. An uploaded file is visible to Caddy at once.
- **Where it connects from:** the app reaches SFTP over the private network, so public port 22
  stays what it is today (admin, from `ssh_allowed_cidrs`) and a firewall rule allows the SFTP
  user's connections only from the private network. Public SFTP is not offered (Question 5).
- **Fit with host plans:** the existing sshd step never sets `AllowUsers` (its text says so), so
  a `Match User` block can't lock the SFTP user out. A user-owned server may have its own
  `AllowUsers` or `AllowGroups`: inspection already reports them (`ssh-host/src/findings.ts`),
  and the plan refuses with the line to add. A `Match` block applies to the end of its file, so
  it has a drop-in of its own after OpsCrew's `10-opscrew.conf`. That the distro's main
  `sshd_config` includes `sshd_config.d/*.conf` before any `Match` (Debian and Ubuntu do) is the
  existing sshd step's assumption; not re-verified here.
- **Rejected:** SFTP through the deploy user (full Docker access, ADR 0035 D7's warning); a
  Docker SFTP server image (a second SFTP daemon and a new pin); `rssh` and `scponly`
  (wrappers); FTP; public SFTP.
- **Sources:** sshd_config(5), sftp-server(8); ADR 0035; the repository's sshd step.

## R5. S3-compatible: Garage, one node, behind the same subdomain; not MinIO

- **Decision:** the storage server runs the catalog's Garage service (one node,
  `replication_factor = 1`, `--single-node --default-bucket`), and the edge's Caddy
  reverse-proxies `storage.<domain>` to Garage's S3 port 3900, keeping the original `Host`.
  Path-style only (`root_domain` unset). The admin API is not enabled; keys are made as OpsCrew
  makes them today (from the env at start, rotation by `garage key` commands).
- **Facts (sources):**
  - `--single-node` "instructs Garage to automatically configure a single-node cluster without
    data replication"; since 2.3.0 Garage can make a default key and bucket at start; the quick
    start's current image is `dxflrs/garage:v2.6.0` (OpsCrew pins 2.4; moving the pin is the
    routine update, not part of 076). (quick-start.)
  - `replication_factor` "can be any positive integer smaller or equal the node count"; the
    cookbook recommends at least three nodes for a cluster. One node is a documented single-node
    mode, not the recommended shape, and holds one copy: the snapshot and off-site copy (R7) are
    its redundancy. (configuration, real-world.)
  - "Path-style requests are always enabled, whether or not vhost-style is configured";
    vhost-style needs `root_domain` plus wildcard DNS and certificates for subdomains.
    (configuration, reverse-proxy cookbook.) A wildcard certificate needs DNS-01, which OpsCrew
    has only for its managed DNS (`acme/dns01.ts`), so path-style is the portable choice.
  - The admin API is v2, bearer-token authenticated, on its own port (3903 in the docs'
    examples), with scoped tokens (`CreateKey`, `AllowBucketKey`, ...); the master `admin_token`
    is "now discouraged". (admin-api.) Not needed: the catalog's start-time key serves one app.
    Left off so no admin surface is published.
  - The cookbook's Caddy example proxies `s3.<name>` and `*.s3.<name>` to port 3900 with
    `health_uri /health` on port 3903; it gives no Host-header warning. An S3 client signs the
    Host it uses, so the proxy must keep it; Caddy's page was not quoted for that default, so a
    Docker test with a real S3 client proves it.
  - Licence AGPL-3.0 (the catalog entry already says what that asks).
- **Why Garage, not MinIO** (read 2026-12-10 on `github.com/minio/minio`):
  - The repository is **archived** (last push 2026-04-24); its README opens "THIS REPOSITORY IS
    NO LONGER MAINTAINED" and points to "AIStor Free" (a "free license", standalone) and "AIStor
    Enterprise" (commercial).
  - The README says the community edition "is now distributed as source code only. We will no
    longer provide pre-compiled binary releases"; the newest release is
    `RELEASE.2025-10-15T17-29-55Z`; the latest commits are README edits (December 2025
    "maintenance mode", February 2026 "clarify state of the project").
  - The code is still AGPLv3, but nobody patches it and the project publishes no builds, so
    OpsCrew would pin an image no one maintains; AIStor is not an open-source licence.
  - Garage is maintained, already a catalog service with key rotation, snapshot and placement
    support, and idles at 6 to 7 MiB (the catalog's own measurement).
- **Rejected:** MinIO (above); SeaweedFS and Ceph (no OpsCrew support and heavier; not
  researched, a size judgement); three Garage nodes (the brief is one small server).
- **Sources:** the Garage pages above; `github.com/minio/minio` README, releases and commits.

## R6. The server: a storage-only extra server, and what the join lacks

- **Decision:** a `servers[]` entry marked as a storage server (a field on the server, not a
  service) holding the chosen kind (`sftp-links` or `s3`), never the app's own server and never
  the preview server. Design sizes it at the smallest type with at least 2 GB (the roadmap's 2 to
  4 GB) that holds Caddy and the verifier or Garage plus the system's share; the user may name a
  bigger one. A user-owned one is `target: { provider: own, ... }` as in split placement.
- **What split placement's join gives** (code and `docs/guide/split-placement.md`): the deploy
  login and key, Docker, the sshd and firewall hardening, private-network (WireGuard)
  membership, the server agent's monitoring, a cost line and memory estimate, the address in
  `.opscrew/server.json`, a hash-approved host plan for an own server, whole-server snapshots at
  created servers.
- **What it lacks for a server with no `services` but storage:**
  - **Firewall:** the module is rendered with `web = false`; this server needs `web = true`
    (80, 443, 443/udp), which the module already supports for the app's web copies (`isWebCopy`);
    an own server needs ufw's `WEB_RULES`.
  - **Edge:** an extra server has no `/srv/edge`, Caddy or `kamal-proxy`. The Caddy renderer
    (`edge/index.ts`, `caddyEdge`) is app-bound (it depends on `kamal-proxy`), so the storage
    server needs a Caddy-only edge with one site file: new template work, not a flag.
  - **DNS:** `storage.<domain>` has no record (extra servers have none): A and AAAA at the
    storage server's address, and the CAA records OpsCrew adds for DNS-only names, planned with
    the app's DNS.
  - **TLS:** DNS-only, Caddy's own ACME (Let's Encrypt, ZeroSSL fallback), as
    `docs/guide/tls-and-caa.md` says for DNS-only Caddy hostnames; it needs 80 and 443 open to
    the internet. A Cloudflare-proxied name would need the origin-certificate path (feature 014).
    Decision: DNS-only in 076; proxied is a later extension.
  - **Checks:** placement, destroy and design guards must accept a server with storage and no
    services (today such a server may look unused).
- **The volume** (Question 1): OpsCrew creates no provider volumes. Decision for 076, unless the
  founder says otherwise: the data is a directory, `/srv/storage`, on the server's own disk
  (design picks the type for the disk size and shows it), or on a user-owned server any
  directory or mount the user names, checked for existence, free space and, when they say it is
  one, being a mount point. A provider's attached volume at created servers is a per-provider
  resource plus token scope and is not built in 076.
- **Rejected:** storage on the app's server (the roadmap: never the production server);
  Portainer or localhost targets (split placement refuses them); a new volume resource now.
- **Sources:** the repository files named above.

## R7. Backups and drills

### Snapshots, on the server and off it (024's mechanism)
- **Decision:** a storage server gets one snapshot kind per storage kind, in `.snapshots` on that
  server (the precedent: a database on another server keeps its snapshots there, and the
  snapshot "names where each part is").
  - **SFTP and links:** the `files` folder as one archive taken live, like the app's kept folder
    (`files.tar`) or a named volume (`volumes/<name>.tar.gz`), plus a manifest (file count, total
    size, a SHA-256 over the sorted list of path, size and file hash) in the snapshot's
    metadata. The signing secrets file is not in it; the values live on this computer (R8).
  - **S3 (Garage):** the existing "every other service with data" kind: the service stops, its
    files are copied, it starts again. Reads fail meanwhile; the guide says so.
  - **Off-site copy:** the same age-encrypted upload to the user's bucket or SFTP folder, with
    their retention. It fits unchanged for any size, but each snapshot is a full copy (024 has no
    increments), so a large volume means large uploads and a large bucket bill. Design shows the
    volume's size times the copies kept, and warns (Question 3).
  - **What doesn't fit:** a provider's whole-server snapshot excludes attached volumes and is not
    this volume's backup (docs); a snapshot kept on the disk of its data doubles the disk use,
    so the disk guard (`provision/disk-guard.ts`) must count it before a snapshot and a drill.
- **Rejected:** rsync or rclone mirrors (new tools and a standing credential); incremental
  snapshots (a new mechanism).

### The restore drill (ADR 0034)
- **Decision:** the drill runs on the storage server (D1), by hand through a host plan approved by
  hash with `allowDestroy` and the typed name `<app>-storage-drill` (D4), and weekly by default
  under the same standing-approval bounds (D5: only its own names, only the latest snapshot, no
  outside network, removes what it made, the lock, disk and memory checks, a 30-minute limit),
  recorded and shown as every drill is (D6).
  - **SFTP and links:** the archive is extracted into a throwaway folder; the proof is that it is
    intact and its manifest matches (every path, size and hash), then a Caddy and verifier pair on
    an `internal: true` network with no published port serves one file by a link signed with a
    throwaway secret and the response's hash is compared. No hostname, DNS, certificate or SFTP
    user.
  - **S3:** a throwaway Garage on an internal network from the copied files; the proof is that it
    starts, lists the bucket with the manifest's object count and reads one object back with the
    right hash. The copy holds production's key (ADR 0034 notes this for stopped services); it is
    reached only from inside the drill.
  - **What changes for a volume-only server with no app:** D3's proof is "the app starts on the
    restored data and passes its own health check", and there is no app, so D3 gets a new row
    ("a storage server: the files restore intact and one is served or read from the copy"), and
    D4's typed name changes. That is an addendum to ADR 0034, not a new standing approval: the
    bounds are the same. The drill machinery today runs on the app's server; it must open the
    extra server's own session (`connectExtraServer` exists for own servers) and the scheduled
    check (017) must read that server's drill record.
- **Rejected:** restoring over the live folder (D1); drilling on the app's server (the data is on
  the other); proving only an archive checksum (it doesn't show the served files are the restored
  ones).
- **Sources:** ADR 0034; `docs/guide/snapshots.md`; the repository's snapshot code.

## R8. The values the app gets

- **Decision:** the S3 kind uses the conventional names the catalog already gives (`AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_ENDPOINT_URL_S3`, and the bucket under the variables
  the app reads, as `docs/guide/object-storage.md` does), with the endpoint
  `https://storage.<domain>`, or the private address from the app's server. The links kind uses
  plain `STORAGE_` names (the `OPSCREW_` prefix is for OpsCrew's own machine-facing values, such
  as `OPSCREW_OFFSITE_ACCESS_KEY_ID`):
  - `STORAGE_URL`: `https://storage.<domain>`.
  - `STORAGE_SIGNING_KEY_ID` and `STORAGE_SIGNING_SECRET` (a secret value of 64 hex characters).
  - `STORAGE_SFTP_HOST` (the private address), `STORAGE_SFTP_PORT`, `STORAGE_SFTP_USER`,
    `STORAGE_SFTP_PRIVATE_KEY` (a secret value; the pair is made on this computer and the server
    holds only the public half) and `STORAGE_SFTP_HOST_KEY` (the pinned host key's fingerprint,
    as the other connectors pin theirs).
- **Secrets:** generated on this computer and kept with OpsCrew's generated values; never in a
  prompt, log, audit entry, repository file, plan, Compose file or Caddyfile. The verifier's
  secrets file is written on the server at deploy, root-owned, mode 0600 (the `origin-token`
  pattern). `opscrew rotate` writes the new `kid` and secret, gives the app the new values and
  removes the old line after 930 s (R2); the SFTP key adds the new public key, then removes the
  old; Garage's key reuses `GARAGE_KEY`.
- **Rejected:** one shared name set for both kinds; a secret-shaped literal in the guide's
  examples (they use a placeholder).
- **Sources:** the repository (`catalog/entries.ts`, `provision/storage.ts`,
  `edge/origin-token.ts`, `docs/guide/object-storage.md`).

---

## Open points and the lead's decisions (2026-12-10)

1. **The volume: attached volumes** (the founder, 2026-12-10). 076 creates a provider volume
   (attached block storage) for each storage server it creates, so the storage can grow without
   changing the server. This replaces R6's own-disk proposal for created servers. On a server the
   user owns, the data stays in any folder or mount the user names. Each provider's volume
   resource, attachment, token scope, sizes and prices are R9 (to be written).
2. **One kind per storage server** (lead). Both kinds want the root of `storage.<domain>`, and
   one kind per server keeps the edge, the snapshot and the drill to one shape each. The plan
   chooses the kind. An app that wants both gets two storage servers in a later feature, if asked.
3. **No size threshold for the off-site copy** (lead). Design shows the volume's size times the
   copies kept, with its cost, in the plan the user approves by hash. That approval is the yes,
   so no second question is added.
4. **Link lifetime: at most 15 minutes, 30 seconds of skew** (lead). The verifier refuses
   anything longer. The guide advises 2–5 minutes, and the app chooses within the cap.
5. **SFTP only over the private network in 076** (lead). Reaching it from the user's devices over
   the device VPN is a later extension, if asked.
6. **Proved by Docker tests in the tasks** (lead), not settled from the docs:
   - the status Caddy gives when the verifier is down;
   - whether `forward_auth` sends the request's other headers;
   - a token such as `%u` in `AuthorizedKeysFile`;
   - Caddy keeping `Host` for Garage;
   - the sftp-server `-P` list that stops symlinks;
   - the verifier's real memory;
   - an S3 client's reads through the Caddy path.
7. **Two citations need a re-read** when the spec is written: the AWS SigV4 page, which fetched
   as a stub, and Node's `timingSafeEqual` entry. Both are for comparison and behaviour already
   relied on elsewhere, and neither changes a decision.
