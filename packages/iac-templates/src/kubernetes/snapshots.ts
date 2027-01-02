/**
 * Snapshots of the databases in the app's namespace (feature 125, D7): a Job whose Pod dumps each
 * database with its own image into a folder of the Pod, then encrypts and uploads the dumps as the
 * off-server copies of a server are. A schedule is a CronJob of the same Job. No copy stays in the
 * cluster, and the key that opens one is never there.
 */
import {
  type DeployPlan,
  kubernetesDatabases,
  type PlanService,
  releaseSnapshotMinutes,
  type SnapshotOffsite,
  snapshotOffsiteOf,
  snapshotScheduleOf,
} from "@opscrew/plan-schema";
import { offsiteExpires } from "../infra/storage";
import {
  aboutPart,
  aboutStart,
  ageFunctions,
  OFFSITE_MEMORY_MB,
  offsiteLogin,
  offsitePlace,
  offsiteRetention,
  offsiteRoot,
  PORTAINER_OFFSITE_VARIABLES,
  putFunction,
  rcloneSettings,
} from "../offsite";
import { IMAGES } from "../pins";
import { shellQuote } from "../runtime/services";
import { onlineCopy, type SnapshotPart, scheduleHours, snapshotParts } from "../workflow/snapshots";
import {
  databaseImageOf,
  type KubernetesDatabaseImages,
  kubernetesDatabaseFacts,
} from "./databases";
import { k8sDatabaseName, k8sWorkloadName, sanitizeK8sName } from "./names";
import {
  commonLabels,
  containerResources,
  containerSecurityContext,
  HELPER_USER,
  type K8sObject,
  kubernetesTarget,
  podSecurityContext,
  selectorLabels,
  shellCommand,
  waitForDatabases,
} from "./workloads";

/** Who asks for the snapshot a Job takes. A schedule's has a CronJob. */
export type KubernetesSnapshotKind = "manual" | "release" | "scheduled";

/** What the line of the Job's log starts with that says what the snapshot holds (`about.json`). */
export const K8S_SNAPSHOT_RESULT = "opscrew-snapshot";

/** The digest of the app's image the data is of, in the upload's environment. */
const VERSION = "OPSCREW_SNAPSHOT_VERSION";

/** How long a snapshot may take at most. One on a schedule also ends before the next is due. */
export const MOST_HOURS = 6;

/** A dump's memory limit: the database's own client writes as it reads. */
export const DUMP_MEMORY_MB = 256;

/** The Pod's folder for the dumps, gone with the Pod. */
const FOLDER = "/snapshot";

export interface DatabaseCopy {
  service: PlanService;
  part: SnapshotPart;
  /** The size of its volume, which its dump may not pass. */
  sizeGb: number;
}

/** What a snapshot of the cluster's databases copies, and to where; undefined without a place. */
export function copiesOf(
  plan: DeployPlan,
): { databases: DatabaseCopy[]; offsite: SnapshotOffsite } | undefined {
  const offsite = snapshotOffsiteOf(plan);
  const volumes = kubernetesTarget(plan).databaseVolumes ?? {};
  const parts = new Map(snapshotParts(plan).map((part) => [part.name, part]));
  const databases = kubernetesDatabases(plan).flatMap((service) => {
    const part = parts.get(service.name);
    const volume = volumes[service.name];
    return part === undefined || volume === undefined
      ? []
      : [{ service, part, sizeGb: volume.sizeGb }];
  });
  return offsite === undefined || databases.length === 0 ? undefined : { databases, offsite };
}

/**
 * Name of the `Secret` with the login of the place the copies go to, and the age key they are
 * encrypted to. Undefined when the plan copies nothing.
 */
export function k8sOffsiteSecretName(plan: DeployPlan): string | undefined {
  return copiesOf(plan) === undefined ? undefined : k8sWorkloadName(plan.app.name, "offsite");
}

/** How often restore drills run in the cluster; undefined without a schedule or anything to drill. */
export function k8sDrillSchedule(plan: DeployPlan): "weekly" | "daily" | undefined {
  const every = plan.snapshots?.drills?.schedule;
  return copiesOf(plan) === undefined ? undefined : every;
}

/** True when a release in the cluster takes a snapshot first: only when the plan asks for it. */
export function releaseTakesKubernetesSnapshot(plan: DeployPlan): boolean {
  return plan.deploy.snapshots === true && copiesOf(plan) !== undefined;
}

/** The exit code of a container that had too little room, which a drill tells from other ends. */
export const FULL_DISK_CODE = 3;

