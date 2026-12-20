import { installWordPress, shellWord } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { type AppEnvFlags, addEnvOption, chooseEnvironment, givenFlags } from "../ui/environment";

interface InstallFlags extends AppEnvFlags {
  /** `--admin-user <name>`: the first admin's user name. */
  adminUser: string;
  /** `--admin-email <email>`: the first admin's email address. */
  adminEmail: string;
  /** `--title <title>`: the site's title (default: the app's name). */
  title?: string;
}

/**
 * `opscrew wordpress install --admin-user <name> --admin-email <email> [--title <title>]` (feature
 * 083, T8312): finishes a WordPress site's install on OpsCrew's PHP-FPM image, whose nginx refuses
 * `install.php`, by running WordPress's installer through PHP's command line in the app's running
 * container on its server, after the user approves the plan in a terminal. The admin's new
 * password is kept with OpsCrew's generated values on this computer and shown only this once.
 * Exit codes: 0 installed (or already installed), 1 refused or not approved, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const wordpress = program
    .command("wordpress")
    .description("A WordPress site on OpsCrew's PHP-FPM image: finish its install");
  const install = wordpress
    .command("install")
    .summary("Install WordPress and make its first admin, in the app's container on its server")
    .description(
      [
        "Install WordPress and make its first admin, in the app's container on its server.",
        "",
        "OpsCrew's nginx refuses install.php, so nobody on the web can claim the new site first.",
        "This runs WordPress's own installer through PHP's command line in the app's running",
        "container instead, once you approve the plan in a terminal. The admin gets a new random",
        "password, kept with OpsCrew's generated values on this computer and shown only this once.",
        "A site that is already installed is reported, never installed again.",
      ].join("\n"),
    )
    .requiredOption("--admin-user <name>", "The first admin's user name (letters, digits, . _ - @)")
    .requiredOption("--admin-email <email>", "The first admin's email address")
    .option("--title <title>", "The site's title (default: the app's name)");
  addEnvOption(install).action(async (flags: InstallFlags) => {
    // The new password is shown once, in a terminal: never made for a client that can't show it.
    if (ctx.ui === "events") {
      const title = flags.title === undefined ? "" : ` --title ${shellWord(flags.title)}`;
      throw new OpsCrewError(
        "INTERACTIVE_REQUIRED",
        "`opscrew wordpress install` shows the new admin's password only once, and event mode never sends a new password to a client. Nothing was changed.",
        {
          hint: `Run \`opscrew wordpress install${givenFlags(flags)} --admin-user ${shellWord(flags.adminUser)} --admin-email ${shellWord(flags.adminEmail)}${title}\` in a terminal.`,
        },
      );
    }
    const { app, name } = await chooseEnvironment(ctx, flags, "wordpress install");
    if (!ctx.isInteractive) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Installing WordPress needs your approval in a terminal, and this run is not interactive. Nothing was changed.",
        { hint: "Run `opscrew wordpress install` in an interactive terminal." },
      );
    }
    const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
    const services = servicesOf(ctx).wordpress;
    const result = await installWordPress(deps, {
      user: flags.adminUser,
      email: flags.adminEmail,
      ...(flags.title === undefined ? {} : { title: flags.title }),
      ...(services === undefined ? {} : { services }),
    });
    if (!result.installed) return;
    ctx.report?.addChange(`Installed WordPress in ${name}.`);
    ctx.stdout(`\nWordPress's admin, shown only now:\n  User: ${result.user}\n`);
    ctx.showOnce(`  Password: ${result.password}\n`);
    const signIn =
      result.siteUrl === undefined
        ? `Sign in at your site's address followed by ${result.loginPath}.`
        : `Sign in at ${result.siteUrl}${result.loginPath}.`;
    ctx.stdout(
      `${signIn} The password is also kept on this computer, as wordpressAdmin in ${result.keptIn}.\n`,
    );
  });
}
