import type {
  CloudflareClient,
  CloudflareDnsRecord,
  CloudflareZoneRecordInput,
} from "@opscrew/connector-cloudflare";
import {
  type ApplyOptions,
  type ApplyResult,
  HostApplyError,
  type HostFacts,
  type HostPlan,
  type HostStep,
  type HostStepId,
  hostPlanHash,
  mailcowBackupScript,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, CommandOptions, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { MAILCOW, snapshotParts } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { ownProject } from "../../drift/__fixtures__/own-project";
import {
  ED25519_FINGERPRINT,
  FakeHostServer,
  fakeSharedCloudflare,
  freshFacts,
  ownPlan,
  ownRunner,
  ScriptedRunner,
  testPlan,
} from "../../testing";
import { runProvision } from "../run";
import type { ProvisionServices } from "../types";

export const MAIL = {
  runtime: "mailcow",
  hostname: "mail.example.com",
  domain: "example.com",
  timezone: "Europe/Berlin",
} as const;

/** mailcow's public DKIM key as the fake server names it (a public key, not a secret). */
export const DKIM_VALUE = "v=DKIM1;k=rsa;t=s;s=email;p=MIIBpublicKey";

/** A mail server's plan: on the user's own server, or on one OpsCrew creates at Hetzner. */
export function mailPlan(o: { cloud?: boolean; dns?: "cloudflare" | "none" } = {}): DeployPlan {
  const base =
    o.cloud === true ? testPlan({ domain: "shop.example.com" }) : ownPlan({ postgres: false });
  const { healthPath: _path, port: _port, ...app } = base.app;
  const { url: _url, ...deployment } = base.deployment;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...app, name: "post", env: [], healthCheck: { kind: "process" } },
    services: [],
    codeChanges: [],
    deploy: { strategy: "recreate" },
    deployment,
    security: { ...base.security, httpAllowedFrom: "any" },
    dns:
      o.dns === "none"
        ? { provider: "none", domain: MAIL.hostname, proxied: false }
        : { provider: "cloudflare", domain: MAIL.hostname, zone: MAIL.domain, proxied: false },
    mailServer: MAIL,
  });
}

/** The user's own bucket for the copies off the server. */
export const MAIL_BUCKET = {
  provider: "s3",
  endpoint: "https://s3.eu-central-1.wasabisys.com",
  bucket: "post-backups",
  region: "eu-central-1",
} as const;

/** The `about.json` of a mail server's snapshot, without `without`'s parts. */
export function snapshotRecord(o: {
  id: string;
  taken?: string;
  without?: string;
  settings?: Record<string, string>;
}): string {
  return JSON.stringify({
    id: o.id,
    kind: "manual",
    taken: o.taken ?? "2026-12-23T10:00:00Z",
    version: "",
    services: snapshotParts(mailPlan()).map(({ name, kind, file }) =>
      name === o.without
        ? { name, kind, skipped: true }
        : {
            name,
            kind,
            file,
            size: 10,
            ...(name === "mailcow-settings"
              ? {
                  release: MAILCOW.tag,
                  commit: MAILCOW.commit,
                  hostname: MAIL.hostname,
                  maildir: "",
                  ...o.settings,
                }
              : {}),
          },
    ),
  });
}

/** A server with what mailcow needs. */
export const mailFacts = (): HostFacts => freshFacts({ memoryGb: 8 });

type MailcowStep =
  | "mailcow-install"
  | "mailcow-admin"
  | "mailcow-open"
  | "mailcow-snapshots"
  | "mailcow-restore";

/** The mailcow of a fake server: what its inspection answers, and what each step does to it. */
export class FakeMailcow {
  installed = false;
  secured = false;
  published: "refused" | "accepted" | "unknown" = "accepted";
  ports: "none" | "closed" | "open" | "mixed" = "none";
  version: string = MAILCOW.tag;
  /** What keeps mailcow off the server (`port|25 master`). */
  problems: string[] = [];
  containers = [
    "nginx-mailcow running Up 5 minutes",
    "postfix-mailcow running Up 5 minutes (healthy)",
  ];
  /** The step whose next run fails. */
  failAt: MailcowStep | undefined;
  /** What mailcow says to the admin password OpsCrew saved. */
  saved: "accepted" | "refused" = "accepted";
  /** What is there of the snapshots: `<backup.sh> <snapshot.sh> <offsite.env> <scheduled>`. */
  snapshots = "none none none 0";
  /** The restore that stopped halfway: `<id> <safety>`. */
  restoring: string | undefined;
  /** Why the server's own check of the snapshot refuses it, and the settings a restore left out. */
  refuses: string | undefined;
  leftOut: string | undefined;
  /** Whether its release holds the snapshot's, and its MAILDIR_SUB. */
  release: "ok" | "older" = "ok";
  maildir = "";
  /** Its DKIM key. */
  dkim = DKIM_VALUE;
  /** The `about.json` lines `snapshot.sh list` prints, and the `take`s it ran. */
  abouts: string[] = [];
  takes: string[] = [];
  failTake = false;
  /** What the record of its next snapshot says of the settings. */
  settings: NonNullable<Parameters<typeof snapshotRecord>[0]["settings"]> = {};
  /** The id `snapshot.sh take manual` gives its snapshot. */
  next = "20261223T120000Z";
  /** The snapshots copied off the server, and what the script says of a copy that failed. */
  offsite: string[] = [];
  offsiteSaid: string | undefined;
  /** Other mail servers answer it on port 25. */
  port25 = true;

