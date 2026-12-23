/**
 * The commands a Bun or Deno image runs besides the server (feature 086): the release command,
 * workers and cron jobs. Those images hold no npm, pnpm or Yarn, and Deno's no Node.js.
 */
import type { JsRuntime } from "@opscrew/plan-schema";
import { startedCommands } from "@opscrew/secops";

const MISSING: Readonly<Record<Exclude<JsRuntime, "node">, readonly string[]>> = {
  bun: ["npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "corepack", "deno"],
  deno: [
    ..."npm npx pnpm pnpx yarn yarnpkg corepack bun bunx".split(" "),
    ..."node nodejs tsx ts-node".split(" "),
  ],
};

/**
 * The program `command` runs that the image of `runtime` lacks, or undefined: any the command
 * starts, behind a wrapper (`timeout 300`, `env -u NAME`), a keyword or `sh -c '…'` too.
 */
export function missingJsProgram(runtime: JsRuntime, command: string): string | undefined {
  if (runtime === "node") return undefined;
  return startedCommands(command)
    .map(([program = ""]) => program.replace(/^\/usr\/(?:local\/)?bin\//, ""))
    .find((program) => MISSING[runtime].includes(program));
}

/**
 * Whether `command` runs a tool of the app's packages or a package script, which may: `bunx prisma
 * migrate deploy`, `bun run db:migrate`; `bun run src/migrate.ts` runs the app's own file.
 */
export function runsPackageTool(command: string | undefined): boolean {
  return (
    command !== undefined &&
    /\b(?:bunx|bun x) |\bbun (?:--\S+ )*run (?!\S+\.[cm]?[jt]sx?(?:\s|$))/.test(command)
  );
}

/**
 * A command detection wrote for Node.js, as Bun's image runs it: `npx <tool>` as
 * `bunx --no-install <tool>`, so nothing is downloaded while the app is deployed, and a package
 * script with `bun run`. Any other command is returned as it is.
 */
export function bunCommand(command: string): string {
  return command
    .replace(/(^|&& )npx (?:--yes |-y )?(?=[\w@])/g, "$1bunx --no-install ")
    .replace(/(^|&& )(?:npm|pnpm|yarn) run (?=[\w:])/g, "$1bun run ");
}
