# Feature Specification: Generated workflow security updates

**Feature Branch**: `061-generated-workflow-updates`

**Created**: 2026-12-03

**Status**: Draft (the founder's roadmap entry for 0.2.14, issue #124; the design is the lead's,
2026-12-03)

**Input**: `specs/roadmap.md`, "061 Generated workflow security updates": record the generator,
template revision and exact workflow approved; publish affected versions and self-service repairs
for existing copies; coordinate hosted approvals with opscrew-control-plane. The facts and the
decisions are in [research.md](research.md).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A generated workflow says what made it (Priority: P1)

A user opens `.github/workflows/opscrew-deploy.yml` (or any other file OpsCrew generates for a
pipeline). Its first line names the OpsCrew version that wrote it, the template and its revision,
and a digest of the content. Nothing has to be registered anywhere: the line is in the user's own
checkout.

**Why this priority**: every later check reads this line.

**Independent Test**: render each workflow kind; each starts with the marker, and the digest matches
the file without that line, with its action and image pins normalized.

**Acceptance Scenarios**:

1. **Given** any provision, **When** it writes a workflow, a deploy-step script or the check script,
   **Then** the file carries the marker line with the CLI's version, the template's id and revision,
   and the digest.
2. **Given** Dependabot later bumps an action pin in that file, **When** OpsCrew reads it, **Then**
   the digest still matches: a pin bump is not an edit.

### User Story 2 - Re-rendering keeps the user's edits unless they agree (Priority: P1)

A user edited a generated workflow by hand, or has a copy from before markers existed. They run
`npx opscrew provision` with a newer OpsCrew. OpsCrew tells them which files are OpsCrew's own
(unchanged since it wrote them), which they edited, and which it doesn't recognize. For an edited
or unknown file it shows the diff and asks before replacing it. If they decline, their file stays,
with every file of its set (the workflow and the scripts it runs), and provision goes on when that
set can do what the plan needs.

**Why this priority**: without it, a security fix to a template overwrites local changes silently,
or users skip the fix to keep them.

**Independent Test**: with fakes, a recognized copy is rewritten after the usual approval; an edited
copy and an unmarked copy that matches no current render each get their own approval with the
unified diff; declining keeps the file byte for byte.

**Acceptance Scenarios**:

1. **Given** a marked copy whose digest matches, **When** provision re-renders it, **Then** it is
   rewritten through the normal approval, with its newer pins kept.
2. **Given** an edited copy, **When** provision re-renders it, **Then** a separate approval names
   the file as edited and shows the diff; declining keeps the file and its whole set.
3. **Given** an unmarked copy equal to the current render after pin carry, **When** provision runs,
   **Then** it counts as OpsCrew's own and only the marker is added.
4. **Given** an edited workflow and new scripts, **When** the user keeps the workflow, **Then** no
   script of its set is written or committed, and provision names what it kept.
5. **Given** a kept set that lacks something the plan needs, or still deploys something the plan no
   longer has, **When** provision runs, **Then** it stops before it applies anything and says why.

### User Story 3 - The approval names exactly what was approved (Priority: P2)

An auditor reads the approval log after a provision. The approval that wrote the workflows lists
each file's path, digest, template and revision, and the commit that carried them links back to
that approval.

**Why this priority**: the issue's acceptance asks for the exact workflow approved, through to the
audit record; hosted approvals use the same record.

**Independent Test**: after a provision with fakes, the `repo-write` approval record and the `git`
commit audit entry both carry the same artifacts list, and the commit entry names the approval's id.

### User Story 4 - OpsCrew checks that what runs is what was approved (Priority: P2)

After the pull request is merged, `opscrew verify` and `opscrew drift` read the workflow at the
deploy branch's tip on GitHub and compare its digest with the recorded one. A difference is a
finding: "the running workflow differs from the approved one", with the file named.

**Independent Test**: with a fake GitHub, a matching workflow passes, a changed one is reported, and
a Dependabot pin bump passes.

### User Story 5 - A user checks their copies against known issues (Priority: P2)

OpsCrew publishes an advisory for a fixed template problem, naming the affected template revisions
and the fixed release. A user runs `npx opscrew workflows check`. Without network access or
sending anything to OpsCrew, it lists each generated file as recognized, edited or unknown, with
its template and revision, and flags any revision the installed CLI knows is affected, saying to
run `npx opscrew provision` with the fixed release. Running the check again after that provision
shows the file as current.

**Independent Test**: with a fixture repository, the check lists each state, flags a revision from
the affected table, and passes after a re-render.

### User Story 6 - Managed-cloud workflows join the same path (Priority: P2)

