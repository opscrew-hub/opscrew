import { canonicalJson } from "@opscrew/core";
import {
  adminPortsOf,
  type CompanionService,
  type DeployPlan,
  formatPublicPort,
  type HealthCheck,
  isHostingTarget,
  isManagedCloudProvider,
  isNativeGamePage,
  isServerlessTarget,
  type Migrations,
  onOneServer,
  type PublicPort,
  type Site,
  type StorageVolume,
  webProcessOf,
} from "@opscrew/plan-schema";
import { planFile } from "../runners/words";
import {
  ADMIN_PORTS_RECREATE_NOTE,
  PUBLIC_PORTS_RECREATE_NOTE,
  SQLITE_RECREATE_NOTE,
  singleWebDeploy,
} from "./strategy";

/** The line that says design kept `app.streaming` from the plan `file`. */
export const keptStreamingLine = (file: string): string =>
  `Kept app.streaming from ${file}: the app's answers never end, so nothing may be in front of it. If they do end, remove app.streaming in ${file}.`;

/**
 * `fresh` with the values the user set where design sets them from what analyze detects. The
 * parts environments share (`app.port`, `app.healthPath`, `app.releaseCommand`,
 * `app.migrations`) come from `shared`, the plan that holds them: prod's for another environment
 * built from the same branch (its own copy then follows prod's, said when it differed), else the
 * environment's own; only between plans with a server (a release command left out for a site
 * without one is said). The site's own settings come from the environment's `previous` plan:
 * `target.notFound` (Cloudflare, while the site renders the same way), `target.site.command` and
 * `outputDir` (while it is the same kind of site: tool, package manager, server rendering and
 * folder), and `adminPorts` on a server that can have the private network (feature 120). `lines`
 * say each value kept, with what analyze found and the file to change, and each one taken from
 * analysis instead because the kept one no longer applies. A release command and
 * down migrations analyze finds are set when the plan had none, and said so; a site without a
 * server has neither. The Node.js version follows the runtime rules instead (`resolveRuntime`),
 * which keep the recorded one or say why not. Without a port that analyze found (`portFound`), the
 * plan's stays with no line: the other one is only design's default.
 */
