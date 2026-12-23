# Specification: The agents' clock, and a backup that rotation keeps (101)

**Feature:** `101` · **Issue:** [#503](https://github.com/opscrew-hub/opscrew/issues/503)
· **Amends:** [ADR 0043](../../docs/adr/0043-game-server-standing-approval.md)

## Goal

A client that watches a game after an update can tell from the server's own clock whether the game
has run steadily, and the world backup taken before that update is still there while it decides.

## Decision (the lead, 2026-12-23)

A pinned backup counts within the approved `backupLimits.maxCount`. Pruning then picks another copy
to remove, and never keeps more copies than approved. So no bound loosens, disk use has the same
ceiling as today, and no new action or approval is needed.

## Functional requirements

### The clock (part 1)

- **FR-10101:** the server agent's `status` message carries `at`, the agent's clock when it sends
  the message, as RFC 3339 in UTC.
- **FR-10102:** both game agents' `status` result carries `at`, and `startedAt` when the runtime
  knows it: the container's start for Docker, the game process's own start for native LinuxGSM.
  When it is unknown or the game isn't running, `startedAt` is left out, never guessed.
- **FR-10103:** the fields are optional in every schema, so older readers and agents keep working.
- **FR-10112 (a native game that ended by itself):** when the game's unit is still up but none of its
  processes is left, the native agent's `status` stays `exited` and also carries
  `endedByItself: true`. After a stop through the agent or the unit, the unit is down and the field
  is absent. It means that nobody stopped the unit, not that the game crashed: a quit typed in the
  game's own console looks the same. The guide says so, and that `failed` means the unit's last
  start or stop command failed, which stays until the next start that succeeds.

### The pin (part 2)

- **FR-10104 (setting it):** `world-backup` and `game-update` accept an optional `pinSeconds`, from
  60 to 86400. The backup that request takes is pinned until then, by the agent's clock, and the
  reply carries `pinnedUntil`.
- **FR-10105 (one pin):** an agent holds at most one pin. A new one replaces it only once its own
  backup has succeeded; the older backup then rotates as usual.
- **FR-10106 (within the count):** pruning removes the oldest unpinned copies until `maxCount`
  remain, the pinned one included. A pin is refused before anything runs when `maxCount` is below 2,
  with a message that says so. The newest backup is never the one pruned.
- **FR-10107 (releasing it):** `world-backup` with `releasePin: <backupId>` and no other option
  takes no backup and drops that pin. Releasing one that isn't pinned succeeds and says so. An
  expired pin counts as released.
- **FR-10108 (the record):** the pin is kept beside the backups, written atomically, and survives an
  agent restart. An unreadable or invalid record, a symlink, or one that names a missing backup or
  an end more than 86400 seconds ahead, is no pin.
- **FR-10109 (audit):** setting, replacing and releasing a pin are in the agent's action log.
- **FR-10110 (hello):** an agent whose bounds allow it announces `backupPin` with its longest time,
  only when `maxCount` is at least 2, so a client can tell it from an older agent.
- **FR-10111 (unchanged):** a request without these options behaves exactly as today.

## Out of scope

Restoring a backup from an agent (ADR 0043 keeps that a separate approval), pinning a backup that
already exists, and more than one pin.

## Success criteria

- **SC-10101:** with `maxCount: 2`, a pinned backup survives any number of later backups, and no
  more than two copies ever remain after pruning.
- **SC-10102:** after its end or its release, the same backup rotates away.
- **SC-10103:** the Docker and native agents pass the same table of pin cases.
