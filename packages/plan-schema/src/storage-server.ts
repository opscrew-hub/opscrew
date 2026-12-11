/**
 * The app's storage server (feature 076): `servers[].storage` marks an extra server as the one
 * that keeps the app's private files, over SFTP and signed links (`sftp-links`) or as Garage's S3
 * (`s3`), on an attached volume of a server OpsCrew creates or in a folder of the user's own server.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type CloudProviderDeclaration } from "@opscrew/contracts";
import { orText } from "@opscrew/core";
import { z } from "zod";
import type { PlanService } from "./components";
import { cleanStorageDir, FqdnSchema } from "./enums";
import { monitoringOf } from "./monitoring";
import type { MonitoringSettings } from "./plan";
import { storageDirsOverlap } from "./storage-volumes";

/**
 * Folders of the server, OpsCrew's own and the system's, a storage folder must be neither in nor a
 * parent of: the off-site copy archives the storage folder, and the destroy undo keeps it.
 */
const REFUSED_DIRS = [
  "/srv/apps",
  "/srv/edge",
  "/srv/data",
  "/srv/storage-edge",
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/boot",
  "/etc",
];

/** `storage.dir`: an absolute folder on the user's own server, written clean, of its own. */
const StorageServerDirSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9._/-]*$/, {
    message:
      'must be an absolute folder on the server such as `/mnt/files`, using only letters, digits, ".", "_", "-" and "/"',
  })
  .superRefine((dir, ctx) => {
    const problem = (message: string) => ctx.addIssue({ code: "custom", message });
    if (dir.split("/").includes("..")) {
      return problem("must have no `..` segment: name the folder itself, such as `/mnt/files`");
    }
    const clean = cleanStorageDir(dir);
    if (clean === "/") {
      return problem("must not be `/`: name a folder of its own, such as `/mnt/files`");
    }
    if (clean !== dir) return problem(`must be written clean: use ${clean}`);
    const refused = REFUSED_DIRS.find((root) => storageDirsOverlap(dir, root));
    if (refused !== undefined) {
      problem(
        `must be neither in nor a parent of ${refused}, which belongs to OpsCrew or the system; choose another folder, such as /mnt/files`,
      );
    }
  });

/**
 * `servers[].storage`: the server is the app's storage server, and runs only that (FR-7601). The
 * rules across the plan (the volume against the provider, one storage server, the hostname) are
 * {@link checkStorageServer}'s.
 */
export const StorageServerSchema = z.strictObject({
  /**
   * `sftp-links`: the app writes over SFTP on the private network and hands out signed links;
   * `s3`: the app's bucket is Garage on this server (`storage.objectStorage.provider: garage`).
   */
  kind: z.enum(["sftp-links", "s3"]),
  /** Where visitors fetch the files, inside the plan's DNS zone; design fills `storage.<domain>`. */
  hostname: FqdnSchema,
  /** The attached volume's size in whole GB, within the provider's; a server OpsCrew creates only. */
  volumeGb: z
    .int({ error: "must be a whole number of GB" })
    .positive("must be at least 1 GB")
    .optional(),
  /** The folder the files live in on the user's own server (required there, and only there). */
  dir: StorageServerDirSchema.optional(),
  /** True when `dir` must be a mount point, so no file lands on the root disk; own server only. */
  mount: z.boolean().optional(),
});
export type StorageServer = z.output<typeof StorageServerSchema>;

/** An add-on's settings as far as its hostname goes. */
type HostnameSettings = { enabled?: boolean; access?: string; hostname?: string | undefined };

/** What {@link checkStorageServer} reads of a plan (a parsed plan, or one inside its own rules). */
export interface StorageServerFields {
  app: { servers?: readonly string[] | undefined };
  dns?: { domain?: string | undefined; zone?: string | undefined } | undefined;
  servers?:
    | readonly { name: string; target: { provider: string }; storage?: StorageServer | undefined }[]
    | undefined;
  services: readonly PlanService[];
  processes?:
    | {
        workers?:
          | readonly { enabled?: boolean; servers?: readonly string[] | undefined }[]
          | undefined;
      }
    | undefined;
  storage?: { objectStorage?: { provider: string } | undefined } | undefined;
  observability?:
    | { monitoring?: MonitoringSettings | undefined; beszel?: HostnameSettings | undefined }
    | undefined;
  gitea?: HostnameSettings | undefined;
  headscale?: HostnameSettings | undefined;
  portainer?: HostnameSettings | undefined;
}

