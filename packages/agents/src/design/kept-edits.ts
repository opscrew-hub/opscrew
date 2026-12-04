import {
  type DeployPlan,
  type HealthCheck,
  isHostingTarget,
  isServerlessTarget,
  type Migrations,
  type Site,
  webProcessOf,
} from "@opscrew/plan-schema";
import { planFile } from "../runners/words";
import { SQLITE_RECREATE_NOTE } from "./strategy";

/**
 * `fresh` with the values the user set where design sets them from what analyze detects. The
 * parts environments share (`app.port`, `app.healthPath`, `app.releaseCommand`,
 * `app.migrations`) come from `shared`, the plan that holds them: prod's for another environment
 * built from the same branch (its own copy then follows prod's, said when it differed), else the
 * environment's own; only between plans with a server (a release command left out for a site
 * without one is said). The site's own settings come from the environment's `previous` plan:
 * `target.notFound` (Cloudflare, while the site renders the same way), `target.site.command` and
 * `outputDir` (while it is the same kind of site: tool, package manager, server rendering and
 * folder). `lines` say each value kept, with what analyze found and the file to change, and each
 * one taken from analysis instead because the kept one no longer applies. A release command and
 * down migrations analyze finds are set when the plan had none, and said so; a site without a
 * server has neither. The Node.js version follows the runtime rules instead (`resolveRuntime`),
 * which keep the recorded one or say why not.
 */
