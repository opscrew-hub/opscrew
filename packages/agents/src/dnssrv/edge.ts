/**
 * The edge proxy in front of a domain in OpsCrew Managed DNS (#599): where the domain's records
 * point and what proves its names to the edge, read from the infrastructure's outputs. The
 * outputs have the same names for every edge (`@opscrew/iac-templates`, `infra`).
 */
import { join } from "node:path";
import type { CommandRunner, ResourceChange } from "@opscrew/contracts";
import {
  ensureStateDir,
  listText,
  normalizeHostName,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import { EDGE_PROVIDERS, edgeProvider } from "@opscrew/edge-providers";
import { certificateLaterHosts, proxyingEdge, rootMainFile } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";

/** Where the records of an app behind an edge point. */
export interface DnssrvEdge {
  displayName: string;
  /** The edge's hostname: the CNAME (below the zone's apex) or ALIAS (at it) target. */
  cname: string;
  /** The edge's anycast addresses for a zone's apex; empty when it publishes none. */
  ipv4: readonly string[];
  ipv6: readonly string[];
  /** The CNAME records that prove the names to the edge's certificate authority. */
  validation: readonly { name: string; target: string }[];
}

const OutputsSchema = z.object({
  edge_cname_target: z.string().min(1).nullish(),
  edge_ipv4_targets: z.array(z.ipv4()).nullish(),
  edge_ipv6_targets: z.array(z.ipv6()).nullish(),
  edge_tls_validation_records: z
    .record(
      z.string(),
      z.object({ type: z.string(), name: z.string().min(1), value: z.string().min(1) }),
    )
    .nullish(),
});

const hostname = (value: string) => value.trim().replace(/\.+$/, "").toLowerCase();

/** The hostnames an edge serves for the plan's domain: the domain, and `www.` with `dns.www`. */
export function edgeHostnames(plan: Pick<DeployPlan, "dns">): string[] {
  const { domain, www } = plan.dns;
  return domain === undefined ? [] : [domain, ...(www ? [`www.${domain}`] : [])];
}

/** The names a certificate authority reads to prove the domain and its `www.`. */
export function validationNames(domain: string): string[] {
  return [
    `_acme-challenge.${domain}`,
    ...(domain.startsWith("www.") ? [] : [`_acme-challenge.www.${domain}`]),
  ];
}

/**
 * True for an edge that gets its certificate by a DNS record, before any visitor reaches it; the
 * others get it only once the name points at them.
 */
export function edgeProvesByDns(plan: Pick<DeployPlan, "dns">): boolean {
  if (plan.dns.edge === undefined) return false;
  const outputs = edgeProvider(plan.dns.edge).terraform.root?.edgeDnsOutputs;
  return outputs?.tlsValidationRecords !== undefined;
}

/**
 * The edges an infrastructure plan's `changes` delete, except `stays`, which loses only a part
 * (`www.` turned off): their provider ids. No name may point at one of them by then.
 */
export function edgesDeleted(changes: readonly ResourceChange[], stays?: string): string[] {
  return EDGE_PROVIDERS.filter(
    ({ id, terraform }) =>
      id !== stays &&
      changes.some(
        ({ action, address, type }) =>
          action === "delete" &&
          address.startsWith("module.edge.") &&
          type.startsWith(`${terraform.provider.name}_`),
      ),
  ).map(({ id }) => id);
}

/**
 * The edge in front of the plan's domain, from the infrastructure's `outputs`; undefined without
 * `dns.edge`, or while the outputs don't have its hostname.
 */
export function dnssrvEdgeOf(
  plan: Pick<DeployPlan, "dns">,
  outputs: Readonly<Record<string, unknown>>,
): DnssrvEdge | undefined {
  const { domain, edge } = plan.dns;
  if (edge === undefined || domain === undefined) return undefined;
  const { displayName } = edgeProvider(edge);
  const parsed = OutputsSchema.safeParse(outputs);
  if (!parsed.success) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `The infrastructure's outputs describe ${displayName} in a shape OpsCrew does not know, so OpsCrew did not write the domain's records.`,
      { hint: "Update OpsCrew (npx opscrew@latest), then run the command again." },
    );
  }
  const found = parsed.data;
  if (found.edge_cname_target === undefined || found.edge_cname_target === null) return undefined;
  const allowed = validationNames(domain);
  const validation = Object.values(found.edge_tls_validation_records ?? {}).map((record) => {
    const name = hostname(record.name);
    if (record.type !== "CNAME" || !allowed.includes(name)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${displayName} asks for a ${record.type} record at ${name} to prove the domain, which OpsCrew can't write in OpsCrew Managed DNS.`,
        { hint: "Update OpsCrew (npx opscrew@latest), then run the command again." },
      );
    }
    return { name, target: hostname(record.value) };
  });
  return {
    displayName,
    cname: hostname(found.edge_cname_target),
    ipv4: found.edge_ipv4_targets ?? [],
    ipv6: found.edge_ipv6_targets ?? [],
    validation: validation.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * `.opscrew/dnssrv-edge.json`, on this computer only: where the edge was at the last apply, for the
 * commands that don't read the infrastructure state (drift, destroy, a plan's hash before the
 * apply), and whether the server gets its certificate through the domain's DNS.
 */
