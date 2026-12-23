/**
 * `opscrew shares export|request|join` (feature 095): a second app joins the server OpsCrew created
 * for a first app without the first app's folder, from a terminal or from a GitHub Actions run
 * (041). `export` (the first app's project) writes the server's facts to a file outside the
 * repository, or in a run seals them to the second app's repository's Actions secrets public key
 * in the run report; `request` (the second app's project) makes its join request; `join` (the
 * first app's project) authorizes the request's deploy key on the server with a host plan approved
 * by its hash. None of them prints the server's address.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  describeHostPlan,
  exportFacts,
  joinPhase,
  joinRequest,
  readJoinRequest,
  sealFacts,
  writeFactsFile,
  writeRequestFile,
} from "@opscrew/agents";
import { approvalDecision, isActionsRun, isPlanHash, listText, OpsCrewError } from "@opscrew/core";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { quietReporter } from "../reporter";
import { printPlanHashes, refusePlanOnlyWithApprove } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { printNextSteps } from "../ui/output";

interface ExportFlags extends AppEnvFlags {
  out?: string;
  sealFor?: string;
  sealKeyId?: string;
  sealKey?: string;
}

interface RequestFlags extends AppEnvFlags {
  out?: string;
}

interface JoinFlags extends AppEnvFlags {
  request: string;
  planOnly?: boolean;
  approve?: string;
}

/** A GitHub repository as `owner/repo`, as the run report takes a secret's `repository` place. */
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** The reports' next steps (contracts/commands.md). */
const EXPORT_NEXT =
  "Give the facts to the second app's project, then run `opscrew interview` there and answer the server question with them.";
const JOIN_NEXT = "Run `opscrew design` and `opscrew provision` in the second app's project.";

/** `request`'s next step, in the project of the first app `first` (its name, quoted). */
const requestNext = (first: string) =>
  `Run \`opscrew shares join\` in the project of ${first} with this request, then approve its plan.`;

/** Where `export` puts the facts: a file (a terminal) or sealed for a repository (a run). */
type ExportTo = { out: string } | { repository: string; keyId: string; key: string };

/** A refusal of the flags, before anything is read. */
function refused(message: string, hint: string): OpsCrewError {
  return new OpsCrewError("INVALID_INPUT", `${message} Nothing was changed.`, { hint });
}

/**
 * Where `export` puts the facts, by contracts/commands.md's table: from a terminal `--out` is
 * required and every `--seal-*` refused, and a relative `--out` is taken from the current folder
 * as `join --request` takes its file; in a GitHub Actions run `--out` is refused (the facts
 * would lie in plain text in the run's workspace) and `--seal-for` (`owner/repo`), `--seal-key-id`
 * and `--seal-key` are required, with a run report to carry the sealed box.
 */
function exportTo(ctx: CliContext, flags: ExportFlags): ExportTo {
  const out = flags.out?.trim();
  const seal = [
    ["--seal-for", flags.sealFor?.trim()],
    ["--seal-key-id", flags.sealKeyId?.trim()],
    ["--seal-key", flags.sealKey?.trim()],
  ] as const;
  if (!isActionsRun(ctx.env)) {
    const given = seal.filter(([, value]) => value !== undefined).map(([flag]) => flag);
    if (given.length > 0) {
      throw refused(
        `${listText(given)} ${given.length === 1 ? "goes" : "go"} only with a GitHub Actions run, which seals the server's facts for the second app's repository.`,
        "From a terminal, pass --out <file> with a file outside the repository folder instead.",
      );
    }
    if (out === undefined || out === "") {
      throw refused(
        "From a terminal, `opscrew shares export` needs --out <file>, the file it writes the server's facts to.",
        "Pass --out <file> with a file outside the repository folder, for example in your home folder, and run the command again.",
      );
    }
    return { out: path.resolve(ctx.cwd, out) };
  }
  if (out !== undefined) {
    throw refused(
      "--out is refused in a GitHub Actions run: the server's facts hold its address, and a file would leave them in plain text in the run's workspace.",
      "Pass --seal-for <owner/repo>, --seal-key-id and --seal-key, the second app's repository and its Actions secrets public key, to seal them into the run report instead.",
    );
  }
  const missing = seal.filter(([, value]) => value === undefined || value === "");
  if (missing.length > 0) {
    throw refused(
      `In a GitHub Actions run, \`opscrew shares export\` needs ${listText(missing.map(([flag]) => flag))}: the second app's repository and its Actions secrets public key, which the server's facts are sealed to.`,
      "Pass --seal-for <owner/repo>, --seal-key-id <id> and --seal-key <base64>, from GitHub's secrets public-key API of the second app's repository, and run again.",
    );
  }
  const [repository = "", keyId = "", key = ""] = seal.map(([, value]) => value);
  if (!REPOSITORY.test(repository)) {
    throw refused(
      "--seal-for takes a repository on GitHub as owner/repo, and what it was given is not one.",
      "Pass --seal-for <owner/repo>, for example --seal-for example/inventory, and run again. The facts can be sealed only for a repository on GitHub: when the second app's is on another Git host, run `opscrew shares export --out <file>` in a terminal on your computer instead.",
    );
  }
  if (ctx.report === undefined) {
    throw refused(
      "In a GitHub Actions run the sealed facts go only into the run report, and this run writes none.",
      "Pass --report <path> (or set OPSCREW_REPORT_PATH) and run again.",
    );
  }
  return { repository, keyId, key };
}

