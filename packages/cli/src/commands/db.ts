import {
  isPromotionEnding,
  promoteReplica,
  type ReplicaCommandOptions,
  type RetirePostgresSourceOptions,
  rebuildReplica,
  retirePostgresSource,
} from "@opscrew/agents";
import type { ApprovalHandler, ApprovalRequest, Clock } from "@opscrew/contracts";
import { approvalDecision, isPlanHash, OpsCrewError } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { FlagConfirmation, hashListed } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { refusePlanOnlyWithApprove, runApprovalPlanOnly } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment, givenFlags } from "../ui/environment";

interface ReplicaFlags extends AppEnvFlags {
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, the hash an earlier run showed. */
  approve?: string;
  /** `--confirm <server>`: in a script, the standby's server name, typed to approve it. */
  confirm?: string;
  /** `--confirm-off <server>`: promote only, the old primary's server, confirmed off. */
  confirmOff?: string;
}

interface DbCommand {
  command: string;
  hash: string;
  what: string;
  run: (
    deps: ReturnType<typeof createPhaseDeps>,
    options: ReplicaCommandOptions & RetirePostgresSourceOptions,
  ) => Promise<unknown>;
}

const PROMOTE: DbCommand = {
  command: "opscrew db promote",
  hash: "promotion",
  what: "promoting the standby",
  run: promoteReplica,
};

const REBUILD: DbCommand = {
  command: "opscrew db replica rebuild",
  hash: "rebuild",
  what: "copying the standby again",
  run: rebuildReplica,
};

const RETIRE_SOURCE: DbCommand = {
  command: "opscrew db retire-source",
  hash: "source retirement",
  what: "retiring retained PostgreSQL rebuild artifacts",
  run: retirePostgresSource,
};

/** `text` with each `--confirm <name>` it names as `--confirm-off <name>`. */
const asConfirmOff = (text: string) => text.replace(/--confirm (?=\S)/g, "--confirm-off ");

/** A request that deletes something and needs a name typed: the ones these commands ask. */
const typedRequest = (request: ApprovalRequest) =>
  request.kind === "remote-exec" &&
  request.allowDestroy === true &&
  request.confirmPhrase !== undefined;

/**
 * The run's approvals: destroy-grade, typed. In a terminal each name is typed; in a script the
 * first (the standby's server) is `--confirm <server>` and the second, asked only when a
 * promotion can't reach the old primary, `--confirm-off <server>`, each only with `--approve`
 * and the hash, which the request shows first. `--yes` never approves them. The end of a promotion
 * that stopped part way changes no data, so in a script `--approve` with its own hash is enough.
 */
function replicaApprovals(
  ctx: CliContext,
  spec: DbCommand,
  flags: {
    confirm: string | undefined;
    confirmOff: string | undefined;
    approve: string | undefined;
  },
): (base: ApprovalHandler, clock: Clock) => ApprovalHandler {
  return (base, clock) => {
    const typed = (name: string | undefined, what: string, print: (text: string) => void) =>
      new FlagConfirmation(base, {
        kinds: ["remote-exec"],
        what,
        names: name === undefined ? [] : [name],
        hashes: flags.approve === undefined ? [] : [flags.approve],
        interactive: ctx.isInteractive,
        print,
        clock,
        showInScript: true,
      });
    const first = typed(flags.confirm, spec.what, ctx.stdout);
    const off = typed(flags.confirmOff, "confirming the old primary's server is off", (text) =>
      ctx.stdout(asConfirmOff(text)),
    );
    /** The first typed approval (the standby's server) was asked: the next is the old server's. */
    let typedOnce = false;
    return {
      async request(request) {
        if (!typedRequest(request)) {
          const given = flags.approve === undefined ? [] : [flags.approve];
          if (
            ctx.isInteractive ||
            !isPromotionEnding(request) ||
            !hashListed(given, request.planHash)
          ) {
            return first.request(request);
          }
          ctx.stdout(`  ✓ ${request.title} (approved with --approve)\n`);
          return approvalDecision(clock, "--approve flag", true);
        }
        if (!typedOnce) {
          typedOnce = true;
          return first.request(request);
        }
        const decision = await off.request(request);
        return decision.reason === undefined
          ? decision
          : { ...decision, reason: asConfirmOff(decision.reason) };
      },
    };
  };
}

/**
 * Refuses flags that don't go together, before any work (exit code 2), and returns the trimmed
 * `--approve` hash.
 */
function checkFlags(spec: DbCommand, flags: ReplicaFlags, command: string): string | undefined {
  const approve = flags.approve?.trim();
  if (approve !== undefined && !isPlanHash(approve)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--approve expects the 64-character SHA-256 ${spec.hash} hash an earlier run showed.`,
      { hint: `Run \`${command} --plan-only\` to see the plan and its hash.` },
    );
  }
  refusePlanOnlyWithApprove(flags.planOnly, approve, command);
  return approve;
}

/** Runs `spec` for the database `raw` (the only one with a replica when not given) with `flags`. */
async function runReplicaCommand(
  ctx: CliContext,
  spec: DbCommand,
  raw: string | undefined,
  flags: ReplicaFlags,
): Promise<void> {
  const db = raw?.trim() || undefined;
  const command = `${spec.command}${db === undefined ? "" : ` ${db}`}${givenFlags(flags)}`;
  const approve = checkFlags(spec, flags, command);
  const { app, name } = await chooseEnvironment(ctx, flags, spec.command.replace(/^opscrew /, ""));
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    ...(flags.planOnly === true ? { planOnly: true } : {}),
    wrapApprovals: replicaApprovals(ctx, spec, {
      confirm: flags.confirm?.trim(),
      confirmOff: flags.confirmOff?.trim(),
      approve,
    }),
  });
  const plan = await readArtifact("plan", deps.paths.files.plan).catch(() => undefined);
  if (plan?.target.provider === "kubernetes") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `\`${spec.command}\` applies only to OpsCrew-managed PostgreSQL servers, and this environment deploys to a Kubernetes cluster with an external database. Nothing was changed.`,
      {
        hint: "Manage failover, replicas, and backups through your external database provider.",
      },
    );
  }
  const services = servicesOf(ctx).provision;
  const options: ReplicaCommandOptions = {
    ...(db === undefined ? {} : { db }),
    ...(services === undefined ? {} : { services }),
  };
  await runApprovalPlanOnly(ctx, flags.planOnly, () => spec.run(deps, options));
}