export function keptEdits(
  fresh: DeployPlan,
  previous: DeployPlan | undefined,
  shared: DeployPlan | undefined,
): { plan: DeployPlan; lines: string[]; warnings: string[] } {
  const lines: string[] = [];
  const warnings: string[] = [];
  const kept = (field: string, value: string | number, found: string | number, file: string) =>
    lines.push(
      `Kept ${field} ${value} from ${file}; analyze found ${found}. To use it, set ${field} to ${found} in ${file}.`,
    );
  let app = fresh.app;
  let storage = fresh.storage;
  let deploy = fresh.deploy;
  // Both plans have a server, so the parts it runs with apply to both.
  const servers =
    shared !== undefined && !isServerlessTarget(fresh.target) && !isServerlessTarget(shared.target);
  if (shared !== undefined && isServerlessTarget(fresh.target)) {
    const file = planFile(shared);
    const before = shared.app.releaseCommand;
    if (before !== undefined) {
      const migrations = shared.app.migrations === undefined ? "" : " and app.migrations";
      lines.push(
        `Left out app.releaseCommand \`${before}\`${migrations} from ${file}: a site without a server has no image to run it in before a deploy.`,
      );
    }
    for (const kind of ["sqlite", "files"] as const) {
      const dir = shared.storage?.[kind]?.dir;
      if (dir !== undefined) {
        lines.push(
          `Left out storage.${kind}.dir ${dir} from ${file}: a site without a server has no persistent volumes.`,
        );
      }
    }
  } else if (shared !== undefined && servers) {
    const file = planFile(shared);
    const sharedWeb = webProcessOf(shared);
    const freshWeb = webProcessOf(fresh);
    if (sharedWeb !== undefined && freshWeb !== undefined) {
      if (sharedWeb.port !== freshWeb.port) {
        kept("app.port", sharedWeb.port, freshWeb.port, file);
        app = { ...app, port: sharedWeb.port };
      }
      if (sharedWeb.healthPath !== freshWeb.healthPath) {
        kept("app.healthPath", sharedWeb.healthPath, freshWeb.healthPath, file);
        app = { ...app, healthPath: sharedWeb.healthPath };
      }
    }
    const sharedCheck = shared.app.healthCheck;
    const freshCheck = fresh.app.healthCheck;
    if (
      sharedCheck !== undefined &&
      freshCheck !== undefined &&
      !sameHealthCheck(sharedCheck, freshCheck)
    ) {
      kept("app.healthCheck", showHealthCheck(sharedCheck), showHealthCheck(freshCheck), file);
      app = { ...app, healthCheck: sharedCheck };
    }
    const before = shared.app.releaseCommand;
    const found = fresh.app.releaseCommand;
    if (before !== undefined && before !== found) {
      app = { ...app, releaseCommand: before };
      lines.push(
        found === undefined
          ? `Kept app.releaseCommand \`${before}\` from ${file}; analyze found none. To run none, remove app.releaseCommand in ${file}.`
          : `Kept app.releaseCommand \`${before}\` from ${file}; analyze found \`${found}\`. To use it, set app.releaseCommand to \`${found}\` in ${file}.`,
      );
    } else if (before === undefined && found !== undefined) {
      lines.push(`Set app.releaseCommand to \`${found}\`, which analyze found; ${file} had none.`);
    }
    const had = shared.app.migrations;
    const detected = fresh.app.migrations;
    if (had !== undefined && !sameMigrations(had, detected)) {
      app = { ...app, migrations: had };
      lines.push(
        detected === undefined
          ? `Kept app.migrations ${showMigrations(had)} from ${file}; analyze found none. To have rollbacks undo no migrations, remove app.migrations in ${file}.`
          : `Kept app.migrations ${showMigrations(had)} from ${file}; analyze found ${showMigrations(detected)}. To use it, set app.migrations to that in ${file}.`,
      );
    } else if (had === undefined && detected !== undefined) {
      lines.push(
        `Set app.migrations to ${showMigrations(detected)}, which analyze found; ${file} had none.`,
      );
    }
    const hosting = isHostingTarget(fresh.target);
    const ownDockerfile = fresh.app.build?.builder === "own-dockerfile";
    for (const kind of ["sqlite", "files"] as const) {
      const beforeDir = shared.storage?.[kind]?.dir;
      const foundDir = fresh.storage?.[kind]?.dir;
      if (beforeDir !== undefined && beforeDir !== foundDir) {
        if (beforeDir.startsWith("/") && hosting) {
          lines.push(
            `Left out storage.${kind}.dir ${beforeDir} from ${file}: a hosting account has no container image or volumes, so an absolute folder does not apply.`,
          );
          continue;
        }
        if (beforeDir.startsWith("/") && !ownDockerfile) {
          lines.push(
            `Left out storage.${kind}.dir ${beforeDir} from ${file}: an absolute folder in the image applies only with your own Dockerfile (app.build.builder "own-dockerfile").`,
          );
          continue;
        }
        storage = { ...storage, [kind]: { dir: beforeDir } };
        if (kind === "sqlite" && deploy.strategy !== "recreate") {
          deploy = { ...deploy, strategy: "recreate", reason: SQLITE_RECREATE_NOTE };
        }
        if (foundDir === undefined) {
          lines.push(
            `Kept storage.${kind}.dir ${beforeDir} from ${file}; analyze found none. To remove it, remove storage.${kind} in ${file}.`,
          );
        } else {
          warnings.push(
            `Kept storage.${kind}.dir ${beforeDir} from ${file}, but analyze now found ${foundDir}: if the app writes to ${foundDir} instead of ${beforeDir}, new deploys will not keep that data. To use ${foundDir}, set storage.${kind}.dir to ${foundDir} in ${file} (and move any existing data into it).`,
          );
        }
      } else if (beforeDir === undefined && foundDir !== undefined) {
        lines.push(
          `Set storage.${kind}.dir to ${foundDir}, which analyze found; ${file} had none.`,
        );
      }
    }
  }

  const withStorage = (plan: DeployPlan): DeployPlan => ({
    ...plan,
    app,
    deploy,
    ...(storage === undefined ? {} : { storage }),
  });

  if (previous === undefined) return { plan: withStorage(fresh), lines, warnings };
  if (shared !== undefined && servers && shared !== previous) {
    // The environment's own copy of what it shares follows the plan that holds it.
    for (const field of ["port", "healthPath", "releaseCommand"] as const) {
      const own = previous.app[field];
      const now = app[field];
      if (own === undefined || own === now || now !== shared.app[field]) continue;
      const show = (value: string | number | undefined) =>
        value === undefined ? "none" : field === "releaseCommand" ? `\`${value}\`` : value;
      lines.push(
        `Set app.${field} to ${show(now)} as in ${planFile(shared)}: the environments built from the same code share it, so ${show(own)} from ${planFile(previous)} no longer applies.`,
      );
    }
    const ownCheck = previous.app.healthCheck;
    const nowCheck = app.healthCheck;
    if (
      ownCheck !== undefined &&
      !sameHealthCheck(ownCheck, nowCheck) &&
      sameHealthCheck(nowCheck, shared.app.healthCheck)
    ) {
      lines.push(
        `Set app.healthCheck to ${nowCheck === undefined ? "none" : showHealthCheck(nowCheck)} as in ${planFile(shared)}: the environments built from the same code share it, so ${showHealthCheck(ownCheck)} from ${planFile(previous)} no longer applies.`,
      );
    }
    const own = previous.app.migrations;
    const now = app.migrations;
    if (
      own !== undefined &&
      !sameMigrations(own, now) &&
      sameMigrations(now, shared.app.migrations)
    ) {
      lines.push(
        `Set app.migrations to ${now === undefined ? "none" : showMigrations(now)} as in ${planFile(shared)}: the environments built from the same code share it, so ${showMigrations(own)} from ${planFile(previous)} no longer applies.`,
      );
    }
    for (const kind of ["sqlite", "files"] as const) {
      const ownDir = previous.storage?.[kind]?.dir;
      const nowDir = storage?.[kind]?.dir;
      if (ownDir === undefined || ownDir === nowDir || nowDir !== shared.storage?.[kind]?.dir) {
        continue;
      }
      lines.push(
        `Set storage.${kind}.dir to ${nowDir ?? "none"} as in ${planFile(shared)}: the environments built from the same code share it, so ${ownDir} from ${planFile(previous)} no longer applies.`,
      );
    }
  }
  let target = fresh.target;
  const was = previous.target;
  const file = planFile(previous);
  if (target.provider === "cloudflare-workers" && was.provider === "cloudflare-workers") {
    if (was.notFound !== target.notFound) {
      if (was.render === target.render) {
        kept("target.notFound", was.notFound, target.notFound, file);
        target = { ...target, notFound: was.notFound };
      } else {
        lines.push(
          `Set target.notFound to ${target.notFound}: the app now renders ${target.render === "ssr" ? "on the server" : "static files"}, so ${was.notFound} from ${file} no longer applies.`,
        );
      }
    }
  }
  if (isServerlessTarget(target) && isServerlessTarget(was)) {
    const folder = fresh.app.buildContext;
    const sameSite =
      siteKind(was.site, previous.app.buildContext) === siteKind(target.site, folder);
    let site = target.site;
    for (const field of ["command", "outputDir"] as const) {
      const value = was.site[field];
      const derived = target.site[field];
      if (value === derived) continue;
      const show = (text: string | undefined) =>
        text === undefined ? "none" : field === "command" ? `\`${text}\`` : text;
      if (sameSite) {
        kept(`target.site.${field}`, show(value), show(derived), file);
        site = { ...site, [field]: value };
      } else {
        lines.push(
          `Set target.site.${field} to ${show(derived)}: analyze found another site (${siteKind(target.site, folder)}), so ${show(value)} from ${file} no longer applies.`,
        );
      }
    }
    target = { ...target, site };
  }
  return { plan: { ...withStorage(fresh), target }, lines, warnings };
}

