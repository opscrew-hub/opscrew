import {
  adminPageNamed,
  type PhaseDeps,
  shellWord,
  type VpnGrantResult,
  type VpnLoginFile,
  vpnAdd,
  vpnGrant,
  vpnGrantPage,
  vpnList,
  vpnMesh,
  vpnRemove,
  vpnRevoke,
  vpnRevokePage,
} from "@opscrew/agents";
import { approvalDecision, isPlanHash, OpsCrewError } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { renderUnicodeCompact } from "uqr";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { collect } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment, givenFlags } from "../ui/environment";
import { ON_HOSTING_INSTEAD, requireServer } from "../ui/hosting";
import { checkApproveFlags, skipOtherAppsOption } from "./provision";

/** Help text of `--approve <hash>` on the `vpn` commands. */
const APPROVE_DESCRIPTION =
  "Apply exactly the host plan with this hash (printed when a run stopped at it); give it once per server";

/** The flags every `vpn` command takes. */
interface VpnFlags extends AppEnvFlags {
  /** Every `--approve <hash>`: one per server's host plan. */
  approve?: string[];
}

/** Adds `--app`, `--env` and the repeatable `--approve <hash>` to `command`. */
function addVpnOptions(command: Command): Command {
  return addEnvOption(command).option("--approve <hash>", APPROVE_DESCRIPTION, collect);
}

/**
 * The phase deps of a `vpn` command (`command`, as the user runs it again) for the app and
 * environment it acts on, granting exactly the `--approve` hashes in a script.
 */
async function vpnDeps(ctx: CliContext, flags: VpnFlags, command: string): Promise<PhaseDeps> {
  const hashes = checkApproveFlags(command, { approve: flags.approve ?? [] }, `opscrew ${command}`);
  const { app, name } = await chooseEnvironment(ctx, flags, command);
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    approveHashes: hashes,
    ...(hashes.length > 0
      ? {
          wrapApprovals: (inner, clock) => ({
            request(request) {
              if (
                request.kind === "remote-exec" &&
                isPlanHash(request.planHash) &&
                hashes.some((h) => h.toLowerCase() === request.planHash?.toLowerCase())
              ) {
                return Promise.resolve(approvalDecision(clock, "--approve flag", true));
              }
              return inner.request(request);
            },
          }),
        }
      : {}),
  });
  requireServer(
    await readArtifact("plan", deps.paths.files.plan),
    `\`opscrew ${command}\``,
    ON_HOSTING_INSTEAD.vpn,
  );
  return deps;
}

/** The device's configuration as a QR code for the WireGuard app on a phone. */
export function printQr(ctx: CliContext, config: string): void {
  ctx.stdout(
    [
      "",
      renderUnicodeCompact(config, { border: 2 }),
      "",
      "Scan it in the WireGuard app (Add a tunnel, then Scan from QR code). It holds the device's private key: clear the terminal once it is scanned.",
      "",
    ].join("\n"),
  );
}

/**
 * The connection details of a grant, shown once: the client's line (it asks for the password),
 * then the password and the URL with it, written unredacted and never logged.
 */
export function printConnection(
  ctx: CliContext,
  result: Pick<VpnGrantResult, "device" | "service" | "access" | "connection">,
): void {
  const { device, service, access, connection } = result;
  ctx.stdout(
    `\nDevice ${device}'s ${access} login to ${service}, shown only now (with the device's WireGuard tunnel on):\n  ${connection.client}\n`,
  );
  ctx.showOnce(
    `  Password: ${connection.password}\n  URL for DBeaver and other graphical clients: ${connection.url}\n`,
  );
}

/** A login written to a file (`--login-file`): where it is and its command, never the password. */
function printLoginFile(ctx: CliContext, device: string, service: string, login: VpnLoginFile) {
  ctx.stdout(
    [
      "",
      `Device ${device}'s read-only login to ${service} is in ${login.file}, which only you can read. The password is not shown.`,
      "An AI agent on this computer can query with this command, which holds no password (the tunnel must be on):",
      `  ${login.command}`,
      "What a query returns reaches the agent and its model. Never paste the file's content into a chat.",
      "",
    ].join("\n"),
  );
}

interface AddFlags extends VpnFlags {
  thisComputer?: boolean;
  qr?: boolean;
  again?: boolean;
  /** `--skip-other-apps-check`: go on without the look for other apps on the server. */
  skipOtherAppsCheck?: boolean;
}

interface GrantFlags extends VpnFlags {
  full?: boolean;
  yesFullAccess?: boolean;
  /** `--login-file`: the read-only login goes to a file, and the password isn't shown. */
  loginFile?: boolean;
  /** `--password-set`: an admin page's password is set, without a question. */
  passwordSet?: boolean;
}

/** True when `name` is an admin page of the plan (120), which has no login of OpsCrew's. */
async function isAdminPage(deps: PhaseDeps, name: string): Promise<boolean> {
  return adminPageNamed(await readArtifact("plan", deps.paths.files.plan), name) !== undefined;
}

