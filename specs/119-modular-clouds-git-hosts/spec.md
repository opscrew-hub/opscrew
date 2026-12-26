# Feature 119: Clouds, Git hosts and object storage from their own packages, nothing hardcoded

**Status**: planned for 0.2.18. **Issue**: [#665](https://github.com/opscrew-hub/opscrew/issues/665).
**Input**: the founder, 2026-12-26: things are modular and extendable wherever possible. A provider,
an add-on or a game is one package or one table today. A managed cloud, a Git host and a provider's
object storage are not: shared code asks for them by name, and in several places "not AWS and not
Azure" means Google Cloud, so a fourth cloud would run Google's code.

## User stories

**US1 (P1): another cloud.** "I add a managed cloud. I write its package and its folder, add it to the
lists the compiler names, and nothing I forgot runs another cloud's code."

**US2 (P1): another Git host.** "I add a Git host. I write its package and its pipeline. A place that
doesn't know my host stops me at the type check, instead of writing a GitHub workflow for it."

**US3 (P2): another provider's object storage.** "My server provider sells S3 buckets with a key the
user makes. I describe them in the provider's own package, and OpsCrew offers them."

**US4 (P1): it stays so.** "Someone writes `provider === "gcp"` in shared code again. A test names the
file and the line, and says where the fact belongs."

## Requirements

- **FR-11901** Shared code runs a cloud's own code only through one table with an entry for every
  cloud. A missing entry or a missing member doesn't compile. No cloud is what is left over when the
  others don't match.
- **FR-11902** What differs by cloud (a word, a limit, a sentence, a rule) is a member of that cloud's
  entry, named after what it says, never after the cloud.
- **FR-11903** The same for Git hosts: what a plan may say, what the pipeline is like and what the
  platform does each have one home, with an entry for every host.
- **FR-11904** Whether an app deploys from GitHub is asked in one function. What only GitHub does (sealed
  secrets, promotion, previews, signing) stays behind it, and another host gets the plain refusal it
  gets today.
- **FR-11905** What OpsCrew knows of a provider's object storage is in that provider's package: name,
  regions, endpoint, how requests are signed, who makes the key, price, limits, and whether it can
  hold the encrypted copies.
- **FR-11906** A test finds each comparison with a cloud's, a Git host's or an object storage
  provider's id in shared code. Its exceptions are named one by one, each with its reason.
- **FR-11907** Nothing a user sees or approves changes: plans, hashes, generated files, snapshots,
  prices and messages stay as they are. The two exceptions `plan.md` names under "Two visible
  differences" need the lead's yes.
- **FR-11908** The guide says what a new cloud, Git host or object storage takes, file by file.

## Success criteria

- **SC-11901** The comparisons in shared code go from 151 (clouds), 138 (Git hosts) and 47 (object
  storage) to the exceptions listed in `plan.md`.
- **SC-11902** With a fourth cloud's id added to the union in a scratch copy, the type check names every
  place that needs an entry; the same for a seventh Git host. The list is in the pull request.
- **SC-11903** `git diff` shows no change in a snapshot, a JSON schema, a plugin manifest or a generated
  controller bundle, apart from the one named in `plan.md`.

## Not in this feature

- A plugin system, or clouds and Git hosts from outside this repository (ADR 0040 and 0041 stay).
- GitHub's own features on other Git hosts.
- The facts #664 gives one place: a cloud's database versions, dump limit and how long old file versions
  are kept, and the game and mail server lists.