  /** The lines the inspection script prints for this state. */
  inspection(): string {
    const problems = this.problems.map((line) => `problem=${line}`);
    if (!this.installed) return [...problems, "folder=absent", ""].join("\n");
    return [
      ...problems,
      "folder=ours",
      `hostname=${MAIL.hostname}`,
      `commit=${MAILCOW.commit}`,
      "installed=true",
      ...(this.secured ? ["secured=true"] : []),
      ...this.containers.map((line) => `container=${line}`),
      `ports=${this.ports}`,
      "running=true",
      `published=${this.published}`,
      `version=${this.version}`,
      ...(this.secured ? ["domain=ready", `dkim=dkim ${this.dkim}`] : []),
      `snapshots=${this.snapshots}`,
      ...(this.restoring === undefined ? [] : [`restoring=${this.restoring}`]),
      ...(this.leftOut === undefined ? [] : [`leftout=${this.leftOut}`]),
      "",
    ].join("\n");
  }

  run(step: MailcowStep, params: HostStep["params"], secrets: ApplyOptions["secrets"]): void {
    if (step === "mailcow-snapshots") {
      const offsite =
        params.offsite === "off"
          ? "none"
          : params.offsite === "kept"
            ? this.snapshots.split(" ")[2]
            : sha256Hex(secrets?.mailcowOffsiteEnv ?? "");
      const backup = sha256Hex(mailcowBackupScript(String(params.app), String(params.hostname)));
      this.snapshots = [backup, sha256Hex(String(params.script)), offsite, params.schedule ? 1 : 0].join(" ");
      return;
    }
    if (step === "mailcow-restore") {
      this.secured = false;
      this.ports = "closed";
      this.restoring = undefined;
      return;
    }
    if (step === "mailcow-install") {
      this.installed = true;
      this.ports = "closed";
    } else if (step === "mailcow-admin") {
      this.secured = true;
      this.published = "refused";
    } else this.ports = "open";
  }

  /** The answer to a script OpsCrew runs on the server, or none for another command. */
  answer(command: string, input = "") {
    const script = `${command}\n${input}`;
    if (script.includes("mailcow.inspect")) {
      return { exitCode: 0, stdout: this.inspection(), stderr: "" };
    }
    if (script.includes("mailcow.restore.inspect")) {
      return {
        exitCode: 0,
        stdout: `release=${this.release}\nmaildir=${this.maildir}\n`,
        stderr: "",
      };
    }
    if (script.includes("mailcow.restore.try")) {
      return this.refuses === undefined
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode: 3, stdout: "", stderr: `opscrew: ${this.refuses}\n` };
    }
    if (script.includes("snapshot_cmd_take manual")) {
      this.takes.push(/--id ([0-9A-Za-z]+)/.exec(script)?.[1] ?? "");
      return this.failTake
        ? { exitCode: 1, stdout: "", stderr: "mailcow's own backup failed.\n" }
        : { exitCode: 0, stdout: `${this.takes.at(-1)}\n`, stderr: "" };
    }
    if (script.includes('print "disk"')) {
      return { exitCode: 0, stdout: "disk 100000000 60000000\n", stderr: "" };
    }
    if (/snapshot\.sh\b[^\n]*\btake\b[^\n]*\bmanual\b/.test(script)) {
      if (this.failTake) return { exitCode: 1, stdout: "", stderr: "mailcow does not run.\n" };
      this.abouts.push(snapshotRecord({ id: this.next, settings: this.settings }));
      return { exitCode: 0, stdout: `${this.next}\n`, stderr: this.offsiteSaid ?? "" };
    }
    if (/snapshot\.sh\b[^\n]*\blist\b/.test(script)) {
      const copied = script.includes("offsite.done") ? this.offsite.map((id) => `offsite ${id}`) : [];
      const lines = [...this.abouts, ...copied];
      return { exitCode: 0, stdout: lines.map((line) => `${line}\n`).join(""), stderr: "" };
    }
    // The folder a copy off the server is received in.
    if (script.includes("echo \"owner $(id -u) $(id -g)\"")) {
      return { exitCode: 0, stdout: "owner 1000 1000\n", stderr: "" };
    }
    if (script.includes("mailcow.password")) {
      return { exitCode: 0, stdout: `password=${this.saved}\n`, stderr: "" };
    }
    if (script.includes("/dev/tcp/")) {
      return this.port25
        ? { exitCode: 0, stdout: "220", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "" };
    }
    return undefined;
  }
}