On AWS, Azure and Google Cloud, the deploy workflow is written like every other one: through the
write approval, with pins carried, the marker and the pull request. Their actions are pinned to
commits with version comments, matching core's pins.

### Edge Cases

- A file with a marker from a newer OpsCrew than the one running: provision says so and leaves it
  unless the user approves the older render.
- A marker line edited or removed by hand: the file is read as having no marker, so it counts as
  recognized only when the rest equals the current render exactly (overwriting it loses nothing),
  else as unknown. A marker that still parses but whose digest no longer matches counts as edited.
- A repository that already mixes versions of one set (OpsCrew before 0.2.18 could commit that):
  `provision`, `drift` and `workflows check` name the files with their revisions and give the two
  ways out.
- A script that no workflow runs any more: listed in the approval, then removed and committed. An
  edited one stays and is named.
- CRLF line endings: ignored when hashing, as the existing comparison does.
- GitLab, Forgejo, Gitea and Azure DevOps: the marker, the classification and the check work the
  same; the after-merge check (User Story 4) says "not checked" there.
- The Dependabot config is the user's file once written (FR-1221): it gets no marker and keeps its
  current rule.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-6101**: Every generated workflow, deploy-step script and check script carries one marker
  line naming the generator version, the template id and revision, and a SHA-256 digest of the file
  without the marker, with pins normalized and CRLF ignored.
- **FR-6102**: Each template's revision is an integer in one table; a test fails when a template's
  rendered output changes without its revision changing.
- **FR-6103**: On re-render, an existing copy is classified as recognized, edited or unknown
  (research Q3). Recognized copies follow the normal write approval; edited and unknown copies
  need an approval that showed their unified diff, and declining keeps the file. Edited files are
  asked about once, before anything is written and before the shared approval for the other files.
- **FR-6110** (#749): A generated workflow and the scripts it runs are one set, taken from the
  rendered workflow and not from a list per Git host. When any file of a set is kept, none of the set
  is written or committed. OpsCrew never commits a kept file: the user's uncommitted edits stay
  theirs, and provision says when a kept file has some.
- **FR-6111** (#749): Before provision applies anything, it checks that a kept set does what the plan
  needs and nothing the plan dropped, from the set's text and not from its revision. It covers apps
  run with Docker Compose on a server the user has or one OpsCrew created at a cloud server provider;
  other targets get only the check for mixed versions.
- **FR-6104**: Approval requests and records for repository writes carry an optional `artifacts`
  list (path, digest, template, revision); the `git` commit audit entry carries the same list and
  the approval's id.
- **FR-6105**: `opscrew verify` and `opscrew drift` compare the digest of the workflow at the deploy
  branch's tip on GitHub with the recorded marker; a difference is a finding. Other platforms report
  "not checked".
- **FR-6106**: `opscrew workflows check` lists every generated file's state, template and revision
  offline, and flags revisions in the CLI's table of affected revisions with the fixed release and
  the repair (`npx opscrew provision`). It exits non-zero when a file is affected.
- **FR-6107**: The AWS, Azure and Google Cloud deploy workflows are written through the same write
  approval, pin carry and marker; their actions are pinned to commits with version comments, and a
  test keeps those pins equal to core's.
- **FR-6108**: Core keeps its templates' action pins current with Dependabot, through a dormant
  workflow file listing every pin, and a test that the pins table equals that file.
- **FR-6109**: The guide explains the marker, the states, the check and how to repair a copy; the
  release steps say when to bump a template revision and how an advisory names affected revisions.

### Key Entities

- **Marker**: `# opscrew: generator=<version> template=<id>@<revision> digest=sha256:<hex>` (a
  script's comment syntax for scripts).
- **Template revision table**: template id → revision integer.
- **Affected revisions table**: advisory id → affected template revisions, fixed release, summary.
- **Artifact**: `{ path, digest, template, revision }` on an approval and its commit entry.

## Success Criteria *(mandatory)*

- **SC-6101**: Every workflow kind in research R1 renders with a valid marker.
- **SC-6102**: A Dependabot-style pin bump never changes a file's state from recognized.
- **SC-6103**: No re-render overwrites an edited or unknown file without an approval that showed
  its diff.
- **SC-6104**: A second provision after a repair writes nothing and the check shows every file
  current.

## Out of scope

- Showing hosted approval records (opscrew-control-plane, hosted approvals); the core supplies the
  record format.
- Inventory across many repositories, assisted rollout and verification under an Enterprise
  agreement.
- Docker image pins kept current by Dependabot; GitHub's workflow lockfile.
- The disclosure policy (`SECURITY.md`, private vulnerability reporting): the founder's decision.
