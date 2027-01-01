# Specification: The server deploys only commits the user signed (123)

**Feature:** `123` · **Target release:** 0.2.19 · **Issue:** [#765](https://github.com/opscrew-hub/opscrew/issues/765) ·
**Facts:** [research.md](research.md) · **Needs:** [122](../122-server-secrets/spec.md) ·
**Safety model:** [constitution-proposal.md](constitution-proposal.md), for wave 2 only

## Goal

Whoever controls the Git host, or can push to it, can neither run code on the server nor read the app's
secrets. The server runs no job of the host. It takes a version only from the user.

## Functional requirements

### Wave 1: no runner, releases from the user's computer

- **FR-12301 (the setting):** `environment.runner: none`. It needs `secrets: server`. No pipeline deploys, and
  OpsCrew removes the one it wrote.
- **FR-12302 (nothing of the host's on the server):** the host plan removes this app's runner. Provision refuses while another
  app's runner is on that server, or while the host holds a login to it, the recovery copy's key or, as far as OpsCrew can
  see by name, a cloud token. A deploy key that the host had, or could open, is rotated in the same move. Until all that is
  done, OpsCrew says that the protection isn't on yet.
- **FR-12303 (`opscrew release`):** shows the commit, every commit since the running one with its author, the changed files, and
  apart from them changes to `opscrew/`, the Dockerfile and lockfiles, all from the local repository and never from
  the host's website. After an approval bound to the commit, the environment and the script's hash, it sends the
  commit over SSH and follows the deploy.
- **FR-12304 (built where the host can't reach):** from that commit's files, never from the working folder, while the running
  version stays.
  - **On the server,** within a memory limit, when at least 2 GB stays free for the build beside 512 MB for the server.
    `--build-memory <MB>` asks for less or more. Secret build values come from the store.
  - **On the user's computer,** with its Docker, when the server has less, or with `--build computer`. The image goes to the server
    over the same SSH login. Secret build values are this computer's.
  - What is shown for the approval says where the image is built and why. Too little memory or disk on the server, and no Docker on
    the computer, stops before the build and names both sizes.
- **FR-12305 (one release at a time):** the same script, checks, holds and automatic rollback as today. A failure leaves the
  running version.
- **FR-12306 (rollback):** `opscrew rollback` releases an earlier commit, from the kept image when it is still there.
- **FR-12307 (the other commands):** `values set --redeploy` and `rotate` release the running commit again where they start a
  pipeline today. What can't yet is refused by name before it changes anything.
- **FR-12308 (results):** `status` shows the running commit, when and how it was released, and the last failure. The Git host
  shows nothing, and the guide says so.

### Wave 2: signed releases that the server picks up

- **FR-12309 (keys):** the plan lists the public signing keys, each with a name. A host plan approved by hash installs them, and
  only such a plan changes them. OpsCrew never sees or stores a private signing key.
- **FR-12310 (what is signed):** an annotated Git tag, `opscrew/<app>/<env>/<number>`, on the commit to deploy. Its signed text
  holds the deployment's random id, the number, `deploy` or `rollback`, and an expiry (24 hours by default).
- **FR-12311 (the check):** a program on the server, root's and outside the app's folder, looks every minute with a read-only key. It
  deploys a tag only when all of this holds: signed by an installed key; the name inside equals the tag's name; it points to a
  commit; this deployment's id; a number higher than the last one tried; not expired. Nothing of a commit runs before that.
- **FR-12312 (refusals):** a refused tag changes nothing, and `status` shows the reason and, when known, the key. The number is
  written down before an attempt, so no tag is tried twice.
- **FR-12313 (`opscrew release --sign`):** shows FR-12303's list, makes the tag with the user's own Git signing key and pushes it. It
  follows the deploy when the computer can reach the server. Commits by others, bots and the website need no
  signature of their own: the tag is the user's word for the whole version.
- **FR-12314 (setting up):** OpsCrew finds the key Git signs with, or explains how to make one, and recommends a key that
  needs a touch. A test signature is checked before the plan is offered.
- **FR-12315 (lost or stolen key):** a new host plan over SSH replaces it at once. Running versions stay. A stolen key's tags stop
  working with that plan. With the server's login lost too, the recovery copy brings it back.
- **FR-12316 (the read key):** made on the server and never leaves it, added read-only to this one repository, and removed with
  the setting. The Git host's SSH host key is pinned in the plan.

## First version's limits, each refused with the reason

One server with one app on it; Docker apps with a Dockerfile; GitHub, GitLab, Forgejo and Gitea for wave 2. Not yet:
extra servers, shared servers, previews, promotion, encrypted data, encrypted repository files, native games, Swarm,
Portainer, Buildpacks and Railpack.

## Out of scope

- Several signatures for one release. Checking who wrote each commit. Writing results to the Git host: the
  server would need a key that can write there.
- Builds on another machine of the user's.

## Success criteria

- **SC-12301:** with a hostile Git host in a test (changed pipeline, moved branch, renamed, replayed, unsigned or wrongly
  signed tags), nothing new runs on the server, and the running version stays.
- **SC-12302:** after the move, the server has no runner, and no key of `deploy` that the host ever held.
- **SC-12303:** deploy, failed deploy, rollback, values change and key replacement work with the Git host switched off in wave
  1, and with a read-only one in wave 2.
- **SC-12304:** plans without the setting render as before.
