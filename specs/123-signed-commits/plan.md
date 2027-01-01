# Implementation plan: The server deploys only commits the user signed (123)

**Draft for the lead.** "Decide" marks what is still open, with a recommendation.

## The design in short

No runner. 122's store holds the secrets. The repository holds a deploy script that OpsCrew rendered. The server
keeps a bare copy of the repository and builds from it. Wave 1 starts a release over the user's SSH login. Wave 2 adds
a small root-owned program that starts the same release from a signed tag.

## Decisions

- **D1, wave 1 first. Decide.** Recommendation: yes. It gives the whole protection against the Git host with no change
  to the safety model (research R7), and wave 2 reuses all of it. The smallest version worth shipping is 122 with
  wave 1. Wave 2 completes what the founder accepted, so leaving it for later is the founder's choice.
- **D2, a signed tag instead of a signed newest commit. Decide.** Recommendation: the tag. One mechanism answers website merges,
  bots, replays, mixed-up environments and rollbacks (research R5). It costs one command for each release.
- **D3, built on the server. Decide.** Recommendation: yes, as an exception to 102's FR-10218 for `runner: none` only, with a builder
  that has a memory limit. An image from the host's build would undo the feature (research R2).
- **D4, the script:** a new renderer wraps `serverSteps` and `dockerBuildLines` into `opscrew/runtime/release.sh` (each
  environment's own folder outside prod), with a variant for an image that is only local. It runs as `deploy`, so files keep
  their owners.
- **D5, the transport of wave 1:** `git push` over SSH to the bare repository on the server, then one command. Git sends only what is
  missing and checks the content by its ids. No new protocol.
- **D6, the program of wave 2:** one fixed shell script in `/usr/local/sbin`, its SHA-256 in the plan, a systemd timer, and
  `/etc/opscrew/releases/<app>/` (root, 0700) with the allowed signers, the read key, the pinned host key, the
  deployment id and the last number. It fetches and verifies as root and runs the script as `deploy`.
- **D7, strict Git:** its own configuration only; `gpg.minTrustLevel=fully`; the GPG and X.509 programs set to `false`; object
  checks on fetch; no hooks, no submodules; at most the ten highest numbers looked at, so a flood of tags costs little.
- **D8, a new deployment id** when a server is rebuilt or moved. So old tags can't be replayed on it, and its numbers start
  again.
- **D9, results stay with the user.** No write key for the Git host on the server. `status` and the command itself report.
- **D10, the pipeline file is removed** by pull request. A leftover does no harm: no runner takes its job, and no secret is
  there.

## Settled points of the issue

| Point | Answer |
|---|---|
| Does the server fetch and check itself? | Yes, and no runner may be there (research R1) |
| What is signed? | A tag naming the commit, the environment and a number. No digest, since the server builds |
| Website merges, bots, updates | The user signs a tag on top; their commits need no signature |
| Rollbacks | A new signed tag on the older commit, with a higher number |
| A lost server | Takes its read key, its number and its images; all are made again. Data: snapshots, as today |

## Order of work

1. 122.
2. The rendered script with a local image, tested against today's deploy in containers on Linux.
3. Wave 1: the build's limit, `release`, `rollback`, the move off the runner, the refusals.
4. The amendment, once the founder approves it. Then wave 2 with an ADR, and a review of its own by someone who tries to break it.

## Shared files

`packages/plan-schema`: `runner: none`, and for wave 2 a list of signing keys. `packages/contracts`: read-only deploy
keys in `GitPlatformClient`. No dependency; `git` and the SSH client come from the distribution.

## Constitution check

- **I:** each release of wave 1 is approved by hash and applied over SSH. Wave 2's program acts without OpsCrew's approval for
  each release, so it needs the amendment.
- **II:** the script and the plan are in the repository. Without OpsCrew the user still has `git tag -s`.
- **IV:** secrets go from the store to files and build mounts, never to the host.
- **X:** wave 2 is the only new long-lived program.

## Risks, the largest first

1. **Small servers can't build.** Nobody has measured it. Measure before D3 is final; if common apps don't fit, builds on
   the user's computer move into the first version.
2. **Commands that rely on a pipeline** (research R3). One that is missed would fail halfway. A test lists every caller.
3. **Something else as `deploy`.** FR-12302's check has to find each way in, the user's own runners included, which it can
   only find by looking for known services.
4. **A move from a host that was hostile already** can't be detected. The guide has to say: use a new server.
