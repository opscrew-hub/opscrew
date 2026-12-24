# Feature 105: An app whose server is lost for good

**Status**: planned for 0.2.18. **Issue**: [#544](https://github.com/opscrew-hub/opscrew/issues/544).
**Input**: found while building T10022 of feature 100. A standby exists for the day the app's server
is lost, and today that day ends in a dead end: `opscrew db promote` saves the database, and nothing
brings the app back.

## User stories

**US1 (P1): the app's server is gone, its database was promoted.** The user runs one command, names
where the app goes, and approves what is lost. The app runs on a new server with the promoted
database, which OpsCrew never writes to on the way.

**US2 (P1): the server is gone, and an off-server copy exists.** The same command puts the copy's
data on the new server before the app starts there for the first time.

**US3 (P1): neither exists.** The command says so plainly, names each database and folder that is
lost, and starts them empty only when the user names each one.

**US4 (P2): an extra server is gone.** Today every deploy fails because of it. One approved command
takes it out, and deploys work again.

**US5 (P2): the server is lost after a Cloudflare move's switch.** Today the two commands wait for
each other for ever. There is a way through.

**US6 (P2): the old server dies during an ordinary move.** After the switch, the move finishes without
it. Before the data was copied, the move can be aborted without it, and the user starts again with
`--server-lost app`.

## Requirements

- **FR-10501** OpsCrew asks whether the server is really gone, and refuses when anything answers: the
  provider's list, SSH with the recorded host key, Portainer's API, or the app at its old address. It
  asks again right before it creates anything.
- **FR-10502** Before anything is created, one approval, bound to its hash and with a typed name,
  shows what was asked, where each piece of data comes from, what is lost and since when, each
  missing secret, the image that starts, the price, and that there is no way back.
- **FR-10503** Nothing starts empty unless the user named it. The app never starts on part of a
  restore.
- **FR-10504** A promoted database is never restored over, emptied or written to by the move.
- **FR-10505** After the check, no step needs the lost server.
- **FR-10506** A second run after a failure at any step goes on or starts that step again. `--abort`
  works until the new server exists, and refuses afterwards with the reason.
- **FR-10507** If the old server comes back, it serves no visitor and can't write to the new
  database. The user is told what it can still do, how to stop that, and which keys to rotate.
- **FR-10508** `opscrew provision` never creates the app's server again by itself when it held data.
- **FR-10509** Each case that isn't covered is refused before anything changes, with the reason and
  what to do by hand.
- **FR-10510** No step of an ordinary move that is left once its old server is dead needs that server:
  `--finish` after the switch, the rest of the move after the data's copy, `--abort` before it.
- **FR-10511** When OpsCrew can't tell whose machine is at the old address, the user can say that it
  isn't the old server, with its own typed name. An answer with the recorded host key, or from the
  app itself, still refuses.

## Success criteria

- **SC-10501** In the tests, the old side's fake throws on every call after the check, and US1 to US6
  still finish.
- **SC-10502** A test for each row of the plan's table of failures runs the command again.
- **SC-10503** The rendered infrastructure for a lost server passes `tofu validate` for every
  provider in the registry.
- **SC-10504** The live test's steps are in `docs/e2e-coverage.md`. Nothing here was tried on real
  servers.