export function keptEdits(
  fresh: DeployPlan,
  previous: DeployPlan | undefined,
  shared: DeployPlan | undefined,
  { portFound = true }: { portFound?: boolean } = {},
): { plan: DeployPlan; lines: string[]; warnings: string[] } {
  const lines: string[] = [];
  const warnings: string[] = [];
  const kept = (field: string, value: string | number, found: string | number, file: string) =>
    lines.push(
      `Kept ${field} ${value} from ${file}; analyze found ${found}. To use it, set ${field} to ${found} in ${file}.`,
    );
  let app = fresh.app;
  let storage = fresh.storage;
  let companions = fresh.companions;
  let deploy = fresh.deploy;
  if (shared?.app.single !== undefined && fresh.app.healthCheck === undefined) {
    // Kept on every target: the plan's rules refuse one that can't keep the promise (#623).
    const file = planFile(shared);
    app = { ...app, single: true };
    deploy = singleWebDeploy(fresh.target, deploy);
    lines.push(
      `Kept app.single from ${file}: the app's web process never runs twice. To let it, remove app.single in ${file}.`,
    );
  }
  if (shared?.app.streaming !== undefined && !isServerlessTarget(fresh.target)) {
    app = { ...app, streaming: true };
    lines.push(keptStreamingLine(planFile(shared)));
  }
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
    if (shared.storage?.volumes !== undefined && shared.storage.volumes.length > 0) {
      lines.push(
        `Left out storage.volumes (${showStorageVolumes(shared.storage.volumes)}) from ${file}: a site without a server has no persistent volumes.`,
      );
    }
    if (shared.app.publicPorts !== undefined && shared.app.publicPorts.length > 0) {
      lines.push(
        `Left out app.publicPorts (${showPublicPorts(shared.app.publicPorts)}) from ${file}: a site without a server has no public host ports.`,
      );
    }
    if (shared.companions !== undefined && shared.companions.length > 0) {
      lines.push(
        `Left out companions (${showCompanions(shared.companions)}) from ${file}: a site without a server has no companion containers.`,
      );
    }
  } else if (shared !== undefined && servers) {
    const file = planFile(shared);
    const sharedWeb = webProcessOf(shared);
    const freshWeb = webProcessOf(fresh);
    if (sharedWeb !== undefined && freshWeb !== undefined) {
      if (sharedWeb.port !== freshWeb.port) {
        if (portFound) kept("app.port", sharedWeb.port, freshWeb.port, file);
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
    const sharedPorts = shared.app.publicPorts;
    const freshPorts = fresh.app.publicPorts;
    const freshOnSwarm = "swarm" in fresh.target && fresh.target.swarm === true;
    if (sharedPorts !== undefined && !samePublicPorts(sharedPorts, freshPorts)) {
      const supportsPublicPorts = freshOnSwarm
        ? fresh.target.provider !== "own" || fresh.target.access === "public"
        : onOneServer(fresh.target.provider) &&
          (fresh.target.provider !== "own" ||
            (fresh.target.access === "public" && fresh.target.home === undefined));
      if (supportsPublicPorts) {
        const keptPorts = freshOnSwarm
          ? sharedPorts
          : sharedPorts.map(({ publishMode: _mode, ...rest }) => rest);
        app = { ...app, publicPorts: keptPorts };
        if (!freshOnSwarm && deploy.strategy !== "recreate") {
          deploy = { ...deploy, strategy: "recreate", reason: PUBLIC_PORTS_RECREATE_NOTE };
        }
        lines.push(
          `Kept app.publicPorts (${showPublicPorts(keptPorts)}) from ${file}. To remove them, remove app.publicPorts in ${file}.`,
        );
      } else {
        lines.push(
          `Left out app.publicPorts (${showPublicPorts(sharedPorts)}) from ${file}: this target does not support public host ports outside the web edge.`,
        );
      }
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
    const cantStop = fresh.target.provider === "portainer";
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
        // The design's own choice of how a snapshot copies it stays; the plan's follows below.
        const more = kind === "files" && !hosting ? fresh.storage?.files : undefined;
        storage = { ...storage, [kind]: { ...more, dir: beforeDir } };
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
    // The environment's own choice of how a snapshot copies the folder, else the shared one.
    const files = storage?.files;
    const filesFrom = previous?.storage?.files?.snapshot === undefined ? shared : previous;
    const copied = filesFrom.storage?.files?.snapshot;
    if (copied !== undefined && files !== undefined && files.snapshot === undefined && !hosting) {
      if (stopsForCopy(copied) && cantStop) {
        warnings.push(leftOutStop(fresh, "storage.files.snapshot", files.dir, filesFrom));
      } else {
        storage = { ...storage, files: { ...files, snapshot: copied } };
        lines.push(keptSnapshot("storage.files.snapshot", copied, files.dir, filesFrom));
      }
    }
    const sharedVolumes = shared.storage?.volumes;
    const freshVolumes = fresh.storage?.volumes;
    if (
      sharedVolumes !== undefined &&
      sharedVolumes.length > 0 &&
      !sameStorageVolumes(sharedVolumes, freshVolumes)
    ) {
      if (hosting) {
        lines.push(
          `Left out storage.volumes (${showStorageVolumes(sharedVolumes)}) from ${file}: a hosting account has no container volumes.`,
        );
      } else {
        const keptVolumes: StorageVolume[] = [];
        for (const volume of sharedVolumes) {
          if (volume.dir.startsWith("/") && !ownDockerfile) {
            lines.push(
              `Left out storage.volumes.${volume.name} (${volume.dir}) from ${file}: an absolute folder in the image applies only with your own Dockerfile (app.build.builder "own-dockerfile").`,
            );
          } else {
            keptVolumes.push(volume);
          }
        }
        if (keptVolumes.length > 0) {
          storage = { ...storage, volumes: keptVolumes };
          lines.push(
            `Kept storage.volumes (${showStorageVolumes(keptVolumes)}) from ${file}. To remove them, remove storage.volumes in ${file}.`,
          );
        }
      }
    }
    if (storage?.volumes !== undefined) {
      const volumes = storage.volumes.map((volume): StorageVolume => {
        const named = (plan: DeployPlan | undefined) =>
          plan?.storage?.volumes?.find(({ name }) => name === volume.name)?.snapshot;
        // What the design says itself, from opscrew/declared.yaml, comes first.
        if (named(fresh) !== undefined) return { ...volume, snapshot: named(fresh) };
        const from = previous !== undefined && named(previous) !== undefined ? previous : shared;
        const how = named(from);
        if (how === undefined) return volume;
        const field = `storage.volumes.${volume.name}.snapshot`;
        if (stopsForCopy(how) && cantStop) {
          warnings.push(leftOutStop(fresh, field, volume.dir, from));
          const { snapshot: _stopped, ...rest } = volume;
          return rest;
        }
        if (volume.snapshot !== how) lines.push(keptSnapshot(field, how, volume.dir, from));
        return { ...volume, snapshot: how };
      });
      storage = { ...storage, volumes };
    }
    const sharedCompanions = shared.companions;
    if (sharedCompanions !== undefined && sharedCompanions.length > 0 && companions === undefined) {
      if (isHostingTarget(fresh.target)) {
        lines.push(
          `Left out companions (${showCompanions(sharedCompanions)}) from ${file}: a hosting account has no Docker containers.`,
        );
      } else if (isManagedCloudProvider(fresh.target.provider)) {
        lines.push(
          `Left out companions (${showCompanions(sharedCompanions)}) from ${file}: managed cloud targets do not support companion suites.`,
        );
      } else {
        const keptCompanions = freshOnSwarm
          ? sharedCompanions
          : sharedCompanions.map((c) =>
              c.publicPorts === undefined
                ? c
                : {
                    ...c,
                    publicPorts: c.publicPorts.map(({ publishMode: _mode, ...rest }) => rest),
                  },
            );
        companions = keptCompanions;
        const hasCompanionPorts = keptCompanions.some(
          (c) => c.enabled && (c.publicPorts?.length ?? 0) > 0,
        );
        if (hasCompanionPorts && !freshOnSwarm && deploy.strategy !== "recreate") {
          deploy = { ...deploy, strategy: "recreate", reason: PUBLIC_PORTS_RECREATE_NOTE };
        }
        lines.push(
          `Kept companions (${showCompanions(sharedCompanions)}) from ${file}. To remove them, remove companions in ${file}.`,
        );
        const { dependsOn } = shared.app;
        if (dependsOn !== undefined) {
          app = { ...app, dependsOn };
          lines.push(
            `Kept app.dependsOn (${dependsOn.join(", ")}) from ${file}. To remove it, remove app.dependsOn in ${file}.`,
          );
        }
      }
    }
  }

  // An environment's own, never prod's: its pages open to the devices of its own network.
  const pages = previous === undefined ? [] : adminPortsOf(previous);
  const keepPages = pages.length > 0 && onOneServer(fresh.target.provider);
  if (previous !== undefined && pages.length > 0) {
    const file = planFile(previous);
    const names = pages.map(({ name, port }) => `${name} on TCP port ${port}`).join(", ");
    if (keepPages) {
      const holdsPort = pages.some(
        (page) => page.companion === undefined && !isNativeGamePage(previous, page),
      );
      if (holdsPort && deploy.strategy !== "recreate") {
        deploy = { ...deploy, strategy: "recreate", reason: ADMIN_PORTS_RECREATE_NOTE };
      }
      lines.push(
        `Kept adminPorts (${names}) from ${file}. To remove a page, remove it from adminPorts in ${file}.`,
      );
    } else {
      lines.push(
        `Left out adminPorts (${names}) from ${file}: an admin page opens only over the private network of a server OpsCrew creates or your own server.`,
      );
    }
  }

  const withStorage = (plan: DeployPlan): DeployPlan => ({
    ...plan,
    app,
    deploy,
    ...(keepPages ? { adminPorts: [...pages] } : {}),
    ...(storage === undefined ? {} : { storage }),
    ...(companions === undefined ? {} : { companions }),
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
    const ownVolumes = previous.storage?.volumes;
    const nowVolumes = storage?.volumes;
    if (
      ownVolumes !== undefined &&
      !sameStorageVolumes(ownVolumes, nowVolumes) &&
      sameStorageVolumes(nowVolumes, shared.storage?.volumes)
    ) {
      lines.push(
        `Set storage.volumes to ${nowVolumes === undefined ? "none" : showStorageVolumes(nowVolumes)} as in ${planFile(shared)}: the environments built from the same code share it, so ${showStorageVolumes(ownVolumes)} from ${planFile(previous)} no longer applies.`,
      );
    }
    const ownCompanions = previous.companions;
    const nowCompanions = companions;
    if (
      ownCompanions !== undefined &&
      !sameCompanions(ownCompanions, nowCompanions) &&
      sameCompanions(nowCompanions, shared.companions)
    ) {
      lines.push(
        `Set companions to ${nowCompanions === undefined ? "none" : showCompanions(nowCompanions)} as in ${planFile(shared)}: the environments built from the same code share it, so ${showCompanions(ownCompanions)} from ${planFile(previous)} no longer applies.`,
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
  let scaling = fresh.scaling;
  const freshOnSwarm = "swarm" in fresh.target && fresh.target.swarm === true;
  if (
    previous?.scaling?.swarmAutoscale !== undefined &&
    fresh.scaling?.swarmAutoscale === undefined
  ) {
    const file = planFile(previous);
    if (freshOnSwarm) {
      scaling = { ...scaling, swarmAutoscale: previous.scaling.swarmAutoscale };
      lines.push(`Kept scaling.swarmAutoscale from ${file}.`);
    } else {
      lines.push(
        `Left out scaling.swarmAutoscale from ${file}: Swarm autoscaling runs only on a Docker Swarm target (target.swarm: true).`,
      );
    }
  }
  return {
    plan: {
      ...withStorage(fresh),
      target,
      ...(scaling === undefined ? {} : { scaling }),
    },
    lines,
    warnings,
  };
}

/** True when both are absent or describe the same non-web health check. */
function sameHealthCheck(a: HealthCheck | undefined, b: HealthCheck | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "linuxgsm") {
    return b.kind === "linuxgsm" && a.installSeconds === b.installSeconds;
  }
  return (
    a.kind === "process" ||
    (b.kind === "command" &&
      a.command === b.command &&
      a.startPeriodSeconds === b.startPeriodSeconds)
  );
}

/** `app.healthCheck` in a line: its kind, with the command and the times it sets. */
function showHealthCheck(check: HealthCheck): string {
  if (check.kind === "process") return "process";
  if (check.kind === "linuxgsm") {
    return check.installSeconds === undefined
      ? "linuxgsm"
      : `linuxgsm (install ${check.installSeconds}s)`;
  }
  const start =
    check.startPeriodSeconds === undefined ? "" : `, start period ${check.startPeriodSeconds}s`;
  return `command (\`${check.command}\`${start})`;
}

/** True when both are absent or list the exact same public ports in order. */
function samePublicPorts(
  a: readonly PublicPort[] | undefined,
  b: readonly PublicPort[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every(
    (entry, i) =>
      entry.port === b[i]?.port &&
      entry.protocol === b[i]?.protocol &&
      entry.containerPort === b[i]?.containerPort &&
      entry.purpose === b[i]?.purpose &&
      entry.publishMode === b[i]?.publishMode,
  );
}

/** `app.publicPorts` in a line: `25/tcp, 465/tcp`. */
function showPublicPorts(ports: readonly PublicPort[]): string {
  return ports.map(formatPublicPort).join(", ");
}

/** True when both are absent or list the exact same persistent storage volumes in order. */
function sameStorageVolumes(
  a: readonly StorageVolume[] | undefined,
  b: readonly StorageVolume[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every(
    (entry, i) =>
      entry.name === b[i]?.name && entry.dir === b[i]?.dir && entry.purpose === b[i]?.purpose,
  );
}

const stopsForCopy = (snapshot: StorageVolume["snapshot"]): boolean => snapshot === "stopped";

/** The line that says design kept how a snapshot copies the folder `dir`, from the plan `from`. */
const keptSnapshot = (field: string, how: string, dir: string, from: DeployPlan): string =>
  `Kept ${field} ${how} from ${planFile(from)}: it says how a snapshot copies ${dir}. For the default, remove it in ${planFile(from)}.`;

/** The warning that `fresh`, in a Portainer, can't take over `stopped` for `dir` from `from`. */
const leftOutStop = (fresh: DeployPlan, field: string, dir: string, from: DeployPlan): string =>
  `Left out ${field} stopped from ${planFile(from)}: OpsCrew can't stop the app for a copy in a Portainer.${
    fresh.target.provider === "portainer" && fresh.target.swarm === true
      ? ""
      : ` A snapshot there copies ${dir} while the app runs, and a database in it may not open again after a restore.`
  } To choose that yourself, set ${field} to live in ${planFile(fresh)}, or to none and back the folder up yourself.`;

/** `storage.volumes` in a line: `vmail (/var/vmail), rspamd (/var/lib/rspamd)`. */
function showStorageVolumes(volumes: readonly StorageVolume[]): string {
  return volumes.map((v) => `${v.name} (${v.dir})`).join(", ");
}

/** True when both companion lists are absent or canonically identical. */
function sameCompanions(
  a: readonly CompanionService[] | undefined,
  b: readonly CompanionService[] | undefined,
): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

/** `companions` in a line: `postfix, dovecot`. */
function showCompanions(companions: readonly CompanionService[]): string {
  return companions.map((c) => c.name).join(", ");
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
