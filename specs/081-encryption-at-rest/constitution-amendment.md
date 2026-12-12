# 081: the proposed constitution amendment and `AGENTS.md` sentence

**Status**: proposed by the lead (2026-12-12), waiting on the founder's confirmation on the `[081]`
issue (`needs-founder`). Once confirmed, the lead lands both in one commit (task T8101), with ADR
0044 marked Accepted. Modelled on how feature 058 (constitution 1.13.0, ADR 0042) and #162
(constitution 1.14.0, ADR 0043) were added.

## Constitution, Principle I

**Version:** 1.14.1 → **1.15.0** (MINOR: Principle I materially expanded). Last Amended: the day it
lands.

**Where:** a new bullet after the game-server agent's bullet ("A project owner MAY approve a
standing game-server action agent …") and before the purchases bullet.

**The exact text:**

```markdown
- A project owner MAY approve a scheduled unlock of one app and environment's encrypted data by the
  hash of the host plan that installs it (ADR 0044). After the server restarts, the scheduled check
  and the deploy run MAY send that environment's data key over SSH, on standard input only, to the
  unlock script that plan installed. The script MAY only open that app's own encrypted volume with
  the key it is given, mount it at its fixed mount point, start that app's own containers, and
  record each attempt on the server with no key in it. The server MUST enforce this itself: the
  check's unlock key runs only that script for that app (an SSH forced command), root is granted
  for only that script and that app, and the script reads its volume from a root-owned file the
  plan wrote. The installing plan MUST name every bound, including the volume, the mount point, the
  script's hash and the key's identifier. Formatting, adding or removing a key slot, resizing,
  moving data in or out and changing any bound stay outside this approval and require a
  hash-approved plan; removing the encryption also requires the destructive approval above. The
  key MUST never be written to the server's disk, a plan, a log, the audit log, IaC state or a
  generated file, and it is kept only in the user's encrypted secrets and that environment's own CI
  secrets. The plan, design summary and guide MUST say plainly that after a restart the data stays
  locked until one of these unlocks or the owner's own unlock opens it, and that whoever controls
  the repository's workflows or that environment's CI secrets, or has root on the running server,
  can read the data.
```

**Why this wording:** it follows the game-server bullet's shape (who approves, what the program MAY
do, how the target enforces it, what stays outside, the disclosure). It names both CI callers, since
the deploy's unlock also happens without a fresh approval (ADR 0044 D4). It keeps the earlier
clauses' rule that a changed bound is a new plan and a new approval ("changing any bound stay[s]
outside this approval"). `opscrew unlock` from the user's computer isn't a standing approval (it is
approved by its own hash each time), so it is mentioned only as "the owner's own unlock".

## `AGENTS.md`, "Safety rules (constitution I and IV, non-negotiable)"

**Where:** at the end of the first bullet's paragraph, after the #162 sentence ("For #162 (ADR
0043), Principle I also permits a bounded game-server action agent …").

**The exact text:**

```markdown
  For feature 081 (ADR 0044), Principle I also permits a scheduled unlock of an environment's
  encrypted data after a restart: through a forced-command SSH key and a script a hash-approved host
  plan installed, the scheduled check and the deploy may only open that app's own encrypted volume
  with its key, sent on standard input, mount it, start that app, and record the attempt with no
  key in it. The key never goes on the server's disk.
```

## What doesn't change

- The other standing approvals' bullets and the "Three standing approvals have shipped" sentence of
  `AGENTS.md` (the scheduled unlock ships later; the count is updated when it does, by the lead).
- Principle IV: the amendment's key rules restate it for this key; no new exception.
