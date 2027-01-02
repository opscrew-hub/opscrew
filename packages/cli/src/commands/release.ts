import { changeSigningKeys, releaseApp, releaseSigned, startAgain } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { checkConfirmName, FlagConfirmation } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps } from "../deps";
import { collect, refusePlanOnlyWithApprove, runApprovalPlanOnly } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { checkApproveFlags } from "./provision";

interface ReleaseFlags extends AppEnvFlags {
  /** `--again`: start the running version once more with the values its server has now. */
  again?: boolean;
  /** `--sign`: sign a tag for the release, which the app's server picks up by itself. */
  sign?: boolean;
  /** `--build server|computer`: where the image is built. */
  build?: string;
  /** `--build-memory <MB>`: the limit of a build on the server. */
  buildMemory?: string;
  /** `--without-history`: release although the running commit isn't on this computer. */
  withoutHistory?: boolean;
  /** `--plan-only`: print the plan and its SHA-256 hash without changing anything. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the plan with this SHA-256 hash, once. */
  approve?: string[];
  /** `--confirm <app name>`: approve deployment files that OpsCrew didn't write, in a script. */
  confirm?: string;
}

interface KeysFlags extends AppEnvFlags {
  /** `--add <name>`: a key that may sign releases from now on, by the name it gets. */
  add?: string;
  /** `--key <file>`: the `.pub` file of the key to add. */
  key?: string;
  /** `--remove <name>`: a key that may no longer release. */
  remove?: string;
  /** `--off`: no signed releases any more. */
  off?: boolean;
  /** `--plan-only`: print the host plan and its SHA-256 hash without changing anything. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the host plan with this SHA-256 hash, once. */
  approve?: string[];
}

/** Where `--build` says to build; undefined without it. */
function buildPlace(value: string | undefined): "server" | "computer" | undefined {
  if (value === undefined || value === "server" || value === "computer") return value;
  throw new OpsCrewError("INVALID_INPUT", "--build takes `server` or `computer`.", {
    hint: "Leave it out to let OpsCrew choose by the server's free memory.",
  });
}

/** The megabytes of `--build-memory`; the phase checks the amount. */
function buildMemory(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return /^\d{1,7}$/.test(value.trim()) ? Number(value) : Number.NaN;
}

/** Registers `opscrew release` (feature 123, FR-12303). */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("release")
    // Options after a subcommand's name are the subcommand's (`release keys --approve <hash>`).
    .enablePositionalOptions()
    .summary("Release a commit from this computer, for an environment no pipeline deploys")
    .description(
      [
        "Release a commit from this computer, for an environment no pipeline deploys",
        "(environment.runner: none).",
        "",
        "Shows the commit, every commit and changed file since the version that runs, and the",
        "changes to opscrew/, the Dockerfile and lockfiles apart from the rest, all read from the",
        "repository on this computer. After your approval it builds the image on the server (or on",
        "this computer when the server has too little memory free), starts it there and follows it.",
        "A lost connection doesn't stop a release: run the command again to follow it.",
        "",
        "With --sign (environment.signedReleases) it shows the same, then Git on this computer signs a",
        "tag for the release with your key and pushes it. The app's server finds it within a minute,",
        "checks it and releases the commit, so this computer needs no way to the server. When it has",
        "one, it follows the release.",
        "",
        "With --again it builds nothing: it starts the version that runs once more, with the values",
        "its server has now, as after a changed value.",
      ].join("\n"),
    )
    .argument("[commit]", "The commit, branch or tag to release (default: the one checked out)")
    .option(
      "--again",
      "Build nothing: start the running version again with the values its server has now",
    )
    .option(
      "--sign",
      "Sign a tag for the release with your key and push it: the app's server releases it by itself",
    )
    .option("--build <place>", "Where to build the image: server or computer (default: by memory)")
    .option("--build-memory <MB>", "The most memory a build on the server may use (default: 2048)")
    .option(
      "--without-history",
      "Release although the running commit isn't on this computer, without the list of changes",
    )
    .option("--plan-only", "Show the release and its SHA-256 hash without changing anything")
    .option(
      "--approve <hash>",
      "In a script: approve the release with this SHA-256 hash (it works once)",
      collect,
    )
    .option(
      "--confirm <name>",
      "In a script: type the app's name to release deployment files OpsCrew didn't write (with --approve <hash>)",
    );

  addEnvOption(command).action(async (commit: string | undefined, flags: ReleaseFlags) => {
    const cmd = "opscrew release";
    const hashes = checkApproveFlags("release", flags);
    refusePlanOnlyWithApprove(flags.planOnly, hashes, cmd);
    const place = buildPlace(flags.build?.trim());
    const memoryMb = buildMemory(flags.buildMemory);
    const again = flags.again === true;
    if (
      again &&
      (commit !== undefined ||
        flags.sign === true ||
        flags.withoutHistory === true ||
        place !== undefined ||
        memoryMb !== undefined)
    ) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--again starts the version that runs, without a build: it takes no commit and no option of a release.",
        { hint: "Leave --again out to release a commit." },
      );
    }
    if (flags.sign === true && (place !== undefined || memoryMb !== undefined)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "With --sign the server builds the image by itself, within the limits it was set up with: --build and --build-memory don't go with it.",
        {
          hint: "Change environment.signedReleases.buildMemoryMb in opscrew/plan.yaml, then run `opscrew provision`. Or release over SSH, without --sign.",
        },
      );
    }
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "release");
    const confirm = flags.confirm?.trim();

    const deps = createPhaseDeps(ctx, {
      ai: false,
      app,
      environment: name,
      approveHashes: hashes,
      ...(flags.planOnly === true
        ? { planOnly: true }
        : {
            wrapApprovals: (base, clock) =>
              new FlagConfirmation(base, {
                kinds: ["remote-exec"],
                what: "the release",
                names: confirm === undefined || confirm === "" ? [] : [confirm],
                hashes,
                interactive: ctx.isInteractive,
                print: ctx.stdout,
                clock,
                showInScript: true,
              }),
          }),
    });
    if (confirm !== undefined) {
      const plan = await readArtifact("plan", deps.paths.files.plan);
      checkConfirmName(
        confirm,
        plan.app.name,
        "the app's name",
        `To release deployment files OpsCrew didn't write in a script, run \`opscrew release${flag} --approve <hash> --confirm ${plan.app.name}\`.`,
      );
    }

    const approval = {
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      ...(hashes.length > 0 ? { approved: hashes } : {}),
    };
    const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      again
        ? startAgain(deps, approval)
        : flags.sign === true
          ? releaseSigned(deps, {
              ...(commit === undefined ? {} : { commit }),
              ...(flags.withoutHistory === true ? { withoutHistory: true } : {}),
              ...approval,
            })
          : releaseApp(deps, {
              ...(commit === undefined ? {} : { commit }),
              build: {
                ...(place === undefined ? {} : { place }),
                ...(memoryMb === undefined ? {} : { memoryMb }),
              },
              ...(flags.withoutHistory === true ? { withoutHistory: true } : {}),
              ...approval,
            }),
    );
    if (result === undefined) return;
    if (result.changed) ctx.report?.addChange(result.summary);
    const nextStep = `run \`opscrew status${flag}\` to see how the app runs.`;
    ctx.report?.addNextStep(nextStep);
    printNextSteps(ctx, [nextStep]);
  });
  registerKeys(command, ctx);
}

