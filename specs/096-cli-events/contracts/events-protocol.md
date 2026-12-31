# Contract: the CLI's event protocol, version 1 (096)

The CLI started with `--ui events --ui-client <name>` writes one JSON object per line to standard
output and reads one JSON object per line from standard input. Lines are UTF-8, end with `\n`, and
hold no raw newline inside a value (JSON escapes it). Standard error carries nothing in event mode
except what comes before the event mode starts: an unparsable command line, and the refusals of
a missing or malformed `--ui-client`, `--yes` and `opscrew mcp` (exit code 2), which the client
shows as they are. `--help` and `--version` never start it either.

## Flags

| Flag | Value | Notes |
| --- | --- | --- |
| `--ui events` | | Turns the mode on. Default `terminal`. |
| `--ui-client <name>` | `^[a-z0-9][a-z0-9-]{0,39}$` | Required with `--ui events`. Recorded in the approver. |
| `--ui-timeout <minutes>` | 1 to 120, default 15 | How long one ask waits for its answer. |
| `--ui-passwords <answer\|decline>` | default `answer` | With `decline`, every `password` ask stops the command instead (see "Passwords"). |

Refused with `--ui events`, before anything runs: `--yes`, and the command `opscrew mcp`.
`--approve <hash>`, `--plan-only`, `--report` and every command's own flags work as without it.

## CLI → client

```json
{"type":"hello","protocol":1,"version":"0.2.18","client":"opscrew-vscode"}
{"type":"progress","stream":"stdout","text":"Planning the server for shop (prod)…"}
{"type":"ask","id":1,"kind":"select","message":"Which environment?","options":[{"value":"prod","label":"prod"},{"value":"staging","label":"staging","hint":"previews"}],"initial":"prod"}
{"type":"ask","id":2,"kind":"multiselect","message":"…","options":[…],"initial":["a"],"required":true}
{"type":"ask","id":3,"kind":"text","message":"Type the app's name to delete its data","placeholder":"shop"}
{"type":"ask","id":4,"kind":"confirm","message":"Use this server?","initial":false}
{"type":"ask","id":5,"kind":"password","message":"The panel's password"}
{"type":"ask","id":6,"kind":"approval","title":"Roll back shop (prod)","lines":["…"],"planHash":"3a7bd3e2…","phrase":"shop"}
{"type":"invalid","id":3,"message":"Use only letters, digits and dashes."}
{"type":"result","ok":false,"exitCode":1,"code":"APPROVAL_REFUSED","message":"…","hint":"…"}
{"type":"result","ok":true,"exitCode":0}
{"type":"result","ok":true,"exitCode":0,"plans":[{"label":"infrastructure","hash":"3a7bd3e2…"},{"label":"host plan for your server","hash":"5feceb66…"}],"approve":"opscrew provision --approve 3a7bd3e2… --approve 5feceb66…"}
```

- **`hello`:** always first. A client that doesn't know `protocol` stops (closes standard input).
- **`progress`:** the terminal's output, line by line, redacted, without colours or control codes.
  `stream` says which terminal stream it would have gone to.
