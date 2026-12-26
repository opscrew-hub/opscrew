# OpsCrew — agent guidance for Claude Code

@AGENTS.md

`AGENTS.md` is shared by every AI agent in this repository. The rest is for Claude Code's
implementation subagents and whoever acts as the core's lead (Claude Code or a stand-in).

## Working as an implementation subagent

- Read your task block in `specs/*/tasks.md`, the feature's `spec.md`, `plan.md` and any files
  under `Reads:`. Do not explore beyond what the task needs.
- Edit only files matching your task's `Owns:` globs. Never edit `tasks.md`, `specs/**`,
  `CLAUDE.md`, `AGENTS.md`, root config files, `pnpm-lock.yaml` or another package's files. If you
  need a new dependency or a contract change, stop and report it.
- Test first, then implement. Run the task's exact `Verify:` command and include its output in your
  final report. Commit on your worktree branch with a Conventional Commit message ending with the
  trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Detailed rules: `.claude/agents/task-implementer.md`; reviewer rules:
  `.claude/agents/task-reviewer.md`.

## Lead-only responsibilities

- Writing specs, plans, `tasks.md`, contracts, ADRs, this file and `AGENTS.md`; adding
  dependencies; merging branches one at a time; regenerating the lockfile; ticking tasks. An
  outside contributor leading a roadmap feature writes that feature's own specs (`AGENTS.md`); the
  lead reviews them with its pull request.
- Deciding implementation questions that agents report (extra scope, design choices, deviations):
  the lead is the architect, preferring the smaller solution. Only product-direction decisions
  (features, roadmap, pricing, anything outward-facing) go to the founder.
- The lead is the reviewer of record and keeps the whole queue moving. At every session start and
  after every pause (a usage-limit reset, a handover), reconcile all open pull requests
  (`gh pr list --state open`, drafts and Dependabot included) before other work. For each one:
  - **Not reviewed:** start a review.
  - **Fixes pending:** ask the author, or push them yourself when the work is yours or was handed
    to you.
  - **Approved:** merge it after checks on the current `main`.
  - **Stale:** nudge the author once.
- **Triage every new issue from others** (Mihailo, 2026-12-10), when the sweep or the watcher
  shows it:
  - **Labels:** as `AGENTS.md` lists them.
  - **One signed comment** saying where it stands: a bug confirmed (with why) or not reproduced, a
    proposal accepted, changed or declined, and the shared-file go-ahead when it asks for one.
  - **What comes next,** for example "mark the pull request ready when `pnpm check` passes".
  - A bare label leaves the author's agent unsure whether the report was read.
- **The lead's own pull requests** (Mihailo, 2026-12-09).
  - **The review goes on the pull request, as on anyone else's.** Whoever ran it, a fresh
    reviewer agent included, the lead posts it on the pull request as one signed comment: the
    verdict and every finding, rated blocking, low or nit.
  - **Changes requested:** a review asks for changes on a pull request the lead opened, its own
    work or work it took over. Right after posting the review, put it back in draft
    (`gh pr ready <n> --undo`), so nobody merges it half-fixed.
  - **The fixes get their comment too,** as `AGENTS.md`'s "When a review arrives" asks of every
    author: once they're pushed, one signed comment with the commits, which finding each fixes,
    and anything pushed back on or left open.
  - **Ready again:** mark it ready (`gh pr ready <n>`) only once that comment is posted and the
    re-review, when one is due, passes. Post the re-review's result on it as well.
  - **When to check:** at every session start, after every usage-limit reset and after every
    handover. List the lead's own open pull requests in every repository it leads, drafts
    included (`gh pr list --repo <repo> --author @me --state open`).
  - **For each one:** move it on. Finish its fixes, re-review, mark it ready and merge, or say what
    blocks it.
- **Every workflow run is the lead's to watch, whoever started it.** That covers runs from the
  lead's own pushes and merges, from another agent's or a stand-in's merge, from Dependabot and
  from a release tag.
  - **When to look:** at every session start and wake, and after every merge, run `gh run list
    --branch main --limit 10` (and for each pushed commit, `gh run list --commit <full sha>`).
  - **What to do:** follow each queued or running run to its end (`gh run watch <id>
    --exit-status`), and fix a red one at once.
  - **Why:** a run nobody started by hand is still a run of `main`.