/**
 * Stops unless the node's disk has `$need` KiB for `what` in `folder`, and as much left beside it as a
 * server's snapshots leave: the live database may be on that disk too.
 */
export const roomFor = (folder: string, what: string): string =>
  `df -Pk ${folder} | awk -v need="$need" 'END { keep = $2 / 10; if (keep < 1048576) keep = 1048576; exit !($4 - need >= keep) }' || { echo "OpsCrew: ${what} needs up to $(((need + 1023) / 1024)) MiB on the disk of the cluster's node, where 1 GiB and 10% of the disk must stay free beside it. Free some space there, or give the node a bigger disk." >&2; exit ${FULL_DISK_CODE}; }`;

/** The volume for `/tmp` of `service`'s containers in a Job: each database's user has files of its own. */
export const tmpOf = ({ name }: Pick<PlanService, "name">) => ({
  name: `tmp-${sanitizeK8sName(name)}`,
  emptyDir: {},
});

/** What a dump's container runs. A dump there is no room for, and one too big, each have their words. */
export function dumpScript(
  plan: DeployPlan,
  { service, part }: DatabaseCopy,
  folder: string = FOLDER,
): string {
  const host = k8sDatabaseName(plan, service);
  const copy = onlineCopy(part, '"$t"', host);
  if (copy === undefined) throw new Error(`${service.name} can't be copied while it runs.`);
  const { name } = service;
  const { size, login } = kubernetesDatabaseFacts(service);
  return [
    "umask 027",
    `cd ${folder} || exit 1`,
    // The snapshot's id is when its first dump began.
    "[ -f id ] || date -u +%Y%m%dT%H%M%SZ > id",
    `t=${folder}/${part.file}`,
    `${login()} || exit 1`,
    `need="$(${size(host)})" || { echo "OpsCrew: ${name} could not say how large it is; the reason is above." >&2; exit 1; }`,
    // A restore asks the database's volume for as much.
    `echo "$need" > "$t.kb"`,
    roomFor(folder, `the dump of ${name}`),
    // In blocks of 512 bytes. What writes past it ends at once.
    `(ulimit -f $((ROOM_KB * 2)) && ${copy}) && exit 0`,
    `size=$(wc -c < "$t" 2> /dev/null || echo 0) code=${FULL_DISK_CODE}`,
    'if [ "$size" -ge $((ROOM_KB * 1024)) ]; then',
    `  echo "OpsCrew: the dump of ${name} doesn't fit: it got to $((ROOM_KB / 1024)) MiB, the size of the database's volume. Give ${name} a bigger volume (target.databaseVolumes.${name}.sizeGb in the plan) and run opscrew provision." >&2`,
    // 64 MiB or less: what else writes there, the live database too, took the room meanwhile.
    `elif [ "$(df -Pk ${folder} | awk 'END { print $4 }')" -le 65536 ]; then`,
    `  echo "OpsCrew: the disk of the cluster's node filled up during the dump of ${name}. Free some space there, or give the node a bigger disk." >&2`,
    "else",
    `  echo "OpsCrew: the dump of ${name} failed; the reason is above." >&2`,
    "  code=1",
    "fi",
    'exit "$code"',
  ].join("\n");
}

/** {@link ageFunctions} for the processor of the node the Pod is on. */
export function ageForNode(): string[] {
  return [
    'case "$(uname -m)" in',
    "x86_64)",
    ...ageFunctions("amd64"),
    ";;",
    "aarch64)",
    ...ageFunctions("arm64"),
    ";;",
    "*)",
    'echo "OpsCrew: age has no build for this node\'s processor ($(uname -m))." >&2; exit 1',
    ";;",
    "esac",
  ];
}

/** rclone's settings for the place of the copies, its login from the Secret `secret`. */
export function offsiteEnvironment(offsite: SnapshotOffsite, secret: string) {
  return [
    { name: "HOME", value: "/tmp" },
    ...Object.entries(rcloneSettings(offsite)).map(([name, value]) => ({ name, value })),
    ...Object.entries(offsiteLogin(offsite)).map(([name, key]) => fromSecret(name, secret, key)),
  ];
}

const fromSecret = (name: string, secret: string, key: string) => ({
  name,
  valueFrom: { secretKeyRef: { name: secret, key } },
});

/** What the upload's container reads: the place's login from `secret`, and the key it encrypts to. */
export function uploadEnvironment(offsite: SnapshotOffsite, secret: string) {
  const { recipient } = PORTAINER_OFFSITE_VARIABLES;
  return [
    { name: VERSION, value: "" },
    ...offsiteEnvironment(offsite, secret),
    fromSecret(recipient, secret, recipient),
  ];
}