/** `opscrew shares export`: the server's facts of this project's app, to a file or sealed. */
async function exportCommand(ctx: CliContext, flags: ExportFlags): Promise<void> {
  const to = exportTo(ctx, flags);
  const { app, name } = await chooseEnvironment(ctx, flags, "shares export");
  const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
  const facts = await exportFacts(deps);
  const first = `"${facts.plan.app.name}"`;
  if ("out" in to) {
    const file = await writeFactsFile(deps.paths, to.out, facts);
    ctx.stdout(
      `Wrote the facts of the server of ${first} to ${file}. They hold the server's address: keep the file out of every repository, and delete it once the second app's interview has read it.\n`,
    );
    ctx.report?.setSummary(`Wrote the facts of the server of ${first} to a file on this computer.`);
  } else {
    const secret = await sealFacts(facts, to);
    ctx.report?.addSealedSecret(secret);
    ctx.stdout(
      `Sealed the facts of the server of ${first} to the Actions secrets public key of ${to.repository}, as the secret ${secret.name} in the run report.\n`,
    );
    ctx.report?.setSummary(
      `Sealed the facts of the server of ${first} for the repository ${to.repository}.`,
    );
  }
  ctx.report?.addNextStep(EXPORT_NEXT);
  printNextSteps(ctx, [EXPORT_NEXT]);
}

/**
 * `opscrew shares request`: the join request of this project's app, written to `--out` (a relative
 * one taken from the current folder) or printed (then standard output holds only its JSON, and the
 * next step goes to standard error).
 */
async function requestCommand(ctx: CliContext, flags: RequestFlags): Promise<void> {
  const out = flags.out?.trim() || undefined;
  const { app, name } = await chooseEnvironment(ctx, flags, "shares request");
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    ...(out === undefined ? { reporter: quietReporter(ctx.reporter) } : {}),
  });
  const request = await joinRequest(deps);
  ctx.report?.setJoinRequest(request);
  const first = `"${request.first.name}"`;
  const next = requestNext(first);
  ctx.report?.setSummary(`Made the join request of "${request.app}" for the server of ${first}.`);
  ctx.report?.addNextStep(next);
  if (out === undefined) {
    ctx.stdout(`${JSON.stringify(request, null, 2)}\n`);
    ctx.stderr(`\nNext: ${next}\n`);
    return;
  }
  const file = await writeRequestFile(deps.paths, path.resolve(ctx.cwd, out), request);
  ctx.stdout(`Wrote the join request of "${request.app}" to ${file}.\n`);
  printNextSteps(ctx, [next]);
}

/** The text of `--request`: the request itself when it starts with `{`, else its file's. */
async function requestText(
  ctx: CliContext,
  given: string,
): Promise<{ text: string; source: string }> {
  if (given.startsWith("{")) return { text: given, source: "--request" };
  const file = path.resolve(ctx.cwd, given);
  try {
    return { text: await readFile(file, "utf8"), source: file };
  } catch {
    throw refused(
      `The join request file ${file} could not be read.`,
      "Check the path, or pass the request itself as --request '<its JSON>', and run the command again.",
    );
  }
}

/**
 * `opscrew shares join`: authorizes the deploy key of the second app that sent `--request` on this
 * project's app's server. `--plan-only` shows the plan and its hash and records it in the run
 * report (its title, and details naming the repository, the key's fingerprint and what the key
 * can reach); `--approve <hash>` applies only that plan.
 */
