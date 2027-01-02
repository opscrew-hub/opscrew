/**
 * What `opscrew release` asks its user to approve (feature 123, FR-12303), and the hash that binds the
 * answer: the app and environment, the server by its host key, the commit and the one it replaces, the
 * script that runs on the server, what was shown as different about the deployment files, where the
 * image is built and the public values it is built with.
 */
import type { ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, listText, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { SUPPORTED_LOCKFILES } from "@opscrew/secops";
import type { BuildPlace } from "./build/place";
import type { CommitLine, FileChange } from "./commit";
import type { FileDiff, RenderedCheck } from "./rendered";
import { harmless, shortCommit } from "./show";

/** Lines shown of a list whose rest Git shows; what decides about the server is never cut. */
const MOST_LINES = 200;

/** What the server runs now, as far as it and this computer know. */
export type Running =
  /** Nothing was released there yet. */
  | { kind: "nothing" }
  /** A version whose image doesn't name its commit: a pipeline's. */
  | { kind: "unnamed" }
  /** A commit that isn't on this computer, released over anyway (`--without-history`). */
  | { kind: "unknown"; commit: string }
  /** The server wasn't reached, and this computer knows of no signed release (`--without-history`). */
  | { kind: "unread" }
  | {
      kind: "known";
      commit: string;
      /** The server wasn't reached: the commit is the one of this signed release, the last one here. */
      assumed?: number;
      /** The commits that come, newest first. */
      added: CommitLine[];
      /** The commits that go, when the release goes back or to another branch. */
      removed: CommitLine[];
      changes: FileChange[];
    };

/** Everything an approval shows. */
export interface ReleaseFactsShown {
  plan: DeployPlan;
  environment: string;
  line: CommitLine;
  running: Running;
  /** The id of the last release that ran there, so an approval works once. */
  lastRun?: string;
  build: BuildPlace;
  /** The public values the build puts in the image. Of a secret one nothing is shown or bound. */
  values: Readonly<Record<string, string>>;
  /** The fingerprints of the server's pinned host key. */
  hostKeys: readonly string[];
  rendered: RenderedCheck;
  /** Said before the rest: what the user might not expect. */
  warnings: string[];
  /** The release is a tag the user signs, and the server starts it by itself (`--sign`). */
  signed?: SignedShown;
}

/** What the user is about to sign. */
export interface SignedShown {
  number: number;
  tag: string;
  action: "deploy" | "rollback";
  /** The random id of the server's deployment. */
  deployment: string;
  /** How many hours the server may take it. */
  hours: number;
  /** The keys that count there, `laptop SHA256:…` each. */
  keys: readonly string[];
  /** The repository at the Git host that the tag is pushed to. */
  repository: string;
}

/** Lockfiles that `opscrew scan` has no reader for, but a build installs from. */
const OTHER_LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "Pipfile.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "go.sum",
  "deno.lock",
  "mix.lock",
  "packages.lock.json",
  "gradle.lockfile",
];
const LOCKFILES = new Set<string>([...SUPPORTED_LOCKFILES, ...OTHER_LOCKFILES]);

/** True for a file that decides what runs on the server or goes into the image. */
function decides(path: string, plan: DeployPlan): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    path.startsWith("opscrew/") ||
    path === plan.app.dockerfile ||
    /^(?:Dockerfile|Containerfile)(?:\.|$)|\.(?:Dockerfile|dockerignore)$/i.test(name) ||
    LOCKFILES.has(name) ||
    /^requirements[^/]*\.txt$/i.test(name)
  );
}

/** The SHA-256 an approval of this release is bound to. */
export function releaseHash(facts: ReleaseFactsShown): string {
  const { plan, environment, line, running, build, rendered } = facts;
  return sha256Hex(
    canonicalJson({
      kind: "release",
      app: plan.app.name,
      environment,
      commit: line.commit,
      lastRun: facts.lastRun ?? null,
      running: [
        running.kind,
        ...("commit" in running ? [running.commit] : []),
        ...("assumed" in running ? [`signed ${running.assumed}`] : []),
      ],
      script: rendered.scriptSha256,
      build: build.place === "server" ? ["server", build.memoryMb] : ["computer"],
      values: sha256Hex(canonicalJson(facts.values)),
      server: [...facts.hostKeys].sort(),
      differing: sha256Hex(canonicalJson(rendered.differing)),
      known: sha256Hex(canonicalJson(rendered.known)),
      uncompared: sha256Hex(canonicalJson(rendered.uncompared?.files ?? [])),
      pins: rendered.ownPins,
      ...(facts.signed === undefined ? {} : { signed: { ...facts.signed } }),
    }),
  );
}

const WORDS: Readonly<Record<string, string>> = { A: "new", M: "changed", D: "deleted" };