const RecordSchema = z.object({
  edge: z
    .object({
      id: z.string(),
      domain: z.string(),
      www: z.boolean().optional(),
      displayName: z.string(),
      cname: z.string(),
      ipv4: z.array(z.string()),
      ipv6: z.array(z.string()),
      validation: z.array(z.object({ name: z.string(), target: z.string() })),
    })
    .optional(),
  /**
   * The names OpsCrew wrote at the server's own address, without an edge (#607): the domain and its
   * `www.`, or the previews' wildcard.
   */
  served: z
    .object({
      domain: z.string(),
      hostnames: z.array(z.string()),
      ipv4: z.string(),
      ipv6: z.string().optional(),
    })
    .optional(),
  /**
   * The names of the certificate the server renews (`usesDns01OriginCertificate`), and the DNS
   * provider that proves them when it isn't OpsCrew Managed DNS (#607).
   */
  certificate: z
    .object({ domain: z.string(), www: z.boolean(), dns: z.string().optional() })
    .optional(),
  /**
   * The edge whose requests alone the server still answers, although the app's names left it: set
   * when they moved, until a provision finishes. Nobody reaches the app in between.
   */
  closedFor: z.string().optional(),
});

type EdgeRecord = z.infer<typeof RecordSchema>;

/** Where the record is, for a message that has the user delete it. */
export const edgeRecordFile = (paths: Pick<ProjectPaths, "stateDir">): string =>
  join(paths.stateDir, "dnssrv-edge.json");

/** The record; one that is missing or can't be read is empty, as the next provision writes it. */
async function readRecord(paths: Pick<ProjectPaths, "stateDir">): Promise<EdgeRecord> {
  try {
    const text = await readTextIfExists(edgeRecordFile(paths));
    return text === undefined ? {} : (RecordSchema.safeParse(JSON.parse(text)).data ?? {});
  } catch {
    return {};
  }
}

async function updateRecord(paths: ProjectPaths, change: Partial<EdgeRecord>): Promise<void> {
  const current = await readRecord(paths);
  const next = { ...current, ...change };
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  await ensureStateDir(paths);
  await writeFileAtomic(edgeRecordFile(paths), `${JSON.stringify(next, null, 2)}\n`);
}