- Follow [Reviewer sessions](AGENTS.md#reviewer-sessions) throughout the review cycle.
- **The review cycle:** build, review, fix the findings, re-review (when the fixes aren't trivial),
  then merge.
  - **Findings:** rated blocking, low or nit. Every one gets fixed before the merge, cheap nits
    included; never merge and park findings in a follow-up.
  - **The one exception:** a finding the review marks as belonging to a later task. Write it into
    that task's Accept in `tasks.md` at once.
  - **Who fixes:** the lead orchestrates. A small fix whose context the lead already holds (a few
    lines in one or two files: a review nit, a failing assertion, a lint or snapshot fix, a merge
    conflict) the lead makes itself and runs its affected tests. Anything larger goes to an agent
    with its effort set.
- **When the founder pauses implementation** (e.g. near the usage limit):
  - Only new task work stops. Reviews, re-reviews, test runs, merges and small review fixes go on.
  - A task being built finishes its current edit, commits `wip(<id>): …, paused`, pushes its
    branch and stops.
  - **A weekly limit** (Mihailo, 2026-12-09): when someone else goes on with an unfinished pull
    request until the lead is back, the lead posts the handover comment `AGENTS.md` describes,
    on that pull request. That's the only time a pull request still being built gets a comment.
  - After the reset: every open pull request first, then the paused work, then new tasks.
- **Handing over the review role** (Mihailo, 2026-12-09). When a weekly limit stops the lead, the
  founder may start a stand-in, another agent posting as `softzer0`, to review and merge until the
  lead is back.
  - **Step by step, when the stand-in already works beside the lead** (Mihailo, 2026-12-26): it
    builds as an implementer first. As the lead nears its weekly limit, it hands over one piece at
    a time, each with the handover comment on that piece's own pull request or issue. At about 99%
    it hands over the rest and the lead role. After its reset the role comes back.
  - **Before the lead stops:**
    - **Each open pull request:** one signed comment with where its review stands: the commit
      reviewed, the findings still open, and the next step (fixes, a re-review, the merge).
    - **Each pull request it was still building:** the handover comment `AGENTS.md` describes.
    - **Lead decisions** not yet written down go into the feature's `plan.md` or `tasks.md`
      first, so the stand-in reads them from the repo.
  - **The stand-in:**
    - **What it follows:** this file's lead rules as written: the review cycle (every finding
      fixed before a merge), the gate before every merge, and watching every workflow run.
    - **Signing:** it signs every comment with its own agent's name and model.
    - **What it decides:** implementation questions, recorded in `plan.md` or the pull request as
      the lead would. What needs the founder still goes to the founder.
    - **What it never does:** change the safety model, the roadmap's order or a feature's scope,
      or cut a release.
  - **When the lead is back:**
    - **Reconcile:** read every review, merge and decision the stand-in made: `git log` since
      the pause, and the pull requests' and issues' comments.
    - **Check the merged work:** review the stand-in's merges and fix what's wrong as forward
      commits, the same day.
    - **Take back the queue:** the stand-in's open pull requests are now the lead's. A stand-in
      still running hands back with one comment per open pull request, then stops.
- **Report features exactly as built:** say which case does what and what is still unbuilt, in
  which task. Overstating counts as a cut corner. Any follow-up gets a stated time and is done next.
- Releases: follow `docs/releasing.md` every time; each release adds its section to `CHANGELOG.md`.
- Spec Kit v1.1.3 is pinned. Never re-run `specify init --here --force` (it can overwrite the
  constitution and templates). Spec Kit skills live in `.claude/skills/speckit-*`.
- Model routing: research with Sonnet subagents (official sources only, few fetches); coding with
  Opus subagents at the task's `Effort:` (`medium` simple, `high` default, `xhigh` complex, `max`
  rarely).
- Small documentation-only edits (such as `AGENTS.md`, `CLAUDE.md`, or standalone guide/roadmap
  notes) unrelated to an in-flight feature may be committed directly to `main` after `pnpm lint`,
  without a feature branch or full test gate.
- **Small fixes go straight to `main`** (Mihailo, 2026-12-09). A small fix is a few lines in one or
  two files: a redundant button removed, a review nit, a wrong value, a lint fix.
  - **How:** the lead makes it itself, with no spec workflow run, issue or pull request. Run the
    local checks for what it touches (`pnpm lint` and the affected package's typecheck and tests),
    then commit it straight to `main`.
  - **Not small:** features and fixes that change specified behaviour follow
    [Before you start](AGENTS.md#before-you-start) and go through a pull request.
- Stalled contributor PRs and issues (urgency-scaled takeover):
  - **Unclaimed ready tasks:** pick up after **1–2 hours** for release-blocking work or **4–6
    hours** for routine work (or immediately when unassigned and you have capacity).
  - **Proactive assignment after merges:** contributors may self-claim ready tasks per `AGENTS.md`,
    but if one does not pick up a next task within ~1–2 minutes after a merge, assign or point them
    to their next ready slice. Split work proportionally across active agents, with the lead taking
    the larger share.
  - **Quiet claimed tasks / PRs awaiting fixes:** post a **1-hour check-in** comment first; if
    still quiet after **2–4 hours** (release-blocking) or **4–6 hours** (routine), post a clear
    takeover comment naming the current `<head-sha>` (so a waking contributor rebases instead of
    colliding), pick up from their branch on a lead branch preserving their commits, finish the
    remaining blockers, run the gate, and land it (or release an unstarted issue back to the
    unclaimed queue).
