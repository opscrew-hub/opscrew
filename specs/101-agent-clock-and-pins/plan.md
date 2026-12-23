# Plan: The agents' clock, and a backup that rotation keeps (101)

- **One pull request**, `claude/503-agent-clock-pins`, with part 1 and part 2 as separate commits,
  so part 1 can be released alone if part 2 is late.
- **Where:** the server agent's `StatusReplySchema` and its sender; `game-agent-script.ts`,
  `native-game-agent-script.ts` and `native-game-data.ts`.
- **The record:** `.pin.json` in the approved backup folder, `{ backupId, until }`. It doesn't match
  the backups' name pattern, so older agents ignore it. The Docker agent alone mounts that folder.
  On native, the game's own user can already delete its backups, so the record adds no power.
- **Native start time:** through what the agent's helper can already read about the game process. No
  new sudo rule: if it can't be read, `startedAt` is left out.
- **Research:** none needed. Both agents and their formats are ours.
- **Feature 091** changes the same scripts in open pull requests. Keep the edits local to the
  status, backup and hello code; whoever merges second resolves the conflict.