/** What a container of a Job on the database runs as: `user`, with nothing to write to but volumes. */
export const jobSecurity = (user: { runAsUser: number; runAsGroup: number }) => ({
  ...containerSecurityContext(),
  ...user,
  readOnlyRootFilesystem: true,
});

/** What the upload's container runs: each dump encrypted into its place, and the record last. */
export function uploadScript(
  plan: DeployPlan,
  { databases, offsite }: { databases: readonly DatabaseCopy[]; offsite: SnapshotOffsite },
  kind: KubernetesSnapshotKind,
  keepOld: boolean,
  images: KubernetesDatabaseImages,
  folder: string = FOLDER,
): string {
  const root = offsiteRoot(plan, offsite);
  const failed = (what: string) =>
    `|| { echo ${shellQuote(`OpsCrew: ${what} could not be written to ${offsitePlace(plan, offsite)}; the reason is above. If its key changed, run opscrew provision --rotate-storage-key.`)} >&2; exit 1; }`;
  return [
    "set -o pipefail",
    "umask 077",
    `cd ${folder} || exit 1`,
    ...ageForNode(),
    ...putFunction(root),
    "id=$(cat id)",
    "{",
    aboutStart({ id: '"$id"', kind, version: `"$${VERSION}"` }),
    ...databases.flatMap(({ service, part }, index) => [
      ...(index > 0 ? ["printf ,"] : []),
      aboutPart(
        { ...part, image: databaseImageOf(service, images) },
        folder,
        `"$(cat ${part.file}.kb)"`,
      ),
    ]),
    "printf ']}\\n'",
    "} > /tmp/about.json || exit 1",
    ...databases.map(
      ({ service, part }) =>
        `put ${part.file} "$id"/${part.file}.age ${failed(`the copy of ${service.name}`)}`,
    ),
    `put /tmp/about.json "$id"/about.json.age ${failed("the snapshot's record")}`,
    `echo "${K8S_SNAPSHOT_RESULT} $(cat /tmp/about.json)"`,
    // Before a restore, the copy it puts back may be the next to go.
    ...(keepOld || offsiteExpires(offsite.provider)
      ? []
      : [
          `${offsiteRetention(offsite, root)} || echo "OpsCrew: the copies older than ${offsite.days} days could not be deleted; the next snapshot tries again." >&2`,
        ]),
    "exit 0",
  ].join("\n");
}

/** The Job's `spec`: {@link KubernetesSnapshotKind} decides how long it may take and try. */
function jobSpec(
  plan: DeployPlan,
  kind: KubernetesSnapshotKind,
  deadlineSeconds: number,
  { images = {}, keepOld = false }: { images?: KubernetesDatabaseImages; keepOld?: boolean } = {},
): Record<string, unknown> | undefined {
  const copies = copiesOf(plan);
  const secret = k8sOffsiteSecretName(plan);
  if (copies === undefined || secret === undefined) return undefined;
  const { databases, offsite } = copies;
  const facts = databases.map(({ service }) => kubernetesDatabaseFacts(service));
  const arch = facts
    .map(({ onlyOn }, i) => onlyOn?.(databases[i]?.service as PlanService))
    .find((only) => only !== undefined);
  return {
    // Nobody looks at a scheduled one while it runs; the others say at once what is wrong.
    backoffLimit: kind === "scheduled" ? 2 : 0,
    activeDeadlineSeconds: deadlineSeconds,
    // A schedule keeps its last three that failed, whose reason `status` gives.
    ...(kind === "scheduled" ? {} : { ttlSecondsAfterFinished: 86400 }),
    template: {
      metadata: {
        labels: { ...commonLabels(plan, "snapshot"), ...selectorLabels(plan, "snapshot") },
      },
      spec: {
        restartPolicy: "Never",
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        // The upload reads what each database's own user wrote.
        securityContext: { ...podSecurityContext(), fsGroup: HELPER_USER.runAsGroup },
        ...(arch === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": arch } }),
        initContainers: [
          ...(waitForDatabases(plan).initContainers ?? []),
          ...databases.map((copy, i) => ({
            name: `dump-${sanitizeK8sName(copy.service.name)}`,
            image: databaseImageOf(copy.service, images),
            command: shellCommand(dumpScript(plan, copy)),
            env: [{ name: "ROOM_KB", value: String(copy.sizeGb * 1024 * 1024) }],
            envFrom: [{ secretRef: { name: k8sDatabaseName(plan, copy.service) } }],
            resources: containerResources(DUMP_MEMORY_MB),
            securityContext: jobSecurity((facts[i] as (typeof facts)[number]).user),
            volumeMounts: [
              { name: "snapshot", mountPath: FOLDER },
              { name: tmpOf(copy.service).name, mountPath: "/tmp" },
            ],
          })),
        ],
        containers: [
          {
            name: "upload",
            image: IMAGES.rclone.ref,
            command: shellCommand(uploadScript(plan, copies, kind, keepOld, images)),
            env: uploadEnvironment(offsite, secret),
            resources: containerResources(OFFSITE_MEMORY_MB),
            securityContext: jobSecurity(HELPER_USER),
            volumeMounts: [
              { name: "snapshot", mountPath: FOLDER },
              { name: "tools", mountPath: "/tools" },
              { name: "tmp", mountPath: "/tmp" },
            ],
          },
        ],
        volumes: [
          {
            name: "snapshot",
            // A dump stops at its own limit first, which says so in the log.
            emptyDir: {
              sizeLimit: `${databases.reduce((sum, { sizeGb }) => sum + sizeGb, 1)}Gi`,
            },
          },
          { name: "tools", emptyDir: {} },
          { name: "tmp", emptyDir: {} },
          ...databases.map(({ service }) => tmpOf(service)),
        ],
      },
    },
  };
}

/**
 * The Job of one snapshot, by hand or before a release; {@link snapshotJobFor} makes one run of it.
 * With `keepOld` it deletes no copy that is past its days. Undefined when the plan copies nothing.
 */
export function renderSnapshotJob(
  plan: DeployPlan,
  kind: Exclude<KubernetesSnapshotKind, "scheduled">,
  o: { images?: KubernetesDatabaseImages; keepOld?: boolean } = {},
): K8sObject | undefined {
  const minutes = kind === "release" ? releaseSnapshotMinutes(plan) : MOST_HOURS * 60;
  const spec = jobSpec(plan, kind, minutes * 60, o);
  if (spec === undefined) return undefined;
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "snapshot"),
      namespace: kubernetesTarget(plan).namespace,
      labels: commonLabels(plan, "snapshot"),
    },
    spec,
  };
}