/** The host adapter's fake, with mailcow's steps on a {@link FakeMailcow}. */
export class FakeMailServer extends FakeHostServer {
  constructor(
    readonly mailcow: FakeMailcow,
    facts: HostFacts = mailFacts(),
  ) {
    super(facts);
  }

  override async apply(
    remote: RemoteExec,
    plan: HostPlan,
    options: ApplyOptions,
  ): Promise<ApplyResult> {
    const steps = plan.steps.filter((step) => step.id.startsWith("mailcow-"));
    if (plan.purpose === "teardown") {
      const result = await super.apply(remote, plan, options);
      if (steps.length > 0) this.mailcow.installed = false;
      return result;
    }
    if (steps.length === 0) return super.apply(remote, plan, options);
    if (options.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
    this.applies.push({ plan, options });
    const applied: HostStepId[] = [];
    for (const { id, state, params } of steps) {
      if (state !== "change") continue;
      if (this.mailcow.failAt === id) {
        this.mailcow.failAt = undefined;
        if (id === "mailcow-restore") {
          Object.assign(this.mailcow, {
            secured: false,
            ports: "closed",
            restoring: `${params.id} ${params.safety ?? "none"}`,
          });
        }
        throw new HostApplyError("COMMAND_FAILED", `${id} stopped.`, applied);
      }
      this.mailcow.run(id as MailcowStep, params, options.secrets);
      applied.push(id);
    }
    return { applied, skipped: [] };
  }
}

/** A Cloudflare zone's DNS records in memory, over the shared client's fake. */
export function mailZone(records: Omit<CloudflareDnsRecord, "id" | "ttl">[] = []) {
  let next = 1;
  const all: CloudflareDnsRecord[] = records.map((r) => ({ ...r, ttl: 1, id: `r${next++}` }) as CloudflareDnsRecord);
  const client: CloudflareClient = Object.assign(fakeSharedCloudflare(), {
    findZone: async () => ({ id: "z1", name: MAIL.domain, status: "active", nameServers: [] }),
    listDnsRecords: async (_zone: string, filter: { name?: string; type?: string } = {}) =>
      all.filter(
        (r) =>
          (filter.name === undefined || r.name === filter.name) &&
          (filter.type === undefined || r.type === filter.type),
      ),
    createZoneRecords: async (_zone: string, posts: readonly CloudflareZoneRecordInput[]) =>
      posts.map((post) => {
        const id = `r${next++}`;
        all.push({ content: "", ...post, id } as CloudflareDnsRecord);
        return id;
      }),
    updateRecord: async (_zone: string, id: string, fields: Partial<CloudflareDnsRecord>) =>
      Object.assign(all.find((r) => r.id === id) ?? {}, fields),
    deleteRecord: async (_zone: string, id: string) => {
      all.splice(
        all.findIndex((r) => r.id === id),
        1,
      );
    },
  } as never);
  return { all, client };
}

/** A git project whose plan is a mail server on the user's own server, with every fake it needs. */
export async function mailProject(
  o: {
    dns?: "cloudflare" | "none";
    records?: Parameters<typeof mailZone>[0];
    snapshots?: DeployPlan["snapshots"];
    answer?: (request: ApprovalRequest) => boolean | { approved: boolean; confirmation?: string };
  } = {},
) {
  const mailcow = new FakeMailcow();
  const host = new FakeMailServer(mailcow);
  const zone = mailZone(o.records);
  const plan = {
    ...mailPlan(o.dns === undefined ? {} : { dns: o.dns }),
    ...(o.snapshots === undefined ? {} : { snapshots: o.snapshots }),
  };
  const project = await ownProject({
    plan,
    ...(o.answer === undefined ? {} : { answer: o.answer }),
  });
  const base = ownRunner();
  const runner = new ScriptedRunner(async (command, args, options?: CommandOptions) => {
    const answer =
      command === "ssh" ? mailcow.answer(args.join(" "), String(options?.input ?? "")) : undefined;
    return answer ?? base.run(command, args, options);
  });
  const services: ProvisionServices = {
    ...project.services,
    own: { host, homeDir: project.home },
    sharedCloudflare: zone.client,
  };
  return { ...project, plan, deps: { ...project.deps, runner }, runner, host, mailcow, zone, services };
}

/** A {@link mailProject} that was provisioned, so its plan has nothing more to change. */
export async function provisionedMailProject(o: Parameters<typeof mailProject>[0] = {}) {
  const s = await mailProject(o);
  await runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT });
  s.engine.changes = [];
  s.handler.requests.length = 0;
  return { ...s, plan: await readArtifact("plan", s.deps.paths.files.plan) };
}

/** Turns the copy off the server on in the plan of `s`, in {@link MAIL_BUCKET}. */
export async function turnOnOffsite(s: MailProject): Promise<DeployPlan> {
  const file = s.deps.paths.files.plan;
  const plan = DeployPlanSchema.parse({
    ...(await readArtifact("plan", file)),
    snapshots: { offsite: MAIL_BUCKET },
  });
  await writeArtifact("plan", file, plan);
  return plan;
}

export type MailProject = Awaited<ReturnType<typeof mailProject>>;
