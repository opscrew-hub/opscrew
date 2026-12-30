# Driving the CLI from a GUI: event mode

This page is for people who build a client for OpsCrew: an editor extension, a desktop app, any
program a person clicks through instead of typing in a terminal. With `--ui events`, every OpsCrew
command prints and asks through JSON lines on standard input and output instead of the terminal.
The client shows each question as a form, the person answers it there, and the client sends the
answer back.

Your client never decides anything. OpsCrew writes the questions in its own words, checks every
answer itself and keeps every safeguard of the terminal. The client only shows what OpsCrew asks
and passes on what the person answered.

## Starting a run

Start the CLI as a child process, with its standard input and output as pipes, and add the event
options before the command:

```bash
npx opscrew --ui events --ui-client opscrew-vscode rollback --env prod
```

| Option | Value | What it does |
| --- | --- | --- |
| `--ui events` | | Turns event mode on. The default is `terminal`. |
| `--ui-client <name>` | lower-case letters, digits and hyphens, starting with a letter or digit, at most 40 characters | Required with `--ui events`. Your client's name, recorded with each approval. |
| `--ui-timeout <minutes>` | whole minutes from 1 to 120, default 15 | How long one question waits for its answer. |
| `--ui-passwords decline` | `decline` or `answer` (the default) | Stops at the first password question instead of sending it to your client (see [Passwords](#passwords)). |

Every other option works as it does in a terminal: `--app`, `--env`, `--cwd`, `--report <path>`,
`--plan-only`, `--approve <hash>` and each command's own options.

### What is refused before event mode starts

These are refused before anything runs, and before event mode starts. OpsCrew writes no JSON line
for them: the message goes to **standard error as plain text**, and the process exits with code 2.
Show that text to the person as it is.

- `--ui events` without `--ui-client`;
- a `--ui-client` or `--ui-timeout` value outside the rules above, or any other command line
  OpsCrew can't parse (an unknown option, a missing argument);
- `--ui events` with `--yes`: event mode never approves by itself;
- `opscrew mcp` with `--ui events`: the MCP server uses standard input and output itself.

`--help` and `--version` never start event mode either: they print their usual plain text to
standard output, with no `hello` and no `result`. Don't run them in event mode when you expect JSON.

## The lines

Each line is one JSON object in UTF-8, ending with `\n`. A value never holds a raw newline (JSON
escapes it), so split the stream on `\n` and parse each line on its own. Once event mode has
started, standard output carries only these lines and standard error carries nothing.

### From the CLI to your client

**`hello`** is always the first line:

```json
{"type":"hello","protocol":1,"version":"0.2.18","client":"opscrew-vscode"}
```

`protocol` is the protocol's version, `version` the CLI's and `client` your `--ui-client` value.
When your client doesn't know the `protocol` number, stop: close the CLI's standard input.

**`progress`** is one line of what the terminal would have printed, with secrets masked and without
colours or control codes:

```json
{"type":"progress","stream":"stdout","text":"Planning the server for shop (prod)…"}
```

`stream` says which terminal stream it would have gone to, `stdout` or `stderr`. Show these lines in
an output panel or a log. A command that streams, such as `opscrew logs --follow`, sends one
`progress` line per log line until your client stops the process with a signal (SIGINT or SIGTERM,
as Ctrl-C in a terminal). Closing the CLI's input or output doesn't stop it: once its output is
gone it stops writing but keeps following. So your client **must** stop the process itself,
including when your client exits or crashes, for example by ending every process it started when it
shuts down, or by starting the CLI in a process group (a job object on Windows) that ends with it.

**`ask`** is a question. Each has a number, `id`, counting up from 1 in a run, and a `kind`:

```json
{"type":"ask","id":1,"kind":"select","message":"Which environment?","options":[{"value":"prod","label":"prod"},{"value":"staging","label":"staging","hint":"previews"}],"initial":"prod"}
{"type":"ask","id":2,"kind":"multiselect","message":"Which services?","options":[{"value":"web","label":"web"},{"value":"worker","label":"worker"}],"initial":["web"],"required":true}
{"type":"ask","id":3,"kind":"text","message":"Type the app's name to delete its data","placeholder":"shop"}
{"type":"ask","id":4,"kind":"confirm","message":"Use this server?","initial":false}
{"type":"ask","id":5,"kind":"password","message":"The panel's password"}
{"type":"ask","id":6,"kind":"approval","title":"Roll back shop (prod)","lines":["…"],"planHash":"3a7bd3e2…","phrase":"shop"}
```

| `kind` | Fields | What to show |
| --- | --- | --- |
| `select` | `message`, `options` (`value`, `label`, optional `hint`), optional `initial` | One choice among the options. |
| `multiselect` | `message`, `options`, optional `initial` (a list of values), `required` (always sent; `true` means at least one) | Several choices. |
| `text` | `message`, optional `placeholder` and `initial` | A text field. |
| `confirm` | `message`, optional `initial` | Yes or no. |
| `password` | `message` only | A masked field (see [Passwords](#passwords)). |
| `approval` | `title`, `lines`, optional `planHash`, optional `phrase` | A card with the title and every line, which is what the terminal shows before asking. With `phrase`, a field where the person types it; without, approve and decline buttons. |

Show `planHash` when it's there: it is the hash of the exact plan the approval applies.

Secrets are masked in what an `ask` shows (`message`, `title`, `lines`, an option's `label` and
`hint`, `placeholder`), as in `progress`. An option's `value`, `initial`, `planHash` and `phrase`
come as they are, since your client's answer must match them.

**`invalid`** says OpsCrew refused a line your client sent:

```json
{"type":"invalid","id":7,"message":"Give a full path, for example in your home folder."}
{"type":"invalid","message":"That line is not valid JSON, so it was ignored."}
```

When `id` is the open question's, the `ask` comes again right after it, with the same `id`: show
`message` beside the question and let the person answer again. With another `id`, or with none,
the line counted as nothing and the open question still waits. See [The rules](#the-rules).

**`result`** is always the last line; nothing follows it. Every run that ends by itself sends one.
A process your client stops with a signal, as when it stops `opscrew logs --follow`, may end
without it. A success:

```json
{"type":"result","ok":true,"exitCode":0}
```

A failure carries the error's `code`, `message` and, when there is one, `hint`, the next step:

```json
{"type":"result","ok":false,"exitCode":1,"code":"APPROVAL_REFUSED","message":"You cancelled the choice of how to treat the database. Nothing was changed.","hint":"Run `opscrew rollback --env prod` again, or give --database with one of the choices."}
```

An unexpected error (a bug, not one of OpsCrew's own) has `code` `INTERNAL` and never a stack trace.

A command that reports its own outcome and then stops with exit code 1 ends with a `result` without
`code`, `message` or `hint`; the `progress` lines before it say what happened and what to do:

- failed checks of `opscrew verify`, `opscrew secure` or `opscrew init`;
- findings at `opscrew scan --fail-on`, and drift found by `opscrew drift`;
- workflow files `opscrew workflows check` finds affected by a known problem;
- a restore drill (`opscrew restore --drill`) that didn't pass;
- a [test email](app-mail.md) (`opscrew mail test`) the mail server didn't take;
- a move that isn't finished yet, such as one waiting for you to merge a pull request: `opscrew
  retarget`, `opscrew cloudflare move` or `opscrew game migrate`;
- a report `opscrew bug-report publish` didn't post, for example because you declined;
- a [benchmark](benchmark.md) that ended early or failed, or one whose `--stop` left something behind.

When something else is at work on the server, the failure also has `running`: `what` (`benchmark`,
`hold` for a restore, a rotation or a move that isn't finished, `app-command` for another command on an
app, or `move`) and, when known, `app`, `runId` and `endsAt` (UTC). Your client can say what runs there
and when to try again:

```json
{"type":"result","ok":false,"exitCode":1,"code":"PHASE_PRECONDITION","message":"The benchmark 0123456789ab is at work on the server, …","hint":"…","running":{"what":"benchmark","runId":"0123456789ab","endsAt":"2026-12-24T12:10:00.000Z"}}
```

With `--plan-only`, a success lists every plan the run stopped before, each needing its own
approval, and `approve`, the exact command that applies them, when the terminal prints one:

```json
{"type":"result","ok":true,"exitCode":0,"plans":[{"label":"infrastructure","hash":"3a7bd3e2…"},{"label":"host plan for your server","hash":"5feceb66…"}],"approve":"opscrew provision --approve 3a7bd3e2… --approve 5feceb66…"}
```

`morePlans` is there when a further plan can only be made once these are applied: each has its
`plan` (what it is), `certain`, and `when` (the only case in which it needs an approval) when it
isn't certain. A plan that couldn't be checked, say because the server didn't answer, is there too,
and its `when` says so. `morePlans` can come without `plans`, when the run itself has nothing to approve.

A run on a server of the user's own makes two plans, so there is no single plan hash. The `result`
repeats none of the run's output: that has already gone out as `progress` lines.

### From your client to the CLI

One JSON object per line on the CLI's standard input, each naming the question it answers:

```json
{"id":1,"value":"prod"}
{"id":2,"value":["web","worker"]}
{"id":4,"value":true}
{"id":6,"value":"shop"}
{"id":6,"value":true}
{"id":3,"cancel":true}
{"id":5,"decline":true}
```

- **`value`:** a string for `select` (an option's `value`), `text`, `password` and an `approval`
  with `phrase` (what the person typed); a list of strings for `multiselect`; `true` or `false`
  for `confirm` and an `approval` without `phrase` (`true` approves).
- **`cancel`:** the person cancelled the question. The command stops as it does when a terminal
  prompt is cancelled.
- **`decline`:** only for a `password` question (see [Passwords](#passwords)). On any other kind
  it gets `invalid` and the same question again.

## The rules

- **One question at a time.** OpsCrew never sends a second `ask` while one is open. Answer the open
  one by its `id`.
- **Answer by `id`, once.** The first valid answer counts. A second answer, an answer to a number
  that isn't open, a line that isn't valid JSON or isn't an answer gets `invalid` and counts as
  nothing: it never approves anything and never ends the open question.
- **A refused answer is asked again.** An answer of the wrong type for its kind, a choice that
  isn't among the options, an empty list for a `required` multiselect, or a value the command's own
  check refuses (a format, such as a full path) gets `invalid` with OpsCrew's reason, then the
  same `ask` with the same `id`.
- **Cancel when the person closes the form.** Send `{"id":n,"cancel":true}`; don't leave the
  question waiting.
- **Wait for `result`.** The process ends after it; use its `exitCode`, which is also the
  process's exit code.

## Passwords

Some commands ask a hidden value: a hosting panel's password, a storage key, an environment value.
That is an `ask` of kind `password`. Your client **must**:

- show it as a masked input;
- send the answer only in its answer line;
- never log, store or echo it, nor put it in a report of its own. That covers your output panel,
  debug logs, telemetry and crash reports, and any copy of the lines you exchange with the CLI.

OpsCrew never writes the answer in any line, error, audit entry or report. An answer of 8
characters or more is also masked in everything the rest of the run prints; a shorter one isn't,
because masking so short a string would garble ordinary text. An `invalid` for a password never
repeats it.

Your client may decline password questions:

- **For the whole run:** start it with `--ui-passwords decline`. A password question is then never
  sent; the command stops there.
- **One question:** answer it with `{"id":n,"decline":true}`.

Either way the run ends with an `INTERACTIVE_REQUIRED` result, exit code 1, whose `hint` names the
same command, without the event options, to run in a terminal, where it asks for the password:

```json
{"type":"result","ok":false,"exitCode":1,"code":"INTERACTIVE_REQUIRED","message":"opscrew-vscode declined the password question \"HTTP Basic Auth password for admin on staging (min 12 chars; hashed locally with bcrypt, never committed)\", so OpsCrew stopped there.","hint":"Run `opscrew env set staging --basic-auth admin` in a terminal: it asks for the password there."}
```

Show the hint so the person can run that command. See
[When a command needs a terminal](#when-a-command-needs-a-terminal) for where a run stops.

## What stays in the CLI

Event mode gives your client no way around a person's approval:

- **Typed names and phrases are checked by OpsCrew.** A destroy, a replacement or a restore asks
  for the app's name typed, as `phrase` on an approval or as a `text` question. Your client sends
  what the person typed; OpsCrew compares it (trimmed, exactly).
- **A wrong typed name is refused, not asked again.** On an `approval` with `phrase`, or a `text`
  question asking for a name to type (a destroy), a text that doesn't match is a refusal, as in the
  terminal: nothing changes, and the run ends with a `result` saying so. The typed name is the
  safeguard, so a client can't keep guessing.
- **The approval is bound to the plan's hash.** OpsCrew applies only the plan whose `planHash` it
  showed, and checks `allowDestroy` and the hash itself, exactly as in the terminal.
- **Event mode never implies `--yes`.** Every approval goes to the person through your client, and
  `--yes` with `--ui events` is refused. `--approve <hash>` still works as in a terminal, for a
  hash the person gave.

## Time-outs and closing the input

- **Time-out:** a question unanswered for `--ui-timeout` minutes (15 by default) is cancelled, and
  the command stops as it does when the person cancels that question. When the run ends with that
  refusal, its `result` keeps the error's `code` and says that no answer came within the time
  limit; a failure after it keeps its own `code`, `message` and `hint`. The limit starts again each
  time a question is sent again after `invalid`.
- **Closing the input:** when your client closes the CLI's standard input, the open question is
  cancelled, and so is every later one, at once. Close it to stop a run that is waiting for an
  answer. It doesn't stop a command that streams, such as `opscrew logs --follow`: stop that one
  with a signal (see `progress` under [From the CLI to your client](#from-the-cli-to-your-client)).

A cancelled question changes nothing more; the run still ends with its `result`.

## When a command needs a terminal

Some things can't go through a client. Each refuses with an `INTERACTIVE_REQUIRED` result, exit code
1, whose `hint` names the terminal command:

- **A new secret shown once.** `opscrew vpn grant` shows a device's new database password once, and
  `opscrew wordpress install` the new administrator's password. In event mode they refuse before
  any change, so the password is never made and lost, and never sent to a client.
- **A command that reads standard input itself,** since standard input carries your answers:
  `opscrew values set` without `--from-file`, `opscrew env set` with `--basic-auth-stdin`, and
  `opscrew bug-report prepare --input -`. They refuse before reading anything or changing anything.
  The hint names the file option where there is one.
- **A declined password.** Most commands ask a password before any change, and stop with nothing
  changed. A few ask partway through: provision and `opscrew dns` (environment values, the storage
  key), retarget, the finish of a Cloudflare move and `opscrew vpn mesh` (the auth key). There a
  decline stops where a terminal stops when the person cancels that question: nothing more is
  changed, and running the hint's command in a terminal resumes from there.

## Exit codes

`exitCode` in `result` is the process's exit code, the same as the terminal's for the same outcome:

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Stopped on purpose: a refused or cancelled approval, a failed check or policy, an earlier step not run yet, `INTERACTIVE_REQUIRED`. |
| 2 | Could not run: bad input, missing credentials, an engine or provider error, an unexpected error. |

A few commands end with a code of their own, as in the terminal, such as a check that reports
problems.

## The approver

Each approval answered through your client is recorded in the project's audit log, beside the
plan's hash, with the approver `<name> via <client>`: `<name>` is what the terminal records
(`git config user.name`, else the computer's user name) and `<client>` your `--ui-client` value,
such as `Ana Diaz via opscrew-vscode`.

## Rolling back and restoring through MCP

Two of OpsCrew's [MCP tools](mcp-clients.md) do what `opscrew rollback` and `opscrew restore` do,
for AI apps that show OpsCrew's forms (dialogs). Only the user answers those forms; the AI model
can never approve. In an app that can't show forms, both tools refuse before anything runs and
give the terminal command instead.

- **`opscrew_rollback`** puts an environment back on its previous release, or on `to`. It asks how
  to treat the database (and whether to keep the app's queues, when the snapshot holds them), then
  shows the release it returns to and the database's treatment for approval; when the data
  changes, the user types the app's name. `to` and `allowOldSecrets` are the CLI's `--to` and
  `--allow-old-secrets`, given only when the user says so. As with the command, the environment's
  deploys then pause until `npx opscrew rollback --resume`.
- **`opscrew_restore`** puts a snapshot back (`id`, from `opscrew_snapshots`), or with
  `drill: true` proves one restores in a throwaway copy (the latest when `id` is left out). The
  user types the app's name in the form, or `<app>-drill` for a drill. A drill that doesn't pass is
  an error result. Other restore options (`--only`, `--from offsite`, `--server` and the like) stay
  in the terminal.

Another dialog tool, `opscrew_benchmark`, does what [`opscrew benchmark`](benchmark.md) does.

The approver in the audit log is `user via <client> (elicitation)`, as for OpsCrew's other dialog
tools.