/** The command's line in `opscrew --help`, and the first line of its own help. */
const SUMMARY =
  "PostgreSQL operations: promote a standby (db promote), rebuild it (db replica rebuild), or retire rebuild archives (db retire-source)";

/** `--plan-only`, `--approve <hash>` and `--confirm <server>`, which both commands take. */
function addApprovalOptions(command: Command, hash: string): Command {
  return command
    .argument(
      "[db]",
      "The database, as opscrew/plan.yaml names it (needed only when several have a replica)",
    )
    .option(
      "--plan-only",
      `Show the plan, its ${hash} hash and the server name to type, changing nothing`,
    )
    .option(
      "--approve <hash>",
      `In a script: run exactly the plan with this ${hash} hash, which an earlier run showed`,
    )
    .option(
      "--confirm <server>",
      "In a script, with --approve: the standby's server name as opscrew/plan.yaml names it, typed to approve it",
    );
}

/**
 * `opscrew db` (feature 057, design 8.):
 * - `opscrew db promote [<db>]`: the app switched to its database's standby through one plan
 *   approved by its hash, typing the standby's server name (and the old primary's server name,
 *   `--confirm-off`, when it can't be reached to stop it);
 * - `opscrew db replica rebuild [<db>]`: the standby's data deleted and copied again from the
 *   primary, typing the standby's server name.
 * Destroy-grade: a terminal asks for each name; a script gives `--confirm` (and `--confirm-off`)
 * with `--approve <hash>`, which an earlier run showed; `--yes` never approves it. Exit codes: 0
 * done (or planned with `--plan-only`), 1 refused or not approved, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const db = program
    .command("db")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "Each is a plan you approve by its hash, typing the target name as",
        "opscrew/plan.yaml names it; in a script, --confirm <name> with --approve <hash>.",
      ].join("\n"),
    );

  addEnvOption(
    addApprovalOptions(
      db
        .command("promote")
        .summary("Make the standby the primary and point the app at it")
        .description(
          "Make the standby the primary and point the app at it: the deploys pause, the old primary is stopped for good, the standby is promoted and checked, the app's env files are rewritten and its processes restarted, its health is checked, and opscrew/plan.yaml is rewritten. Run `opscrew provision` afterwards to publish the files and resume the deploys.",
        ),
      "promotion",
    ).option(
      "--confirm-off <server>",
      "In a script, when the old primary's server can't be reached: its name, typed to confirm it is off",
    ),
  )
    .addHelpText(
      "after",
      [
        "",
        "  opscrew db promote --plan-only                          the plan and its hash",
        "  opscrew db promote --approve <hash> --confirm standby   promote in a script",
      ].join("\n"),
    )
    .action((raw: string | undefined, flags: ReplicaFlags) =>
      runReplicaCommand(ctx, PROMOTE, raw, flags),
    );

  addEnvOption(
    addApprovalOptions(
      db
        .command("replica")
        .description("The standby: rebuild copies it again from the primary")
        .command("rebuild")
        .summary("Delete the standby's data and copy the primary again")
        .description(
          "Delete the standby's data and copy the primary again: after a promotion (the old primary becomes the standby), or when it fell too far behind (its slot is lost).",
        ),
      "rebuild",
    ),
  )
    .addHelpText(
      "after",
      [
        "",
        "  opscrew db replica rebuild --plan-only                           the plan and its hash",
        "  opscrew db replica rebuild --approve <hash> --confirm <server>   rebuild in a script",
      ].join("\n"),
    )
    .action((raw: string | undefined, flags: ReplicaFlags) =>
      runReplicaCommand(ctx, REBUILD, raw, flags),
    );

  addEnvOption(
    db
      .command("retire-source")
      .summary("Remove retained pre-cutover PostgreSQL rebuild folders and archives")
      .description(
        "Remove retained pre-cutover PostgreSQL rebuild folders and archives after a pgvector generation cutover has been verified live. Refuses if the new generation is not verified live or a rebuild checkpoint or deploy pause is still open.",
      )
      .argument(
        "[db]",
        "The database, as opscrew/plan.yaml names it (needed only when several have a migrated generation)",
      )
      .option(
        "--plan-only",
        "Show the folders and archives to remove, their sizes, the source retirement hash and the database name to type, changing nothing",
      )
      .option(
        "--approve <hash>",
        "In a script: run exactly the plan with this source retirement hash, which an earlier run showed",
      )
      .option(
        "--confirm <db>",
        "In a script, with --approve: the database name as opscrew/plan.yaml names it, typed to approve permanent removal",
      ),
  )
    .addHelpText(
      "after",
      [
        "",
        "  opscrew db retire-source --plan-only                        the plan, sizes and hash",
        "  opscrew db retire-source --approve <hash> --confirm db      retire in a script",
      ].join("\n"),
    )
    .action((raw: string | undefined, flags: ReplicaFlags) =>
      runReplicaCommand(ctx, RETIRE_SOURCE, raw, flags),
    );
}