/** Registers `opscrew release keys` (feature 123, FR-12315). */
function registerKeys(release: Command, ctx: CliContext): void {
  const command = release
    .command("keys")
    .summary("Change who may sign the releases that the app's server picks up by itself")
    .description(
      [
        "Change who may sign the releases that the app's server picks up by itself",
        "(environment.signedReleases). Each key is a public key; the private one never leaves its",
        "computer or security key.",
        "",
        "A change goes straight to the app's server, after your approval, and asks the Git host",
        "nothing, so a stolen key is out at once. Without an option it brings the server in line with",
        "opscrew/plan.yaml. The first key only goes into the plan; `opscrew provision` then sets the",
        "signed releases up.",
      ].join("\n"),
    )
    .option("--add <name>", "Let a key release, under this name, such as laptop")
    .option(
      "--key <file>",
      "The .pub file of the key to add (default: the key Git signs with here)",
    )
    .option("--remove <name>", "No longer let this key release")
    .option("--off", "End the signed releases; `opscrew release` works on")
    .option("--plan-only", "Show the host plan and its SHA-256 hash without changing anything")
    .option(
      "--approve <hash>",
      "In a script: approve the host plan with this SHA-256 hash (it works once)",
      collect,
    );

  addEnvOption(command).action(async (flags: KeysFlags) => {
    const cmd = "opscrew release keys";
    const hashes = checkApproveFlags("release keys", flags);
    refusePlanOnlyWithApprove(flags.planOnly, hashes, cmd);
    const [add, key, remove] = [flags.add?.trim(), flags.key?.trim(), flags.remove?.trim()];
    if (key !== undefined && add === undefined) {
      throw new OpsCrewError("INVALID_INPUT", "--key needs a name for the key it adds.", {
        hint: `Run \`${cmd} --add <name> --key <file>\`.`,
      });
    }
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "release keys");
    const deps = createPhaseDeps(ctx, {
      ai: false,
      app,
      environment: name,
      approveHashes: hashes,
      ...(flags.planOnly === true ? { planOnly: true } : {}),
    });
    const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      changeSigningKeys(deps, {
        ...(add === undefined ? {} : { add: { name: add, file: key } }),
        ...(remove === undefined ? {} : { remove }),
        ...(flags.off === true ? { off: true } : {}),
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      }),
    );
    if (result === undefined) return;
    ctx.stdout(`${result.summary}\n`);
    if (result.changed) ctx.report?.addChange(result.summary);
    const steps =
      result.nextSteps.length > 0 ? result.nextSteps : [`run \`opscrew status${flag}\`.`];
    for (const step of steps) ctx.report?.addNextStep(step);
    printNextSteps(ctx, steps);
  });
}
