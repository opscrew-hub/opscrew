# Implementation plan: The crash-loop rollback for an app on several servers (115)

## Decisions (lead, 2026-12-27)

- **D1, the same program on the main server, extended.** It gets no new credential and no new server. When that server
  is down, nothing rolls back; the guide says so.
- **D2, copies are asked over the key that starts and stops them.** Their command gets one more verb, `rollback`, that
  takes no release from the caller beyond a digest to compare: it switches only to the previous release its
  own server recorded, and only when the digest is the same.
- **D3, what a copy keeps:** each deploy leaves the previous digest, its image and the switch script on every copy, as it
  does on the main server. Research didn't check whether it does so today; T11501 starts with that.
- **D4, settings:** the release's record holds a hash of the settings files. When it differs between the two
  releases, the rollback isn't safe, because the old release could start with a password that no longer
  works. It stops and alerts. The hash is of the whole file and is never printed.
- **D5, out of the load:** with OpsCrew's own balancer through the list of active copies, with a provider's through
  112's gate. The main server's own copy can't be left out of the first kind's list today, so it is switched in
  place, first.
- **D6, no resume.** After a failure a person decides. `opscrew rollback` and a new deploy both work from there.

## Constitution check

- **I:** one rollback per release, stop and alert when the database's state isn't known: both are in Principle I
  already. The amendment of ADR 0042 widens it to several servers, approved by the founder on 2026-12-27.

## Shared files

None beyond 112's. `scaling.crashLoopRollback` keeps its fields.