const fileLine = ({ status, path }: FileChange) =>
  `  ${(WORDS[status.charAt(0)] ?? "changed").padEnd(8)}${harmless(path)}`;

const commitRow = ({ commit, date, author, subject }: CommitLine) =>
  `  ${shortCommit(commit)}  ${date}  ${harmless(author, 60)}: ${harmless(subject, 120)}`;

/** `rows` under `title`, the rest of a long list counted with the command that shows it. */
function list(title: string, rows: readonly string[], command?: string): string[] {
  if (rows.length === 0) return [];
  const shown = command === undefined ? rows : rows.slice(0, MOST_LINES);
  const more = rows.length - shown.length;
  return [
    "",
    `${title} (${rows.length}):`,
    ...shown,
    ...(more > 0 ? [`  … and ${more} more: \`${command}\` shows them all`] : []),
  ];
}

function runningLines(facts: ReleaseFactsShown): string[] {
  const { plan, line, running } = facts;
  switch (running.kind) {
    case "nothing":
      return ["Running now: nothing yet; this is the first release."];
    case "unnamed":
      return [
        "Running now: a version that doesn't say its commit (a pipeline deployed it), so OpsCrew can't list what changed since.",
      ];
    case "unknown":
      return [
        `Running now: ${shortCommit(running.commit)}, which isn't on this computer. You chose to release without the list of what changed since.`,
      ];
    case "unread":
      return [
        "Running now: not known, since this computer didn't reach the server and has no signed release. You chose to release without the list of what changed since.",
      ];
    case "known": {
      const { commit, added, removed, changes, assumed } = running;
      const range = `${shortCommit(commit)} ${shortCommit(line.commit)}`;
      const important = changes.filter(({ path }) => decides(path, plan));
      const rest = changes.filter(({ path }) => !decides(path, plan));
      return [
        assumed !== undefined
          ? `Running now: not read, since this computer didn't reach the server. The list is from ${shortCommit(commit)} on, the commit of signed release ${assumed}, the last one this computer has.`
          : commit === line.commit
            ? "Running now: this same commit. It is built and started again."
            : `Running now: ${shortCommit(commit)}`,
        ...list(
          "Commits that come with this release",
          added.map(commitRow),
          `git log ${range.replace(" ", "..")}`,
        ),
        ...list(
          "Commits that run now and GO AWAY with this release",
          removed.map(commitRow),
          `git log ${range.split(" ").reverse().join("..")}`,
        ),
        ...list(
          "Changes to opscrew/, the Dockerfile and lockfiles, which decide what runs on the server",
          important.map(fileLine),
        ),
        ...list("Other changed files", rest.map(fileLine), `git diff --stat ${range}`),
      ];
    }
  }
}

const RELEASE_TITLE = "Release ";

/** The end of a release's text: what it is good for, and its own hash. */
const RELEASE_TAIL =
  /\nThis approval works once: for this (?:commit|start)[^\n]*\nPlan hash: ([0-9a-f]{64})$/;

/**
 * True for a release's approval: a hash-bound `remote-exec` request titled `Release …` that ends with
 * its own hash. `--approve <hash>` grants it; one that needs the app's name typed (deployment files
 * that OpsCrew didn't write or couldn't compare) also takes `--confirm <name>`.
 */
export function isReleaseRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(RELEASE_TITLE) &&
    isPlanHash(request.planHash) &&
    RELEASE_TAIL.exec(request.details)?.[1] === request.planHash &&
    request.allowDestroy !== true
  );
}

/** What the signature is for, and where the tag goes. */
function signedLines({ signed }: ReleaseFactsShown): string[] {
  if (signed === undefined) return [];
  const { number, tag, hours, keys, repository } = signed;
  return [
    `Signed as:   release ${number} of this deployment, the tag ${tag}. Git on this computer signs it with your key once you approve.`,
    `             The server takes it only from ${listText(keys)}.`,
    `Good for:    ${hours} hours after you sign it, once`,
    `Pushed to:   ${harmless(repository)}, with the commits it doesn't have yet. Who can read the repository can read them.`,
    ...(signed.action === "rollback"
      ? [
          "Rollback:    the server starts the image it still has of this commit, or builds it again. The release command doesn't run, and the database stays as it is.",
        ]
      : []),
  ];
}