async function joinCommand(ctx: CliContext, flags: JoinFlags): Promise<void> {
  const approve = flags.approve?.trim();
  if (approve !== undefined && !isPlanHash(approve)) {
    throw refused(
      "--approve expects the 64-character SHA-256 hash of the join plan an earlier run showed.",
      "Run `opscrew shares join --request <the join request> --plan-only` to see the plan and its hash.",
    );
  }
  refusePlanOnlyWithApprove(
    flags.planOnly,
    approve,
    "opscrew shares join --request <the join request>",
  );
  const given = flags.request.trim();
  const { text, source } = await requestText(ctx, given);
  const request = readJoinRequest(text, source);
  const { app, name, flag } = await chooseEnvironment(ctx, flags, "shares join");
  const planOnly = flags.planOnly === true;
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    approveHashes: approve === undefined ? [] : [approve],
    ...(planOnly ? { planOnly: true } : {}),
  });
  const provision = servicesOf(ctx).provision;
  const outcome = await joinPhase(deps, request, {
    ...(planOnly ? { planOnly: true } : {}),
    services: {
      ...(provision?.remote === undefined ? {} : { remote: provision.remote }),
      ...(provision?.own?.host === undefined ? {} : { host: provision.own.host }),
    },
  });
  const server = `the server of "${request.first.name}"`;
  const joining = `"${request.app}" from ${request.repository}`;
  if (planOnly && outcome.plan.steps.some((step) => step.state === "change")) {
    // Recorded with joinPhase's own words, so the report shows what the approval would show.
    ctx.report?.recordApproval(
      {
        kind: "host-apply",
        title: `Let ${joining} log in to ${server} with its own deploy key`,
        details: describeHostPlan(outcome.plan, outcome.hash, server),
        planHash: outcome.hash,
      },
      approvalDecision(deps.clock, "--plan-only flag", false, {
        reason: "Stopped before applying (--plan-only).",
      }),
    );
    const sent = source === "--request" ? "<the same join request>" : given;
    printPlanHashes(
      ctx,
      [{ label: `host plan for ${server}`, hash: outcome.hash }],
      `opscrew shares join${flag} --request ${sent} --approve ${outcome.hash}`,
    );
    ctx.report?.setSummary(`Planned letting ${joining} log in to ${server}.`);
    return;
  }
  if (outcome.applied) {
    const done = `Authorized the deploy key of ${joining} on ${server}.`;
    ctx.report?.addChange(done);
    ctx.report?.setSummary(done);
  } else {
    ctx.report?.setSummary(`The deploy key of ${joining} is already on ${server}.`);
    // An applied join already said it (joinPhase's success line).
    printNextSteps(ctx, [JOIN_NEXT]);
  }
  ctx.report?.addNextStep(JOIN_NEXT);
}

/**
 * Registers `opscrew shares export|request|join` (feature 095). None of them is local-only: each
 * runs from a terminal or in a GitHub Actions run, with `--report` (041).
 */
export function register(program: Command, ctx: CliContext): void {
  const shares = program
    .command("shares")
    .description(
      "Put a second app on the server OpsCrew created for a first app without that app's folder on this computer: export the server's facts, make the second app's join request, and let it join",
    );
  const exporting = shares
    .command("export")
    .description(
      "In the first app's project: write the server's facts for the second app's interview (from a terminal to a file outside the repository; in GitHub Actions sealed for the second app's repository). Changes nothing",
    )
    .option(
      "--out <file>",
      "From a terminal: the file to write the facts to, outside the repository folder",
    )
    .option(
      "--seal-for <owner/repo>",
      "In GitHub Actions: the second app's repository, whose Actions secrets public key seals the facts",
    )
    .option("--seal-key-id <id>", "In GitHub Actions: that repository's secrets public key ID")
    .option(
      "--seal-key <base64>",
      "In GitHub Actions: that repository's base64 secrets public key",
    );
  addEnvOption(exporting).action((flags: ExportFlags) => exportCommand(ctx, flags));
  const requesting = shares
    .command("request")
    .description(
      "In the second app's project, after its interview took the server's facts: make its deploy key if needed and the join request for the first app's project",
    )
    .option(
      "--out <file>",
      "Write the request to this file, outside the repository folder (default: print it)",
    );
  addEnvOption(requesting).action((flags: RequestFlags) => requestCommand(ctx, flags));
  const joining = shares
    .command("join")
    .description(
      "In the first app's project: let the second app log in to the server with its own deploy key, a host plan you approve by its hash",
    )
    .requiredOption(
      "--request <file or JSON>",
      "The second app's join request: its file, or the request itself (a value starting with {)",
    )
    .option("--plan-only", "Show the join plan and its hash without changing anything")
    .option(
      "--approve <hash>",
      "In a script: apply exactly the join plan with this hash, which an earlier run showed",
    );
  addEnvOption(joining).action((flags: JoinFlags) => joinCommand(ctx, flags));
}
