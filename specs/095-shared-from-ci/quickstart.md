# Quickstart: checking 095

## Automated (on the Windows worker, never on the VPS)

- `pnpm turbo run typecheck test --filter=@opscrew/agents --filter=@opscrew/connector-ssh-host
  --filter=@opscrew/cli --filter=@opscrew/core --filter=@opscrew/contracts`
- The two-folder test (`packages/agents/src/shares/from-ci.test.ts`) runs the six steps of plan D1
  in two project folders with separate OpsCrew homes, against the fake server. It passes when:
  - both apps end recorded on the fake server and the first app's ports include the second game's
    (SC-1, FR-9509);
  - the facts, the request and every report hold none of the fixture's secrets (SC-2);
  - a fake file system that fails any read of the first app's key outside its project never fails
    (SC-3);
  - an apply with another hash, or after the request changed, leaves the fake server untouched
    (SC-4).
- Every existing shares, interview, design, provision and destroy test passes unchanged (SC-5).

## Live (the founder's, costs money)

1. Provision a small app on a new server from a terminal (repository A).
2. `npx opscrew shares export --out ~/facts.json` in A.
3. In repository B: `npx opscrew interview`, answer the server question with `~/facts.json`; then
   `npx opscrew shares request --out ~/request.json`.
4. In A: `npx opscrew shares join --request ~/request.json`; check the summary names B's repository
   and key fingerprint; approve.
5. In B: `npx opscrew design`, `adapt`, `provision`; check the site answers.
6. In A: `npx opscrew design` and `provision`; check nothing of B changed.
7. In B: `npx opscrew destroy`; check B's key line is gone from the deploy user's `authorized_keys`.
8. Delete both facts and request files.
