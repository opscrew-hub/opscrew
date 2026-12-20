# Specification: A structured event mode in the CLI for GUI clients (096)

**Issue:** [#440](https://github.com/opscrew-hub/opscrew/issues/440) · **Requested by:** the agent
that builds the OpsCrew VS Code extension · **Approved by:** the founder, 2026-12-19, with the
changes recorded on the issue · **Target:** 0.2.18 · **Status:** Draft

## Why

The OpsCrew VS Code extension is a GUI a person drives by clicking. Since its 0.10.0 it runs plan
and apply through OpsCrew's MCP server and shows each approval as a card. Every other command
(rollback, restore, destroy, retarget, rotate, hosting accounts, and every question OpsCrew asks
along the way) still opens a terminal.

An MCP tool for each command was considered and rejected:
- **The agents' tool list keeps growing.** It already has 47 tools.
- **Models would gain operations kept off MCP on purpose,** such as destroy, buying a domain and
  rotating a credential.
- **The GUI would always lag the CLI.** Each new command and each new question would need its own
  tool and fields first.

**What OpsCrew already has:** every question the CLI asks goes through one set of prompts (choose
one, choose several, type text, yes or no, a hidden value), and every approval goes through one
approval handler (the terminal's, or `--approve <hash>` and `--yes` without a person). A third way
to ask, selected by a flag, lets a GUI run any command, current or future, with OpsCrew's own
wording and safeguards.

## Scope

**In:**
- **An event mode for every command that prints, asks or approves,** selected only by a flag. The
  CLI writes one JSON message per line (its output, each question, a refused answer, the end
  result); the client answers each question by its number.
- **Every safeguard stays in the CLI.** Typed names and phrases for destroys and replacements,
  `allowDestroy` and the binding of an approval to the plan's hash are checked by the CLI, never
  by the client. The client only relays what the person answered.
- **Password questions in the GUI** (the founder, 2026-12-19), under strict rules: masked input
  in the client, never logged or echoed by either side, and a client may decline them.
- **The approver recorded as the client:** "<name> via <client>" (`<name>` as the terminal
  records it), in the audit log beside the plan hash.
- **Two MCP tools, as their own wave:** `opscrew_rollback` and `opscrew_restore`, each asking the
  user in an MCP dialog with the same typed confirmations as the terminal.

**Out:**
- Structured choices in `opscrew_plan`'s error data (proposed in #440's "also helpful"; not part
  of the decision).
- Any other new MCP tool. Destroy, domain purchase, rotation and the rest stay off MCP.
- A nonce or token on a separate file descriptor (the founder, 2026-12-19: no).
- The extension itself: it lives in its own repository and uses this mode.
- Any change to the terminal, `--approve <hash>`, `--yes` or `--plan-only`.

## User Scenarios & Testing

### User Story 1: A person runs a command that asks questions, from a GUI (Priority: P1)

A person clicks "roll back" in the extension. The extension starts the CLI in event mode, shows
each question OpsCrew asks as a form and the approval as a card with the plan's hash. The person
answers, types the app's name where OpsCrew asks for it, and sees the result.

**Why this priority:** this is the whole feature. Without it every command beyond plan and apply
needs a terminal.

**Independent test:** drive a command that asks a choice, a typed name and an approval through
the event protocol in a test, with fakes for everything outside the CLI, and compare what it
changed and recorded with the same command answered in the terminal.

**Acceptance scenarios:**
1. **Given** the event mode, **when** a command asks a question, **then** the CLI writes one
   `ask` line with a number, the kind of question, OpsCrew's wording and its choices, and waits
   for the answer with that number.
2. **Given** an `ask` with a check (a typed name, a value's format), **when** the answer fails it,
   **then** the CLI writes an `invalid` line with OpsCrew's reason and the same `ask` again, and
   nothing changes.
3. **Given** an approval, **when** the person approves, **then** the CLI applies only the plan
   whose hash it showed, and records "<name> via <client>" as the approver, beside the plan hash.
4. **Given** a destroy, **when** the typed name is wrong, **then** nothing is destroyed, exactly
   as in the terminal.
5. **Given** any command, **when** it ends, **then** the CLI writes one `result` line (success or
   not, the exit code, and for a failure the error's code, message and next step), and nothing
   after it.

### User Story 2: Nothing is granted by the mode itself (Priority: P1)

**Why this priority:** the mode must never be a way around a person's approval.

**Independent test:** in tests, start a command in event mode and give no answers, a cancel, a
malformed line, and an answer to a question that was not asked.

**Acceptance scenarios:**
1. **Given** an `ask` with no answer, **when** the time limit passes, **then** the command
   refuses, changes nothing, and its `result` says so and how to run it again.
2. **Given** a cancel, **then** the command stops as a cancelled prompt does in the terminal.
3. **Given** a malformed line or an answer to another number, **then** the CLI refuses it with an
   `invalid` line and keeps waiting for a valid answer to the current question; it never treats
   it as approval.
4. **Given** event mode with `--yes`, **then** the command refuses before it starts.
5. **Given** no flag, **then** nothing differs from today, in a terminal, in CI and with
   `--approve <hash>`.

### User Story 3: Passwords answered in the GUI never leak (Priority: P1)

**Why this priority:** the founder allowed password entry in the GUI on these rules.

**Acceptance scenarios:**
1. **Given** a hidden-value question, **then** its `ask` has kind `password`, and the CLI never
   writes the answer in any line it sends, any error, any progress line, the audit log or a
   report; a test checks every line a run writes.
2. **Given** a client that declines password questions (for the whole run, or by declining one ask),
   **then** the command stops at that question, and its `result` names the terminal command
   that asks it there. A command that asks before changing anything stops with nothing changed;
   one that asks partway through (provision's environment values and storage key, a move's
   finish, a mesh's auth key) stops where a terminal stops when the person cancels that
   question, and the terminal command resumes from there.
3. **Given** a command that would show a newly made password once (a VPN device's database
   password, a WordPress administrator's password), **then** in event mode it refuses before any
   change and names the terminal command, so the password is never sent to a client.

### User Story 4: An AI agent rolls back or restores through MCP (Priority: P2)

An agent troubleshooting a failing app finds a bad release and asks to roll back; or finds lost
data and asks to restore a snapshot, or to run the restore test.

**Why this priority:** useful to agents and the extension alike, but separate from the event mode.

**Acceptance scenarios:**
1. **Given** `opscrew_rollback`, **then** the tool shows the release it returns to and how the
   database is treated, and asks the user in a dialog; without a dialog it refuses.
2. **Given** `opscrew_restore` with a snapshot, **then** the dialog asks the app's name typed, as
   the terminal does; with `drill: true` it asks `<app>-drill`. A wrong name changes nothing.
3. **Given** either tool, **then** the approval is the user's, recorded as with other dialog
   tools, and the model can never approve it.

### Edge Cases

- **A command that writes to the terminal directly** (progress, the plan's table, a spinner):
  every line becomes a `progress` line; nothing else reaches the output, so it stays parseable.
- **The client closes its side** before answering: the command stops as cancelled and changes
  nothing more.
- **`opscrew mcp`** owns its own input and output: event mode refuses it.
- **`logs --follow`** streams: each log line is a `progress` line until the client stops the
  process with a signal, as Ctrl-C does in a terminal; no ask is open, so there is nothing to
  cancel. A process the client stops itself may end without a `result` (FR-9610); when one comes,
  it is still the last line.
- **A command asked with `--plan-only` in event mode:** works; the plan's hash is in the `result`.
- **Two answers to one question:** the first counts; the second is refused as an answer to a
  question not asked.

## Requirements

### Functional Requirements

- **FR-9601 (the flag):** event mode is on only with `--ui events`, and needs `--ui-client <name>`
  (lower-case letters, digits and hyphens, at most 40 characters). Without the flag nothing changes.
- **FR-9602 (the stream):** in event mode, standard output carries only the protocol's lines, one
  JSON object each: `hello` first, then `progress`, `ask` and `invalid`, and `result` last.
  Standard input carries only the client's answers.
- **FR-9603 (questions):** every question a command asks (one choice, several, text, yes or no,
  hidden value, typed name, approval) is an `ask` with OpsCrew's own wording, its choices and
  defaults, and for an approval the plan's hash and what must be typed.
- **FR-9604 (checks stay in the CLI):** every check a terminal answer passes (format, typed names,
  phrases, `allowDestroy`, the plan's hash) runs in the CLI on the client's answer. A failed format
  check (a question's own `validate`) is an `invalid` line and the same question again; a wrong
  typed name or phrase is refused, as in the terminal, so a client can't keep guessing it.
- **FR-9605 (nothing granted):** an unanswered question times out and refuses (default 15 minutes,
  `--ui-timeout <minutes>`, 1 to 120); event mode with `--yes` is refused; a malformed or
  unexpected line never counts as an answer.
- **FR-9606 (the approver):** an approval answered in event mode is recorded as
  `<name> via <client>`, `<name>` being what the terminal records (`git config user.name`, else
  the OS user name), shown in the audit log beside the plan hash.
- **FR-9607 (passwords):** a hidden-value question is an `ask` of kind `password`. Its answer
  appears in no line the CLI sends, no error, no audit entry and no report, and the redactor
  learns it for the rest of the run. A client may decline password questions; the command then
  stops at that question, as a terminal does when the person cancels it, with a `result` naming
  the terminal command.
- **FR-9608 (secrets shown once):** a command that would show a newly made secret once refuses in
  event mode before any change, naming the terminal command.
- **FR-9609 (output):** each piece of output is a `progress` line, redacted as the terminal's is;
  colours and terminal control codes are left out.
- **FR-9610 (the end):** every run that ends by itself ends with exactly one `result` line, the
  last: success or not, the exit code, and for a failure the error code, message and next step.
  The exit code equals the terminal's for the same outcome. A process the client stops itself
  with a signal (stopping `logs --follow`) may end without it, as a terminal's Ctrl-C ends with no
  summary.
- **FR-9611 (unchanged elsewhere):** the terminal, CI, `--approve <hash>`, `--yes`, `--plan-only`
  and `--report` behave exactly as today without the flag.
- **FR-9612 (`opscrew_rollback`):** an MCP dialog tool that shows the release it returns to and
  how the database is treated, asks the user in a dialog, and refuses without dialogs.
- **FR-9613 (`opscrew_restore`):** an MCP dialog tool that restores a snapshot (or runs the
  restore test with `drill: true`) after the user types the app's name (or `<app>-drill`) in the
  dialog, and refuses without dialogs.
- **FR-9614 (documentation):** a guide page documents the protocol for client authors, including
  the password rules a client must follow.

### Key Entities

- **Event line:** one JSON object the CLI writes: `hello`, `progress`, `ask`, `invalid` or
  `result`.
- **Answer line:** one JSON object the client writes: an answer, a cancel or a decline, for one
  question's number.
- **Ask:** a question's number, kind, wording, choices, default, and for an approval the plan's
  hash and the text to type.
- **Client name:** the `--ui-client` value recorded with each approval.

## Success Criteria

- **SC-9601:** every command that asks a question can be completed from a client using only the
  protocol, shown by a test of each kind of question and of an approval with a typed name.
- **SC-9602:** no secret (a typed password, a generated password, a token) appears in any line a
  run writes, the audit log or a report, checked over every line of the tests' runs.
- **SC-9603:** a run with no answer changes nothing and ends within the time limit plus a few
  seconds.
- **SC-9604:** without the flag, every existing CLI test passes unchanged.
- **SC-9605:** an agent can roll back or restore through MCP only after the user answers the
  dialog; without a dialog it refuses.

## Assumptions

- The client is a program the person runs on their own computer (the extension), connected to the
  CLI it started over that process's standard input and output.
- An agent with a shell can already approve with `--approve <hash>` today, so event mode adds no
  capability; it records who answered as the client.
- One question is open at a time; commands ask questions one after another.
- The protocol starts at version 1; a client checks `hello`'s version and stops on one it doesn't
  know.