/** True when both are absent or describe the same non-web health check. */
function sameHealthCheck(a: HealthCheck | undefined, b: HealthCheck | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === "process" || (b.kind === "command" && a.command === b.command);
}

/** `app.healthCheck` in a line: `process`, or `command (\`...\`)`. */
function showHealthCheck(check: HealthCheck): string {
  return check.kind === "process" ? "process" : `command (\`${check.command}\`)`;
}

/** True when both are absent or name the same tool and commands. */
function sameMigrations(a: Migrations | undefined, b: Migrations | undefined): boolean {
  return a?.tool === b?.tool && a?.status === b?.status && a?.down === b?.down;
}

/** `app.migrations` in a line: its tool and both commands. */
function showMigrations(migrations: Migrations): string {
  return `(${migrations.tool}: \`${migrations.status}\`, \`${migrations.down}\`)`;
}

/**
 * What decides a site's build command and output folder, in words: its tool, package manager,
 * server rendering (the adapter's Worker module) and folder.
 */
function siteKind(site: Site, folder: string): string {
  const manager = site.packageManager === undefined ? "" : ` with ${site.packageManager}`;
  const rendering = site.entry === undefined ? "" : ", rendered on the server";
  return `${site.tool}${manager}${rendering} in ${folder}`;
}