type Issue = (path: (string | number)[], message: string) => void;

/**
 * The storage server's rules across the plan (FR-7602-FR-7605): its volume against its provider's
 * declaration (`declarations`, the generated list's; a test passes its own) or its folder on the
 * user's own server, one storage server running nothing else, and its hostname.
 */
export function checkStorageServer(
  plan: StorageServerFields,
  ctx: z.RefinementCtx,
  declarations: readonly CloudProviderDeclaration<RegExp>[] = CLOUD_PROVIDER_DECLARATIONS,
): void {
  const issue: Issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const servers = plan.servers ?? [];
  const index = servers.findIndex((server) => server.storage !== undefined);
  const server = servers[index];
  if (server?.storage === undefined) return;
  for (const [i, other] of servers.entries()) {
    if (i > index && other.storage !== undefined) {
      issue(
        ["servers", i, "storage"],
        `makes "${other.name}" a second storage server, but "${server.name}" is the plan's storage server already; remove storage from one of them`,
      );
    }
  }
  checkPlace(server.target.provider, server.storage, ["servers", index], issue, declarations);
  checkRole(plan, server.name, server.storage.kind, ["servers", index, "storage", "kind"], issue);
  checkHostname(plan, server.storage.hostname, ["servers", index, "storage", "hostname"], issue);
}

/** The volume on a server OpsCrew creates, or the folder on the user's own server (FR-7603, FR-7604). */
function checkPlace(
  provider: string,
  storage: StorageServer,
  at: (string | number)[],
  issue: Issue,
  declarations: readonly CloudProviderDeclaration<RegExp>[],
): void {
  const field = (name: string) => [...at, "storage", name];
  if (provider === "own") {
    if (storage.volumeGb !== undefined) {
      issue(
        field("volumeGb"),
        "is only for a server OpsCrew creates, which gets a volume of that size; on a server you own the files live in storage.dir, so remove volumeGb",
      );
    }
    if (storage.dir === undefined) {
      issue(
        field("dir"),
        "is required on a server you own: the folder the files live in, such as /mnt/files",
      );
    }
    return;
  }
  for (const name of ["dir", "mount"] as const) {
    if (storage[name] !== undefined) {
      issue(
        field(name),
        `is only for a server you own; a server OpsCrew creates keeps the files on its volume, so remove ${name}`,
      );
    }
  }
  const volume = declarations.find((declared) => declared.id === provider)?.volume;
  if (volume === undefined) {
    const offering = declarations.filter((declared) => declared.volume !== undefined);
    const others =
      offering.length > 0
        ? `use a provider that has one (${orText(offering.map((declared) => declared.id))}), or`
        : "no provider in OpsCrew has one yet, so use";
    issue(
      [...at, "target", "provider"],
      `is "${provider}", which has no volume OpsCrew can attach, so a storage server can't be created there; ${others} a server you own there (target: { provider: own } with storage.dir)`,
    );
    return;
  }
  const sizes = `from ${volume.minGb} to ${volume.maxGb} GB, the sizes ${provider} offers`;
  if (storage.volumeGb === undefined) {
    issue(
      field("volumeGb"),
      `is required on a server OpsCrew creates: the size of the volume that keeps the files, ${sizes}`,
    );
  } else if (storage.volumeGb < volume.minGb || storage.volumeGb > volume.maxGb) {
    issue(field("volumeGb"), `is ${storage.volumeGb}; it must be ${sizes}`);
  }
}

