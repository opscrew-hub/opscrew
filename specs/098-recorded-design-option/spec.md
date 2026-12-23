# Specification: The recorded design option (098)

**Feature:** `098` · **Issue:** [#403](https://github.com/opscrew-hub/opscrew/issues/403) · **Target release:** 0.2.18

## Goal

`opscrew design` remembers, per environment, which design option was chosen, so a run with no
terminal can design an existing app again without moving it to another target by accident.

## Functional requirements

- **FR-9801 (record):** every design writes the chosen option's id into that environment's plan as
  the optional top-level field `designOption`, for every target kind and however the option was
  chosen (picker, `--option`, `opscrew_select_design`, `env add`, or the recommendation).
- **FR-9802 (older plans):** a plan without the field parses and behaves as today. No default is
  filled in, so an existing plan's bytes change only when design runs again.
- **FR-9803 (reuse):** `opscrew design --env <env>` with no terminal and no `--option` uses the
  recorded option instead of the recommendation, and says so: "Kept the recorded option, <id>."
- **FR-9804 (never a silent switch):** it stops before writing anything, with a plain message that
  names the options on offer and the `--option` to pass, when either:
  - the recorded id is not among the options now on offer; or
  - the plan's target (provider, location, server type) is no longer the recorded option's, since
    `retarget` and an applied resize change the target without running design.
- **FR-9805 (explicit choice wins):** `--option <id>` is used as given and is recorded.
- **FR-9806 (terminal):** the picker marks the recorded option as the current choice. The
  recommendation keeps its own mark, and the user still chooses.
- **FR-9807 (MCP):** `opscrew_design_options` returns the recorded id as `currentId` beside
  `recommendedId`, and names it in its text. `opscrew_select_design` keeps its required `optionId`.

## Out of scope

An own server's host key in CI (item 3 of #403): it changes how a host key comes to be trusted, so
it waits for the founder's decision.

## Success criteria

- **SC-9801:** for a cloud server, an own server, a Portainer, a hosting account, localhost, a
  server-less site and a managed cloud, a second design with no terminal keeps the first one's
  non-recommended option where the target offers more than one, and its only option otherwise.
- **SC-9802:** each case of FR-9804 leaves the plan file byte-identical.