/** What the files that differ only in the proxy's addresses or its certificate's check mean. */
function knownLines({ known, proxy, provision }: RenderedCheck): string[] {
  if (known.length === 0) return [];
  const from = proxy === "" ? "the proxy in front of the app" : proxy;
  const unchecked = known.filter((file) => file.noClientCheck).map(({ path }) => harmless(path));
  const moved = known.flatMap(({ path, addresses }) =>
    addresses === undefined ? [] : [{ path, ...addresses }],
  );
  const row = (what: string, addresses: readonly string[]) =>
    addresses.length === 0 ? [] : [`    ${what}: ${addresses.join(", ")}`];
  return [
    ...(unchecked.length === 0
      ? []
      : [
          "",
          `WARNING: this release TURNS THE CLIENT-CERTIFICATE CHECK OFF. These files of the commit don't have it: ${unchecked.join(", ")}. The server then no longer checks that a request comes through ${from}. \`${provision}\` writes the files with the check.`,
        ]),
    ...(moved.length === 0
      ? []
      : [
          "",
          `WARNING: these files of the commit don't name the addresses on ${from}'s list now. The server trusts the addresses in them as ${from}'s. The list may have changed since the commit, or somebody may have added an address of their own: check that each one is ${from}'s before you release. \`${provision}\` writes the list of now.`,
          ...moved.flatMap(({ path, added, removed }) => [
            `  ${harmless(path)}`,
            ...row(`In the commit, NOT on ${from}'s list now`, added),
            ...row(`On ${from}'s list now, not in the commit`, removed),
            ...(added.length + removed.length === 0
              ? ["    The same addresses, in another order"]
              : []),
          ]),
        ]),
    "",
    "Lines with - are OpsCrew's, lines with + are the commit's:",
  ];
}

/** The request `opscrew release` shows. */
export function releaseRequest(facts: ReleaseFactsShown, planHash: string): ApprovalRequest {
  const { plan, environment, line, build, rendered, warnings, signed } = facts;
  const { differing, known, uncompared, ownPins } = rendered;
  const where =
    build.place === "server"
      ? `on the server, with at most ${build.memoryMb} MB of memory`
      : "on this computer, and sent to the server over SSH";
  const values = Object.keys(facts.values).sort();
  const shownDiff = ({ diff }: FileDiff) => [
    "",
    ...diff.split("\n").map((text) => harmless(text, Number.POSITIVE_INFINITY)),
  ];
  const details = [
    `Commit:      ${line.commit}`,
    `             ${harmless(line.subject)}`,
    `             ${harmless(line.author, 100)}, ${line.date}`,
    ...signedLines(facts),
    `Built:       ${where} (${build.why})`,
    ...("slow" in build && build.slow !== undefined ? [`             ${build.slow}`] : []),
    ...(values.length === 0
      ? []
      : [
          `Values:      ${values.map((name) => harmless(name, 100)).join(", ")} (public build values: they are in the image, and this approval is for the ones set now)`,
        ]),
    `Server:      ${facts.hostKeys.length === 0 ? "no host key is pinned for it" : `host key ${facts.hostKeys.join(", ")}`}`,
    `Script:      SHA-256 ${rendered.scriptSha256}`,
    ...warnings.map((warning) => `Note: ${warning}`),
    "",
    ...runningLines(facts),
    ...list(
      "Images the repository pins to other versions than this OpsCrew does",
      ownPins.map((pin) => `  ${harmless(pin)}`),
    ),
    ...(differing.length === 0
      ? []
      : [
          "",
          "WARNING: these deployment files of the commit are NOT what this OpsCrew writes for its plan. They run on your server. If you or an older OpsCrew didn't make these changes, somebody else did: don't release.",
          "Lines with - are OpsCrew's, lines with + are the commit's:",
          ...differing.flatMap(shownDiff),
        ]),
    ...knownLines(rendered),
    ...known.flatMap(shownDiff),
    ...(uncompared === undefined
      ? []
      : [
          "",
          `NOT COMPARED: these deployment files name the public addresses of ${rendered.proxy}, which this computer could not read (${uncompared.why}). So OpsCrew can't say whether they are what it writes. Release again once it can read them, or check the lines yourself: besides addresses, nothing should differ.`,
          "Lines with - are OpsCrew's without those addresses, lines with + are the commit's:",
          ...uncompared.files.flatMap(shownDiff),
        ]),
    "",
    signed === undefined
      ? "This approval works once: for this commit, built there with these values, on this server, over what it runs now."
      : `This approval works once: for this commit, signed as release ${signed.number}.`,
    `Plan hash: ${planHash}`,
  ];
  return {
    kind: "remote-exec",
    title: `${RELEASE_TITLE}${shortCommit(line.commit)} of ${plan.app.name} to ${environment}${signed === undefined ? "" : `${signed.action === "rollback" ? " again, as a rollback" : ""}, signed as number ${signed.number}`}`,
    details: details.join("\n"),
    planHash,
    // Also when nothing could be said about a file: then nobody compared it.
    ...(differing.length === 0 && known.length === 0 && uncompared === undefined
      ? {}
      : { confirmPhrase: plan.app.name }),
  };
}
