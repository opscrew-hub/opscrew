# Implementation plan: Deploy secrets that stay on the app's own server (122)

**Decided by the lead on 2027-01-01, as recommended** ([tasks.md](tasks.md)). "Decide" below marks what was open.

## One design with 123

122 and 123 share one store and one way to read it. They stay two features with two issues, because each can be
turned on by itself, and only 123 may change the constitution. 122 is built first, since a server that deploys
without a pipeline needs its secrets there. **Decide:** ship 122 before 123 is ready? Recommendation: merge it first, and
release it alone only with the text of "What it stops, and what it doesn't" in front of the user.

## Decisions

- **D1, the store:** `/srv/apps/<app>/.deploy-secrets/`, 0700, one 0600 file per secret, named as the unprefixed secret, and a
  `version` file with the random id, the time and the names. A new set is written beside it and renamed into place.
  Owner `deploy`, like `app.env`: making it root's would look safer than it is (research R2).
- **D2, one source switch:** where a renderer writes `${{ secrets.X }}` into a step or calls `readVar`, it asks one
  function for the value's source. With `server` that is a prelude which checks the store against the names the
  plan needs, then fills the same shell variables. The writes after it stay as they are.
- **D3, the write:** a new host plan step, `deploy-secrets`, run as `deploy`, so it also works on servers OpsCrew created,
  which have no root login.
- **D4, one seam for writers:** `setSecretAt` and both `set…DeploySecrets` get a place of kind `server`. Callers keep calling
  them. The local date record (`secret-dates`) keeps the store's version id for the two-computer guard.
- **D5, encrypted data is refused.** The key may not be on the server's disk. The combination could later mean "only
  `opscrew unlock` opens the data"; nobody has asked for it.
- **D6, secret build values are refused** while the build runs at the host. 123's build on the server lifts this.
  Values that aren't secret stay at the host (research R7).
- **D7, removal waits for proof:** a deploy that read the store writes its version id to a marker. Only then does
  `provision` offer to delete the host's copies. `setDeploySecrets` deletes stale names at once today, which
  would break the old pipeline until the pull request is merged.
- **D8, agent tokens in one new local file** (0600, in the recovery copy), as OpsCrew doesn't keep them today.
- **D9, rotation advice:** after the removal OpsCrew lists what `opscrew rotate` can replace and what the user must replace at
  its own provider. It doesn't rotate by itself.

## Smaller alternative

Write `app.env` and the other files directly and let the job skip them. Rejected: a values change would reach the files before
a deploy, so a container restart would take half of it, and the rollback's kept values would be wrong.

## Order of work

1. Plan schema, refusals, and the store's host plan step.
2. The readers: GitHub, Forgejo and Gitea together, then GitLab.
3. The writers, the two-computer guard and the agent tokens.
4. The move over and back, `status`, `verify`, `drift`, the guide.

## Shared files

`packages/plan-schema`: one new value of `environment.secrets`. No contract change and no dependency.

## Constitution check

- **I:** each write is a host plan approved by its hash. No standing approval. The data key's rule is kept by refusing (D5).
- **IV:** values on standard input only, registered with the redactor, never in a plan. The plan shows no digest of a
  value, since a short value can be guessed from one.
- **X:** no new dependency, no new service.

## Risks

- The list of secrets in research R3 has to be complete. The test for SC-12201 reads the rendered text, not the list.
- A native game's agent step unsets its variables before use (`game-agent.ts`), so its prelude needs its own test.