/** `job` ({@link renderSnapshotJob}) as the run `run`, of the data the app's `image` works with. */
export function snapshotJobFor<T extends { metadata: { name: string }; spec?: unknown }>(
  job: T,
  { run, image }: { run: string; image: string | undefined },
): T {
  const one = structuredClone(job);
  const suffix = `-${sanitizeK8sName(run, 20)}`;
  one.metadata.name = `${job.metadata.name.slice(0, 63 - suffix.length).replace(/-+$/, "")}${suffix}`;
  const spec = one.spec as
    | { template?: { spec?: { containers?: { env?: { name: string; value?: string }[] }[] } } }
    | undefined;
  for (const { env = [] } of spec?.template?.spec?.containers ?? []) {
    const version = env.find(({ name }) => name === VERSION);
    if (version !== undefined) version.value = image?.match(/sha256:[0-9a-f]{64}$/)?.[0] ?? "";
  }
  return one;
}

/**
 * The schedule `every` as a CronJob's, at midnight UTC or counted from it. What doesn't divide a
 * day, or a month, starts again there, so the time between two is never longer than `every`.
 */
export function snapshotCron(every: string): string {
  const hours = scheduleHours(every);
  // A week's slot is Thursday's, as on a server, which counts the hours since 1 January 1970.
  if (hours >= 168) return "0 0 * * 4";
  if (hours >= 48) return `0 0 */${Math.floor(hours / 24)} * *`;
  if (hours >= 24) return "0 0 * * *";
  return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
}

/** The CronJob of the plan's `snapshots.schedule`; undefined without one. */
export function renderSnapshotCronJob(
  plan: DeployPlan,
  images: KubernetesDatabaseImages = {},
): K8sObject | undefined {
  const schedule = snapshotScheduleOf(plan);
  if (schedule === undefined) return undefined;
  const seconds = scheduleHours(schedule.every) * 3600;
  const spec = jobSpec(plan, "scheduled", Math.min(MOST_HOURS * 3600, seconds), { images });
  if (spec === undefined) return undefined;
  const labels = commonLabels(plan, "snapshot");
  return {
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "snapshot"),
      namespace: kubernetesTarget(plan).namespace,
      labels,
    },
    spec: {
      schedule: snapshotCron(schedule.every),
      timeZone: "Etc/UTC",
      concurrencyPolicy: "Forbid",
      // One that was due while the cluster was down starts late.
      startingDeadlineSeconds: Math.min(MOST_HOURS * 3600, seconds / 2),
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 3,
      jobTemplate: { metadata: { labels }, spec },
    },
  };
}