/** The storage server runs only storage (FR-7602): no copy, replica, monitoring or other service. */
function checkRole(
  plan: StorageServerFields,
  name: string,
  kind: StorageServer["kind"],
  kindAt: (string | number)[],
  issue: Issue,
): void {
  const onlyStorage = `"${name}" is the storage server, which runs only the app's storage`;
  for (const [i, server] of (plan.app.servers ?? []).entries()) {
    if (server === name) {
      issue(["app", "servers", i], `${onlyStorage}; put the web copy on another server`);
    }
  }
  for (const [wi, worker] of (plan.processes?.workers ?? []).entries()) {
    // A disabled worker runs no copy, as a disabled service doesn't run (appCopyServers).
    if (worker.enabled === false) continue;
    for (const [si, server] of (worker.servers ?? []).entries()) {
      if (server === name) {
        issue(
          ["processes", "workers", wi, "servers", si],
          `${onlyStorage}; put the worker copy on another server`,
        );
      }
    }
  }
  const where = monitoringOf(plan)?.where;
  if (where?.kind === "server" && where.server === name) {
    issue(
      ["observability", "monitoring", "where", "server"],
      `${onlyStorage}; run the monitoring stack on another server`,
    );
  }
  if (where?.kind === "shared" && where.owner.server === name) {
    issue(
      ["observability", "monitoring", "where", "owner", "server"],
      `${onlyStorage}, so it can't be the network's outside member, another plan's monitoring server; name that server otherwise`,
    );
  }
  const s3 = kind === "s3" && plan.storage?.objectStorage?.provider === "garage";
  if (kind === "s3" && !s3) {
    issue(
      kindAt,
      'is "s3", which serves the app\'s bucket from Garage on the storage server: set storage.objectStorage.provider "garage", or use kind "sftp-links"',
    );
  }
  for (const [i, service] of plan.services.entries()) {
    if (!service.enabled) continue;
    if (service.replica?.server === name) {
      issue(
        ["services", i, "replica", "server"],
        `${onlyStorage}; put the standby on another server`,
      );
    }
    const garage = s3 && service.kind === "garage";
    if (service.server === name && !garage) {
      const instead =
        kind === "s3" ? "but the Garage service of storage.objectStorage" : `with kind "${kind}"`;
      issue(
        ["services", i, "server"],
        `is "${name}", the storage server, which runs no service ${instead}; place ${service.name} on another server`,
      );
    } else if (garage && service.server !== name) {
      issue(
        ["services", i, "server"],
        `must be "${name}": with storage kind "s3" the app's bucket is Garage on the storage server`,
      );
    }
  }
  if (s3 && !plan.services.some((service) => service.enabled && service.kind === "garage")) {
    issue(
      kindAt,
      `is "s3", which serves the app's bucket from Garage on the storage server: add the Garage service with server "${name}" (opscrew design does)`,
    );
  }
}

/**
 * The storage hostname (FR-7605): the plan has a domain, and the name is inside its zone and none
 * of the plan's other names.
 */
function checkHostname(
  plan: StorageServerFields,
  hostname: string,
  at: (string | number)[],
  issue: Issue,
): void {
  const domain = plan.dns?.domain;
  const zone = plan.dns?.zone;
  if (domain === undefined) {
    issue(
      at,
      "needs dns.domain: the storage server is reached at a name in the app's domain; set dns.domain",
    );
    return;
  }
  if (zone !== undefined && hostname !== zone && !hostname.endsWith(`.${zone}`)) {
    issue(at, `must be inside ${zone}, the plan's DNS zone, such as storage.${domain}`);
  }
  if (hostname === domain || hostname === `www.${domain}`) {
    issue(
      at,
      `must differ from the app's domain (${domain}) and its www. alias: use storage.${domain}`,
    );
  }
  const others: [string, HostnameSettings | undefined][] = [
    ["gitea.hostname", plan.gitea?.enabled === true ? plan.gitea : undefined],
    ["headscale.hostname", plan.headscale?.enabled === true ? plan.headscale : undefined],
    ["portainer.hostname", plan.portainer?.access === "subdomain" ? plan.portainer : undefined],
    [
      "observability.beszel.hostname",
      plan.observability?.beszel?.access === "subdomain" ? plan.observability.beszel : undefined,
    ],
  ];
  for (const [field, settings] of others) {
    if (settings?.hostname === hostname) {
      issue(at, `must differ from ${field} (${hostname}); give the storage server its own name`);
    }
  }
}
