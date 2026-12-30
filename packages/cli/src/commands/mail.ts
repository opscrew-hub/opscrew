import {
  mailTestText,
  parseDkim,
  parseMailVariables,
  sendMailTest,
  setMailRecord,
} from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import { type Command, Option } from "commander";
import { FlagConfirmation } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import {
  collect,
  refusePlanOnlyWithApprove,
  runApprovalPlanOnly,
  runPhaseCommand,
} from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { checkApproveFlags } from "./provision";

interface ApprovalFlags extends AppEnvFlags {
  planOnly?: boolean;
  approve?: string[];
}

interface MailTestFlags extends ApprovalFlags {
  to: string;
  tls: "implicit" | "starttls";
  vars: string;
}

interface MailDnsFlags extends ApprovalFlags {
  dkim?: string;
  dmarc?: "none" | "quarantine" | "reject";
  confirm?: string[];
}

const POLICIES = ["none", "quarantine", "reject"] as const;

function addPlanOptions(command: Command, what: string): Command {
  return command
    .option("--plan-only", `Show ${what} and its SHA-256 hash without doing it`)
    .option("--approve <hash>", `In a script: approve ${what} with this SHA-256 hash`, collect);
}

/**
 * `opscrew mail test`: one test email through the app's own mail settings. Exit codes: 0 the mail
 * server took it (or `--plan-only`), 1 it didn't, or the test was refused, 2 error. The report's
 * `summary` is the answer as JSON: `{"stage":"auth","ok":false,"code":535}`.
 */
function registerTest(mail: Command, ctx: CliContext): void {
  const command = mail
    .command("test")
    .summary("Send one test email through the app's own mail settings")
    .description(
      [
        "Send one test email through the app's own mail settings.",
        "",
        "A container on the app's server reads the settings from the app's env file, logs in to the",
        "mail server and sends one email with a fixed subject and text. OpsCrew shows only how far it",
        "came (dns, connect, tls, auth, send) and the mail server's three-digit code. Nothing is sent",
        "without TLS.",
      ].join("\n"),
    )
    .requiredOption("--to <address>", "The address the test email goes to")
    .addOption(
      new Option(
        "--tls <kind>",
        "implicit: TLS from the start (port 465); starttls: STARTTLS (port 587)",
      )
        .choices(["implicit", "starttls"])
        .makeOptionMandatory(),
    )
    .requiredOption(
      "--vars <list>",
      "The app's variables with the settings: host=SMTP_HOST,port=SMTP_PORT,from=MAIL_FROM,username=SMTP_USER,password=SMTP_PASS (leave the last two out for a server without a login)",
    );
  addEnvOption(addPlanOptions(command, "the test")).action(async (flags: MailTestFlags) => {
    await runPhaseCommand(ctx, async () => {
      const hashes = checkApproveFlags("mail test", flags);
      refusePlanOnlyWithApprove(flags.planOnly, hashes, "opscrew mail test");
      const variables = parseMailVariables(flags.vars);
      const { app, name } = await chooseEnvironment(ctx, flags, "mail test");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: hashes,
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const services = servicesOf(ctx).mailTest;
      const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        sendMailTest(deps, {
          to: flags.to.trim(),
          tls: flags.tls,
          variables,
          approved: hashes,
          ...(services === undefined ? {} : { services }),
        }),
      );
      if (result === undefined) return;
      ctx.report?.setSummary(JSON.stringify(result));
      if (result.ok) {
        ctx.reporter.success(mailTestText(result));
        return;
      }
      ctx.reporter.error(mailTestText(result));
      throw new CliExit(REFUSED_EXIT_CODE);
    });
  });
}

/**
 * `opscrew mail dns`: the DKIM record or the DMARC policy of the app's mail domain on Cloudflare.
 * Exit codes: 0 done (or `--plan-only`), 1 refused or not approved, 2 error.
 */
function registerDns(mail: Command, ctx: CliContext): void {
  const command = mail
    .command("dns")
    .summary("Set the DKIM record or the DMARC policy of a mail server's domain")
    .description(
      [
        "Set the DKIM record or the DMARC policy of a mail server's domain, on Cloudflare.",
        "",
        "For an app of yours that is a mail server; mailcow's records are part of opscrew provision.",
        "OpsCrew shows the record before it writes it. One that OpsCrew didn't make is replaced only",
        "when you type its name.",
      ].join("\n"),
    )
    .option(
      "--dkim <selector=value>",
      'The public DKIM record the mail server gives you: "mail=v=DKIM1; k=rsa; p=…"',
    )
    .addOption(
      new Option(
        "--dmarc <policy>",
        "What other servers do with mail that fails the domain's checks",
      ).choices(POLICIES),
    );
  addPlanOptions(command, "the plan").option(
    "--confirm <word>",
    "In a script, with --approve: the name of a record OpsCrew didn't make, one word at a time, as --plan-only prints it",
    collect,
  );
  addEnvOption(command).action(async (flags: MailDnsFlags) => {
    await runPhaseCommand(ctx, async () => {
      const hashes = checkApproveFlags("mail dns", flags);
      refusePlanOnlyWithApprove(flags.planOnly, hashes, "opscrew mail dns");
      const { dkim, dmarc } = flags;
      if ((dkim === undefined) === (dmarc === undefined)) {
        throw new OpsCrewError("INVALID_INPUT", "Give either --dkim or --dmarc.", {
          hint: "Each record has a plan and an approval of its own, so set them one after the other.",
        });
      }
      const setting =
        dkim === undefined
          ? { dmarc: dmarc as (typeof POLICIES)[number] }
          : { dkim: parseDkim(dkim) };
      const { app, name } = await chooseEnvironment(ctx, flags, "mail dns");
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
                  kinds: ["iac-apply"],
                  what: "replacing a record OpsCrew didn't make",
                  names: (flags.confirm ?? []).map((word) => word.trim()),
                  hashes,
                  interactive: ctx.isInteractive,
                  print: ctx.stdout,
                  clock,
                  showInScript: true,
                }),
            }),
      });
      const services = servicesOf(ctx).mailDns;
      const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        setMailRecord(deps, {
          setting,
          approved: hashes,
          ...(services === undefined ? {} : { services }),
        }),
      );
      if (result?.applied === true) ctx.report?.addChange(`Set the DNS record ${result.record}`);
    });
  });
}

/** Registers `opscrew mail test` and `opscrew mail dns`. */
export function register(program: Command, ctx: CliContext): void {
  const mail = program
    .command("mail")
    .description("Test an app's outgoing mail, and set a mail server's DKIM and DMARC records");
  registerTest(mail, ctx);
  registerDns(mail, ctx);
}