- **`ask`:** one open at a time; `id` counts up from 1. Fields by kind:
  - `select`: `options` (`value`, `label`, optional `hint`), optional `initial`;
  - `multiselect`: `options`, optional `initial` (array), `required`;
  - `text`: optional `placeholder`, `initial`;
  - `confirm`: optional `initial`;
  - `password`: `message` only;
  - `approval`: `title`, `lines` (what the terminal shows before asking), `planHash` when the
    change has one, `phrase` when the person must type it (a destroy, a replacement).

  What an ask shows (`message`, `title`, `lines`, an option's `label` and `hint`, `placeholder`)
  is redacted as `progress` is; `value`, `initial`, `planHash` and `phrase` are sent as they are,
  since the answer must match them.
- **`invalid`:** the answer to `id` was refused (`message` says why); the same `ask` is sent
  again with the same `id`. Also sent with no `id` for a line that isn't valid JSON or isn't an
  answer.
- **`result`:** always last; nothing follows it. Every run that ends by itself sends one; a
  process the client stops itself (a signal, as when it stops `opscrew logs --follow`) may end
  without it, as a terminal's Ctrl-C does. `exitCode` is the terminal's for the same outcome. A
  failure carries the code, `message` and `hint` of the error the run ended with; a command that
  ended with its own output (`progress` lines) carries no `code`. With `--plan-only` a success
  carries `plans`, every plan the run stopped before (`label`, `hash`; each needs its own
  approval), and `approve`, the exact command that applies them, when the terminal prints one.
  It carries `morePlans` too when more plans can only be made once those are applied: `plan` (what
  it plans, such as the host plan for the new server), `certain` (false when it is needed only in
  the case `when` names) and, when there is such a case, `when`. They have no hash yet; each asks
  for its own approval later.
  `message`, `hint`, `label`, `approve`, `plan` and `when` are redacted, the hashes are not. The run's output has
  already gone out as `progress` lines, so `result` repeats none of it.
  When the run was refused because something else is at work on the server, a failure also carries
  `running`: `what` (such as `benchmark`) and, when known, `app`, `runId` and `endsAt` (UTC).
- **Plan hashes** (`ask`'s `planHash`, `plans[].hash`) are the bare 64-character lowercase hex
  SHA-256, exactly what `--approve` takes; the examples shorten them.

## Client → CLI

```json
{"id":1,"value":"prod"}
{"id":2,"value":["a","b"]}
{"id":4,"value":true}
{"id":6,"value":"shop"}
{"id":6,"value":true}
{"id":3,"cancel":true}
{"id":5,"decline":true}
```

- **`value`:** a string for `select`, `text`, `password` and an `approval` with `phrase`; an
  array of strings for `multiselect`; a boolean for `confirm` and an `approval` without `phrase`.
- **`cancel`:** the person cancelled; the command stops as a cancelled terminal prompt does.
- **`decline`:** only for `password` (see below).
- An answer to an `id` that isn't open, a second answer, or a malformed line gets `invalid` and
  counts as nothing.
- Closing standard input cancels the open ask and any later one. It doesn't stop a command that
  streams (`opscrew logs --follow`), and neither does closing standard output (the CLI then stops
  writing but keeps following): the client must stop such a process with a signal (SIGINT or
  SIGTERM), also when the client itself exits or crashes.

## Passwords (the founder, 2026-12-19)

The client **must**:
- show a `password` ask as a masked input;
- send the answer only in its answer line, and never log, store, echo or include it in a report
  of its own (its output panel and debug logs included).

The CLI:
- never writes the answer in any line, error, audit entry or report, and redacts it from the
  rest of the run's output when it has 8 characters or more (the redactor ignores shorter
  literals, which would garble ordinary text);
- on `decline` (or with `--ui-passwords decline`) stops at that question, as a terminal does when
  the person cancels it, with a `result` (`INTERACTIVE_REQUIRED`, exit code 1) whose `hint` names
  the same command to run in a terminal. Most commands ask before any change; the few that ask
  partway (plan.md D5) resume from there when run again.

A command that would show a newly made secret once (`opscrew vpn grant`, `opscrew wordpress install`)
refuses in event mode before any change, with the terminal command in its `hint`.

## Time-outs

An ask unanswered for `--ui-timeout` minutes is cancelled; the command refuses as cancelled. When
the run ends with that refusal, its `result` keeps the error's `code` (`APPROVAL_REFUSED`) and says
the question timed out. A failure after it (the command went on past the cancelled question) keeps
its own `code`, `message` and `hint`.

## Approvals

The CLI checks every answer itself: the phrase, the plan's hash, `allowDestroy`. The approver in
the audit log is `<name> via <client>`, `<name>` being what the terminal records (`git config
user.name`, else the OS user name).