interface MeshFlags extends VpnFlags {
  controlUrl?: string;
  tag?: string[];
  operatorTag?: string[];
  adminUser?: string[];
  acceptDns?: boolean;
  applyPolicy?: boolean;
  policy?: boolean;
  headscaleConfig?: boolean;
  planOnly?: boolean;
  remove?: boolean;
}

/**
 * `opscrew vpn add|remove|list|grant|revoke` (feature 018, FR-1813, FR-1817): the user's devices on
 * the app's private network, a device's own login to a database or cache, and the admin pages
 * it may open. Every change to a
 * server is a host plan shown and approved by its hash (in a script `--approve <hash>`, one per
 * server). A device's private key is made on this computer and written only to its configuration
 * file (and, with `--qr`, drawn as a QR code); a grant's password is printed once.
 */
export function register(program: Command, ctx: CliContext): void {
  const vpn = program
    .command("vpn")
    .description(
      "Your devices on the app's private network (WireGuard), and a device's own login to a database or cache",
    );

  addVpnOptions(
    vpn
      .command("add <name>")
      .description(
        "Add a device (a laptop, a phone): make its key here, add it to the servers and write its WireGuard configuration",
      )
      .option(
        "--this-computer",
        "This computer is the device: OpsCrew connects to the servers through its tunnel once public SSH is closed",
      )
      .option("--qr", "Also show the configuration as a QR code for the WireGuard app on a phone")
      .option(
        "--again",
        "A new key and configuration for a device already on the network (for example after a server was added)",
      )
      .addOption(skipOtherAppsOption()),
  ).action(async (name: string, flags: AddFlags) => {
    const deps = await vpnDeps(ctx, flags, `vpn add ${name}`);
    const result = await vpnAdd(deps, name, {
      ...(flags.thisComputer === true ? { thisComputer: true } : {}),
      ...(flags.qr === true ? { qr: true } : {}),
      ...(flags.again === true ? { again: true } : {}),
      ...(flags.skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
      services: servicesOf(ctx).vpn ?? {},
    });
    if (result.qr !== undefined) printQr(ctx, result.qr);
  });

  addVpnOptions(
    vpn
      .command("remove <name>")
      .description("Take a device off every server of the app, so its tunnel no longer connects"),
  ).action(async (name: string, flags: VpnFlags) => {
    const deps = await vpnDeps(ctx, flags, `vpn remove ${name}`);
    await vpnRemove(deps, name, { services: servicesOf(ctx).vpn ?? {} });
  });

  addEnvOption(
    vpn
      .command("list")
      .description(
        "List the devices with their addresses and when each last connected to each server (changes nothing)",
      ),
  ).action(async (flags: AppEnvFlags) => {
    const deps = await vpnDeps(ctx, flags, "vpn list");
    await vpnList(deps, { services: servicesOf(ctx).vpn ?? {} });
  });

  addVpnOptions(
    vpn
      .command("grant <device> <service>")
      .description(
        "Give a device its own login to a database or cache (Postgres, MySQL, MariaDB, MongoDB, Valkey, Redis, Dragonfly), read-only unless --full, and print the connection details once; or let it open an admin page of the app (adminPorts in the plan), which keeps its own login",
      )
      .option(
        "--full",
        "Read and write access to all of the app's data instead of read-only (asks to confirm)",
      )
      .option(
        "--yes-full-access",
        "With --full in a script: confirm full access without a question",
      )
      .option(
        "--login-file",
        "Write the read-only login to a file only you can read instead of showing its password, for an AI agent on this computer to query with",
      )
      .option(
        "--password-set",
        "For an admin page in a script: confirm that its admin password is set",
      ),
  ).action(async (device: string, service: string, flags: GrantFlags) => {
    const deps = await vpnDeps(ctx, flags, `vpn grant ${device} ${service}`);
    const services = servicesOf(ctx).vpn ?? {};
    const page = await isAdminPage(deps, service);
    // The new password is shown once, in a terminal: never made for a client that can't show it.
    if (ctx.ui === "events" && !page) {
      throw new OpsCrewError(
        "INTERACTIVE_REQUIRED",
        flags.loginFile === true
          ? "`opscrew vpn grant` makes a device's password only for a person at a terminal, never in event mode. Nothing was changed."
          : "`opscrew vpn grant` shows the device's new password only once, and event mode never sends a new password to a client. Nothing was changed.",
        {
          hint: `Run \`opscrew vpn grant${givenFlags(flags)} ${shellWord(device)} ${shellWord(service)}${flags.full === true ? " --full" : ""}${flags.loginFile === true ? " --login-file" : ""}\` in a terminal.`,
        },
      );
    }
    const prompts = promptsOf(ctx);
    const confirm = async (question: string) => {
      const answer = await prompts.confirm({ message: question, initialValue: false });
      return !prompts.isCancel(answer) && answer === true;
    };
    if (page) {
      if (flags.loginFile === true) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `${service} is an admin page, which has no login from OpsCrew to write to a file. Nothing was changed.`,
          { hint: "Leave out --login-file." },
        );
      }
      await vpnGrantPage(deps, device, service, {
        ...(flags.full === true ? { full: true } : {}),
        ...(flags.passwordSet === true ? { passwordSet: true } : {}),
        confirmPasswordSet: confirm,
        services,
      });
      return;
    }
    const result = await vpnGrant(deps, device, service, {
      ...(flags.full === true ? { full: true } : {}),
      ...(flags.yesFullAccess === true ? { yesFullAccess: true } : {}),
      confirmFull: confirm,
      ...(flags.loginFile === true ? { loginFile: true } : {}),
      services,
    });
    if (result.loginFile === undefined) printConnection(ctx, result);
    else printLoginFile(ctx, result.device, result.service, result.loginFile);
  });

  addVpnOptions(
    vpn
      .command("revoke <device> <service>")
      .description(
        "Remove a device's login to a database or cache, or its access to an admin page, and close the port to it",
      ),
  ).action(async (device: string, service: string, flags: VpnFlags) => {
    const deps = await vpnDeps(ctx, flags, `vpn revoke ${device} ${service}`);
    const revoke = (await isAdminPage(deps, service)) ? vpnRevokePage : vpnRevoke;
    await revoke(deps, device, service, { services: servicesOf(ctx).vpn ?? {} });
  });

  addVpnOptions(
    vpn
      .command("mesh <provider>")
      .description(
        "Configure a Tailscale or self-hosted Headscale private mesh network and join servers via a hash-approved host plan (reads auth key from OPSCREW_MESH_AUTHKEY, TS_AUTHKEY, or a hidden prompt)",
      )
      .option(
        "--control-url <url>",
        "HTTPS URL of your self-hosted Headscale control plane (required for headscale)",
      )
      .option("--tag <tag>", "Server ACL tag such as tag:opscrew-app (repeatable)", collect)
      .option(
        "--operator-tag <tag>",
        "Operator device ACL tag such as tag:opscrew-app-operator (repeatable)",
        collect,
      )
      .option(
        "--admin-user <user>",
        "Headscale admin user for group:opscrew-admins (repeatable, default admin@)",
        collect,
      )
      .option("--accept-dns", "Allow servers to accept mesh DNS settings (default off)")
      .option(
        "--apply-policy",
        "Merge, validate, and apply ACLs via Tailscale Policy API v2 (OAuth policy_file scope) or Headscale CLI",
      )
      .option("--policy", "Print the generated least-privilege HuJSON ACL policy")
      .option(
        "--headscale-config",
        "Print the generated self-hosted Headscale config.yaml and compose.yaml",
      )
      .option(
        "--plan-only",
        "Show mesh host plans and ACL policy diff without saving plan.yaml or applying changes",
      )
      .option("--remove", "Leave the mesh network on every server and clear network.mesh"),
  ).action(async (provider: string, flags: MeshFlags) => {
    if (provider !== "tailscale" && provider !== "headscale") {
      throw new Error(`Unknown mesh provider "${provider}". Choose "tailscale" or "headscale".`);
    }
    const deps = await vpnDeps(ctx, flags, `vpn mesh ${provider}`);
    const prompts = promptsOf(ctx);
    const result = await vpnMesh(deps, {
      provider,
      ...(flags.controlUrl !== undefined ? { controlUrl: flags.controlUrl } : {}),
      ...(flags.tag !== undefined && flags.tag.length > 0 ? { tags: flags.tag } : {}),
      ...(flags.operatorTag !== undefined && flags.operatorTag.length > 0
        ? { operatorTags: flags.operatorTag }
        : {}),
      ...(flags.adminUser !== undefined && flags.adminUser.length > 0
        ? { headscaleAdminUsers: flags.adminUser }
        : {}),
      ...(flags.acceptDns === true ? { acceptDns: true } : {}),
      ...(flags.applyPolicy === true ? { applyPolicy: true } : {}),
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      ...(flags.remove === true ? { remove: true } : {}),
      readAuthKey: async () => {
        const fromEnv = ctx.env.OPSCREW_MESH_AUTHKEY ?? ctx.env.TS_AUTHKEY;
        if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv;
        if (!ctx.isInteractive) return undefined;
        const entered = await prompts.password({
          message: `Reusable, pre-authorised, non-ephemeral tagged pre-auth key for ${provider === "headscale" ? "Headscale" : "Tailscale"} (never saved to disk)`,
        });
        return prompts.isCancel(entered) ? undefined : String(entered);
      },
      services: servicesOf(ctx).vpn ?? {},
    });
    if (flags.policy === true && result.aclPolicy !== "") {
      ctx.stdout(`\n# Least-privilege mesh ACL policy (HuJSON)\n${result.aclPolicy}`);
    }
    if (
      flags.headscaleConfig === true &&
      result.headscaleConfig !== undefined &&
      result.headscaleCompose !== undefined
    ) {
      ctx.stdout(
        `\n# Headscale config.yaml\n${result.headscaleConfig}\n# Headscale compose.yaml\n${result.headscaleCompose}`,
      );
    }
  });
}