/** The edge the last apply here recorded, with the domain it served then, whatever the plan says now. */
export async function readRecordedEdge(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<EdgeRecord["edge"]> {
  return (await readRecord(paths)).edge;
}

/** The names at the server's own address, as the last records plan here wrote them. */
export async function readServedNames(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<EdgeRecord["served"]> {
  return (await readRecord(paths)).served;
}

/** Records those names of `plan` at `address`; without an address it forgets them. */
export async function recordServedNames(
  paths: ProjectPaths,
  plan: Pick<DeployPlan, "dns"> & Partial<Pick<DeployPlan, "environment">>,
  address: { ipv4: string; ipv6?: string | undefined } | undefined,
): Promise<void> {
  const previews = plan.environment?.previews?.domain;
  const domain = previews ?? plan.dns.domain;
  await updateRecord(paths, {
    served:
      address === undefined || domain === undefined
        ? undefined
        : {
            domain,
            hostnames: previews === undefined ? edgeHostnames(plan) : [`*.${previews}`],
            ipv4: address.ipv4,
            ...(address.ipv6 === undefined ? {} : { ipv6: address.ipv6 }),
          },
  });
}

/** The domain the app was last deployed at, from any computer; undefined at an address. */
export function servedDomain(
  plan: Pick<DeployPlan, "deployment">,
  url: unknown = plan.deployment.url,
): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { hostname: domain } = new URL(url);
  return /[a-z]$/i.test(domain) ? normalizeHostName(domain) : undefined;
}

/** True for an edge's hostname that OpsCrew named for one app: the apps of an account share others. */
export const isOwnEdgeAddress = (cname: string): boolean => cname.startsWith("opscrew-");

/**
 * The edge in front of the plan's domain as the last apply here left it, when it is known. At an
 * address that apps share, only for the domain deployed last: since then the app may have moved
 * from another computer, and another app may serve this name there.
 */
export async function readDnssrvEdge(
  paths: Pick<ProjectPaths, "stateDir">,
  plan: Pick<DeployPlan, "dns" | "deployment">,
): Promise<DnssrvEdge | undefined> {
  const edge = await readRecordedEdge(paths);
  if (edge === undefined || edge.id !== plan.dns.edge || edge.domain !== plan.dns.domain) {
    return undefined;
  }
  if (!isOwnEdgeAddress(edge.cname) && servedDomain(plan) !== edge.domain) return undefined;
  const { id: _id, domain: _domain, www: _www, ...found } = edge;
  return found;
}

/** Records where the edge is after an apply; `undefined` forgets it. */
export async function recordDnssrvEdge(
  paths: ProjectPaths,
  plan: Pick<DeployPlan, "dns">,
  edge: DnssrvEdge | undefined,
): Promise<void> {
  const { edge: id, domain, www } = plan.dns;
  await updateRecord(paths, {
    edge:
      edge === undefined || id === undefined || domain === undefined
        ? undefined
        : {
            id,
            domain,
            www,
            displayName: edge.displayName,
            cname: edge.cname,
            ipv4: [...edge.ipv4],
            ipv6: [...edge.ipv6],
            validation: [...edge.validation],
          },
  });
}

/** What reads the project's committed files. */
interface CommittedDeps {
  paths: Pick<ProjectPaths, "root">;
  runner: CommandRunner;
}

/** A file as last committed, or as it is on disk without a commit. */
export async function committedFile(
  { paths: { root }, runner }: CommittedDeps,
  path: string,
): Promise<string | undefined> {
  const shown = await runner
    .run("git", ["show", `HEAD:${path}`], { cwd: root })
    .catch(() => undefined);
  return shown?.exitCode === 0 ? shown.stdout : await readTextIfExists(join(root, path));
}

/**
 * The infrastructure's root files as last committed, or as they are on disk without a commit: a
 * run that only planned has written them already.
 */
export async function committedInfrastructure(
  deps: CommittedDeps,
  plan: Pick<DeployPlan, "infra">,
): Promise<{ main: string | undefined; values: string | undefined }> {
  const mainFile = rootMainFile(plan);
  return {
    main: await committedFile(deps, mainFile),
    values: await committedFile(deps, mainFile.replace(/main\.tf$/, "terraform.tfvars.json")),
  };
}

const ValuesSchema = z.object({ domain: z.string(), www: z.boolean() });

/**
 * Whether the committed infrastructure serves `www.` of `domain`; undefined when it doesn't say, or
 * serves another domain.
 */
export async function committedWww(
  deps: CommittedDeps,
  plan: Pick<DeployPlan, "infra">,
  domain: string,
): Promise<boolean | undefined> {
  const { values } = await committedInfrastructure(deps, plan);
  try {
    const found = ValuesSchema.safeParse(JSON.parse(values ?? "")).data;
    return found?.domain === domain ? found.www : undefined;
  } catch {
    return undefined;
  }
}

/** The names of the certificate the server renews through the domain's DNS, as recorded here. */
export async function recordedCertificate(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<EdgeRecord["certificate"]> {
  return (await readRecord(paths)).certificate;
}

export async function recordCertificate(
  paths: ProjectPaths,
  certificate: EdgeRecord["certificate"],
): Promise<void> {
  await updateRecord(paths, { certificate });
}

/** The edge whose requests alone the server answers although the app's names left it. */
export async function closedFor(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<string | undefined> {
  return (await readRecord(paths)).closedFor;
}

export async function recordClosedFor(
  paths: ProjectPaths,
  displayName: string | undefined,
): Promise<void> {
  await updateRecord(paths, { closedFor: displayName });
}

/**
 * The hostnames whose certificate the edge doesn't have a plan applied for yet (#599): HTTPS isn't
 * ready there. Empty for an edge that gets its certificates without the names pointing at it.
 */
export function edgeCertificatesPending(plan: Pick<DeployPlan, "dns" | "deployment">): string[] {
  const later = certificateLaterHosts(plan);
  const { edgeNames } = plan.deployment;
  if (edgeNames === undefined || edgeNames.edge !== proxyingEdge(plan)) return later;
  const asked = edgeNames.at === undefined && edgeNames.hostnames.length > 0;
  return asked ? edgeHostnames(plan) : later;
}

/** What `status` and `verify` say of {@link edgeCertificatesPending}; undefined with none. */
export function edgeCertificateNote(
  plan: Pick<DeployPlan, "dns" | "deployment">,
): { problem: string; fix: string } | undefined {
  const hosts = edgeCertificatesPending(plan);
  const edge = proxyingEdge(plan);
  if (hosts.length === 0 || edge === undefined) return undefined;
  const { displayName } = edgeProvider(edge);
  return {
    problem: `HTTPS isn't ready yet at ${displayName} for ${listText(hosts)}: ${displayName} was not asked for the certificate, which it issues only once the name points at it.`,
    fix: "Run `opscrew provision`: once the name resolves to the edge, it shows the plan for the certificate and asks for its approval.",
  };
}
