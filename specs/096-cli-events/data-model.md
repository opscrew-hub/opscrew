# Data model: the event protocol (096)

The protocol's lines are specified in [contracts/events-protocol.md](contracts/events-protocol.md);
this page lists the types the CLI keeps.

- **`EventLine`** (CLI → client), a union on `type`:
  - `hello { protocol: 1, version, client }`;
  - `progress { stream: "stdout" | "stderr", text }`;
  - `ask { id, kind, message | title, … }` by kind, as the contract lists;
  - `invalid { id?, message }`;
  - `result { ok, exitCode, code?, message?, hint?, plans?, approve? }`; `plans` is
    `[{ label, hash }]`, one per plan a `--plan-only` run stopped before.
- **`AnswerLine`** (client → CLI), strict, one of:
  `{ id, value }`, `{ id, cancel: true }`, `{ id, decline: true }`. `id` is a positive integer;
  `value` is a string, a boolean or an array of strings, checked against the open ask's kind.
- **`EventSession`:** the output writer, the input reader, `nextId`, the open ask (id, kind,
  resolve), the time-out in milliseconds, the client name, the passwords policy
  (`answer` | `decline`).
- **`UiMode`:** `"terminal" | "events"`, on the context as `ctx.ui` (absent means terminal).
- **Approver:** a string, `<name> via <client>`.
