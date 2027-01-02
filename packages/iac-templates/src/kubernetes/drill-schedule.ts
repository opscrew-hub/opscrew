/**
 * Restore drills on a schedule in the app's namespace (feature 125, D9). No key that opens the copies in
 * the bucket may be in the cluster, so each run takes a snapshot of its own, uploads it encrypted, and
 * loads the dumps it made. Three CronJobs are due at the same minute, and their Pods meet on one node, on
 * one scratch volume:
 * - the dump has the network. It takes the snapshot, waits for the load, deletes all data of the run
 *   whatever happened, and writes one record per database into its log;
 * - the load has no network, and proves that before it opens a dump ({@link cutOffScript});
 * - its control has the network and only the folder the two prove it in.
 * None of them has a login of the cluster. A run is named after the minute it was due, which Kubernetes
 * puts at the end of its Jobs' names.
 */
import { sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { dataDirs, serviceSpec } from "../catalog";
import { DRILL_LIMIT_SECONDS, DRILL_RECORD_PREFIX } from "../drill/record";
import { OFFSITE_MEMORY_MB, offsitePlace } from "../offsite";
import { IMAGES } from "../pins";
import { CUT_OFF_RESULT, controlScript, cutOffScript } from "./cut-off";
import {
  databaseEnvironment,
  databaseImageOf,
  type KubernetesDatabaseImages,
  kubernetesDatabaseFacts,
} from "./databases";
import { checkScript, K8S_DRILL_RESULT, liveDatabases, outsideScript } from "./drill";
import { k8sDatabaseName, sanitizeK8sName } from "./names";
import { k8sHoldName } from "./restore";
import {
  copiesOf,
  type DatabaseCopy,
  DUMP_MEMORY_MB,
  dumpScript,
  FULL_DISK_CODE,
  jobSecurity,
  k8sDrillSchedule,
  k8sOffsiteSecretName,
  tmpOf,
  uploadEnvironment,
  uploadScript,
} from "./snapshots";
import {
  commonLabels,
  containerResources,
  HELPER_USER,
  K8S_LABELS,
  type K8sComponent,
  type K8sObject,
  kubernetesTarget,
  podSecurityContext,
  selectorLabels,
  shellCommand,
  waitForDatabases,
} from "./workloads";

/** The scratch volume's folder in the Pods that may see the data, and the run's folder there. */
const CLAIM = "/drill";
const RUN = `${CLAIM}/run`;
/** The one folder of that volume which the control sees, mounted as `/proof`. */
const PROOF = "proof";
/** Where a hold of the app would be, and the entry its ConfigMap then has. */
const HOLD = "/hold";
const HELD = "held";

/** Three hours and a half after midnight UTC: after the slot of a snapshot, and beside no hourly one. */
const MINUTE = 30;
const HOUR = 3;
/** A run that could not begin this long after it was due is left out. */
const LATEST_START_SECONDS = 600;
/** What the Jobs may take past the drill's own limit, in which their Pods clean up. */
const MARGIN_SECONDS = 600;

/** When they run, in words. */
export const k8sDrillSlotText = (every: "weekly" | "daily"): string =>
  `${every === "weekly" ? "weekly, on Thursdays" : "daily"} at 0${HOUR}:${MINUTE} UTC`;

/** What of a run is named after a database, in the run's folder and beside it. */
const fileOf = ({ service }: DatabaseCopy) => sanitizeK8sName(service.name, 20);
const dataOf = (copy: DatabaseCopy) =>
  `${kubernetesDatabaseFacts(copy.service).dataFolder}-${fileOf(copy)}`;

/** `$due`, the run's minute since 1970, and `$end`, when it must be over. */
const DUE = [
  'due="${JOB_NAME##*-}"',
  'case "$due" in "" | *[!0-9]*) echo "OpsCrew: a scheduled drill runs only when its CronJob is due." >&2; exit 1 ;; esac',
  `end=$((due * 60 + ${DRILL_LIMIT_SECONDS}))`,
  "now() { date +%s; }",
];

/**
 * `script` as a container's whole work, which ends with `ended <its exit code>`, or `ended timeout` at the
 * run's end and `ended stopped` when the cluster stops the Pod. Nothing else of the container runs by then.
 */
const within = (script: string, output = "") =>
  [
    "left=$((end - $(now)))",
    '[ "$left" -gt 0 ] || ended timeout',
    "over() { trap '' TERM USR1; kill -9 -1 2> /dev/null; ended \"$1\"; }",
    "trap 'over timeout' USR1",
    "trap 'over stopped' TERM",
    '{ sleep "$left"; kill -USR1 1; } &',
    "(",
    script,
    `)${output} &`,
    "wait $!",
    "over $?",
  ].join("\n");

/** A step of the dump's Pod. One that fails says why in `stop`, and the next ones then do nothing. */
const step = (script: string, reason: string, file = "") =>
  [
    ...DUE,
    "umask 0",
    `cd ${RUN} || exit 1`,
    "[ ! -e stop ] || exit 0",
    "ended() {",
    '  case "$1" in',
    "    0) exit 0 ;;",
    `    ${FULL_DISK_CODE}) why=disk ;;`,
    '    timeout | stopped) why="$1" ;;',
    `    *) why=${reason} ;;`,
    "  esac",
    `  rm -f ${file} new`,
    '  echo "failed $why" > stop',
    "  exit 0",
    "}",
    within(script),
  ].join("\n");

/** The first step: what an earlier run left goes, and the run ends here when it may not begin. */
const beginScript = (databases: readonly DatabaseCopy[]) =>
  [
    ...DUE,
    "umask 0",
    `cd ${CLAIM} || exit 1`,
    "cleaned=no",
    `for left in ${databases.flatMap((copy) => [`run/${copy.part.file}`, dataOf(copy)]).join(" ")}; do [ ! -e "$left" ] || cleaned=yes; done`,
    `rm -rf run ${PROOF}/*`,
    `mkdir -p ${PROOF} && mkdir run "${PROOF}/$due" && chmod 2777 run || { echo "OpsCrew: what an earlier drill left on the scratch volume could not be deleted." >&2; exit 1; }`,
    "cd run || exit 1",
    "echo $due > due",
    "echo $cleaned > cleaned",
    "date -u +%Y-%m-%dT%H:%M:%SZ > start",
    // A restore or a rollback holds the app, or other work on the databases kept this Pod waiting.
    `if [ -e ${HOLD}/${HELD} ] || [ "$(now)" -gt $((due * 60 + ${LATEST_START_SECONDS})) ]; then echo "skipped locked" > stop; fi`,
    "exit 0",
  ].join("\n");

/**
 * What ends a run for one database, as the user who owns its files: it waits until the load has said how it
 * went, or won't any more, deletes the dump and the data, and writes the record. What it reads of the load's
 * Pod is taken for a few known words and numbers, since that Pod ran what the dump holds.
 */
const guardScript = (copy: DatabaseCopy) => {
  const { service, part } = copy;
  const name = fileOf(copy);
  const data = `${CLAIM}/${dataOf(copy)}`;
  return [
    ...DUE,
    "umask 0",
    `cd ${RUN} || exit 1`,
    `proof=${CLAIM}/${PROOF}/$due`,
    "stopped=",
    "trap 'stopped=1' TERM",
    "pause() { sleep 1 & wait $!; }",
    // The load stops by itself at the end, and gets a moment for it.
    `until [ -n "$stopped" ] || [ -e stop ] || [ -e ${name}.end ] || [ -e "$proof/said" ] || [ "$(now)" -ge $((end + 30)) ]; do pause; done`,
    "result=failed reason= parts=- tables=-",
    `line() { [ -f "$1" ] && [ ! -L "$1" ] && head -c 200 "$1" | grep -Ex "$2" | head -n 1; }`,
    "if [ -e stop ]; then",
    "  read -r result reason < stop",
    `elif [ -e ${name}.end ]; then`,
    `  set -- $(line ${name}.end 'loaded [0-9]{1,9}( ([0-9]{1,9}|-))?|broken [0-9]{1,9}|disk|timeout|stopped')`,
    '  case "${1:-start}" in',
    "    loaded)",
    `      parts="${service.name}:$(wc -c < ${part.file}):$2" result=healthy`,
    // A store without tables has only its answer.
    `      [ "\${3:-}" = - ] || tables="${service.name}:\${3:-failed}"`,
    `      case "\${3:-0}" in *[!0]*) ;; *) result=not-restored reason=${service.name} ;; esac`,
    "      ;;",
    `    broken) result=not-restored reason=${service.name} ;;`,
    '    *) reason="${1:-start}" ;;',
    "  esac",
    'elif [ -e "$proof/said" ]; then',
    `  case "$(line "$proof/said" '${CUT_OFF_RESULT}( [a-z]+)*')" in *" "*) reason=network ;; *) reason=unproved ;; esac`,
    'elif [ -n "$stopped" ]; then reason=stopped',
    `elif [ -e ${name}.began ]; then reason=killed`,
    'elif [ -e "$proof/load" ]; then reason=timeout',
    "else reason=alone",
    "fi",
    "trap '' TERM",
    // A folder, since no link that is there instead can lead it elsewhere.
    'mkdir "$proof/off" 2> /dev/null',
    "tries=0 removal=failed",
    'while [ "$removal" = failed ] && [ "$tries" -lt 10 ]; do',
    `  rm -rf ${part.file} ${data} 2> /dev/null`,
    `  if [ -e ${part.file} ] || [ -e ${data} ]; then tries=$((tries + 1)); sleep 1; else removal=removed; fi`,
    "done",
    "id=-",
    "[ ! -e uploaded ] || id=$(cat id)",
    `echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled $result id=$id start=$(cat start) parts=$parts tables=$tables removal=$removal cleaned=$(cat cleaned) reason=\${reason:--}"`,
    // The other two find no node to run on once this Pod is gone, and would wait for one until their limit.
    'until [ -n "$stopped" ] || { [ -e "$proof/load" ] && [ -e "$proof/control" ]; } || [ "$(now)" -ge $((due * 60 + 120)) ]; do sleep 1; done',
    '[ "$removal" = removed ] || exit 1',
    'case "$result" in healthy | skipped) exit 0 ;; *) exit 1 ;; esac',
  ].join("\n");
};

/** The load's first step: the proof, once the dumps are there. It fails the Pod without one. */
const proofScript = () =>
  [
    ...DUE,
    "umask 0",
    `proof=/${PROOF}/$due`,
    'until [ -d "$proof" ]; do [ "$(now)" -lt "$end" ] || exit 1; sleep 1; done',
    ': > "$proof/load"',
    'until [ -e "$proof/copies" ]; do { [ ! -e "$proof/off" ] && [ "$(now)" -lt "$end" ]; } || exit 1; sleep 1; done',
    'said="$(',
    cutOffScript(`"/${PROOF}/$due"`),
    ')" && exit 0',
    'echo "$said" | tee "$proof/new"',
    'mv "$proof/new" "$proof/said"',
    "exit 1",
  ].join("\n");

/** The load of one database into a server of its own, whose data goes before the next one's. */
const loadScript = (plan: DeployPlan, copy: DatabaseCopy, folder: string) => {
  const name = fileOf(copy);
  return [
    ...DUE,
    "umask 0",
    `cd ${RUN} || exit 1`,
    '{ [ ! -e stop ] && [ "$(cat due)" = "$due" ]; } || exit 0',
    "ended() {",
    `  rm -rf ${CLAIM}/${dataOf(copy)}`,
    `  said="$(sed -n 's/^${K8S_DRILL_RESULT} //p' ${name}.out | tail -n 1)"`,
    '  case "$1" in timeout | stopped) said="$1" ;; esac',
    `  echo "\${said:-start}" > ${name}.new && mv ${name}.new ${name}.end`,
    "  exit 0",
    "}",
    `: > ${name}.began`,
    `: > ${name}.out`,
    within(checkScript(plan, copy, `${RUN}/${copy.part.file}`, folder), ` > ${name}.out`),
  ].join("\n");
};

/** The control of the proof, which leaves when there is nothing to prove. */
const beside = (plan: DeployPlan) =>
  [
    ...DUE,
    "umask 0",
    `proof=/${PROOF}/$due`,
    'until [ -d "$proof" ]; do [ "$(now)" -lt "$end" ] || exit 0; sleep 1; done',
    ': > "$proof/control"',
    'until [ -e "$proof/round" ]; do { [ ! -e "$proof/off" ] && [ "$(now)" -lt "$end" ]; } || exit 0; sleep 1; done',
    controlScript(`"/${PROOF}/$due"`, "copies", liveDatabases(plan)),
  ].join("\n");

/** A name of `length` characters at most that ends with `suffix`. */
const named = (plan: DeployPlan, length: number, suffix: string) =>
  `${sanitizeK8sName(plan.app.name, length - suffix.length)}${suffix}`;
/** Kubernetes adds a dash and up to ten digits to a CronJob's name for each run. */
const CRON_JOB_LENGTH = 52;
const guardOf = (copy: DatabaseCopy) => `drill-${fileOf(copy)}`;

/** The CronJob whose pods say how the drills went, and the container that does for each database. */
export const k8sDrillGuards = (plan: DeployPlan) => ({
  cronJob: named(plan, CRON_JOB_LENGTH, "-drill-dump"),
  guards: (copiesOf(plan)?.databases ?? []).map((copy) => ({
    service: copy.service.name,
    container: guardOf(copy),
  })),
});

/** The file of an object of {@link renderDrillSchedule} in the repository. */
export const k8sDrillFile = ({ kind, metadata }: K8sObject): string => {
  if (kind === "PersistentVolumeClaim") return "drill-volume.yaml";
  if (kind === "NetworkPolicy") return "drill-network-policy.yaml";
  return `${metadata.name.slice(metadata.name.lastIndexOf("-drill-") + 1)}-cronjob.yaml`;
};

/** What the schedule keeps in the namespace; empty without one. */
export function renderDrillSchedule(
  plan: DeployPlan,
  images: KubernetesDatabaseImages = {},
): K8sObject[] {
  const every = k8sDrillSchedule(plan);
  const copies = copiesOf(plan);
  const secret = k8sOffsiteSecretName(plan);
  if (every === undefined || copies === undefined || secret === undefined) return [];
  const { databases, offsite } = copies;
  const target = kubernetesTarget(plan);
  const sizes = databases.map(({ sizeGb }) => sizeGb);
  const largest = Math.max(...sizes);
  const sizeGb = Math.ceil((sizes.reduce((sum, size) => sum + size, 0) + largest) * 1.2) + 2;
  const { storageClassName } =
    target.databaseVolumes?.[
      databases.find((database) => database.sizeGb === largest)?.service.name ?? ""
    ] ?? {};
  const object = (apiVersion: string, kind: string, name: string, spec: object): K8sObject => ({
    apiVersion,
    kind,
    metadata: {
      name,
      namespace: target.namespace,
      labels: commonLabels(plan, "drill-schedule"),
    },
    spec: { ...spec },
  });
  // A volume keeps its size and its class, and may have data only of the databases the runs clear.
  const shape = JSON.stringify([sizeGb, storageClassName, databases.map(dataOf)]);
  const claim = object(
    "v1",
    "PersistentVolumeClaim",
    named(plan, 63, `-drill-scratch-${sha256Hex(shape).slice(0, 8)}`),
    {
      accessModes: ["ReadWriteOnce"],
      ...(storageClassName === undefined ? {} : { storageClassName }),
      resources: { requests: { storage: `${sizeGb}Gi` } },
    },
  );
  const policy = object("networking.k8s.io/v1", "NetworkPolicy", named(plan, 63, "-drill-load"), {
    podSelector: { matchLabels: selectorLabels(plan, "drill-load") },
    policyTypes: ["Ingress", "Egress"],
  });

  const scratch = { name: "drill", mountPath: CLAIM };
  const proof = { name: "drill", mountPath: `/${PROOF}`, subPath: PROOF };
  const volumes = [
    { name: "drill", persistentVolumeClaim: { claimName: claim.metadata.name } },
  ] as object[];
  const container = (
    name: string,
    image: string,
    script: string,
    o: {
      memoryMb: number;
      user?: { runAsUser: number; runAsGroup: number };
      env?: object[];
      envFrom?: object[];
      volumeMounts: object[];
    },
  ) => ({
    name,
    image,
    command: shellCommand(script),
    env: [
      {
        name: "JOB_NAME",
        valueFrom: { fieldRef: { fieldPath: "metadata.labels['job-name']" } },
      },
      ...(o.env ?? []),
    ],
    ...(o.envFrom === undefined ? {} : { envFrom: o.envFrom }),
    resources: containerResources(o.memoryMb),
    securityContext: jobSecurity(o.user ?? HELPER_USER),
    volumeMounts: o.volumeMounts,
  });
  const cronJob = (
    component: Extract<K8sComponent, "drill-dump" | "drill-load" | "drill-control">,
    spec: Record<string, unknown>,
  ) =>
    object("batch/v1", "CronJob", named(plan, CRON_JOB_LENGTH, `-${component}`), {
      schedule: `${MINUTE} ${HOUR} * * ${every === "weekly" ? 4 : "*"}`,
      timeZone: "Etc/UTC",
      concurrencyPolicy: "Forbid",
      startingDeadlineSeconds: LATEST_START_SECONDS,
      // `status` reads the dump's last ones.
      successfulJobsHistoryLimit: component === "drill-dump" ? 3 : 1,
      failedJobsHistoryLimit: component === "drill-dump" ? 3 : 1,
      jobTemplate: {
        metadata: { labels: commonLabels(plan, "drill-schedule") },
        spec: {
          backoffLimit: 0,
          activeDeadlineSeconds: DRILL_LIMIT_SECONDS + MARGIN_SECONDS,
          template: {
            metadata: {
              labels: { ...commonLabels(plan, component), ...selectorLabels(plan, component) },
            },
            spec: {
              restartPolicy: "Never",
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              securityContext: { ...podSecurityContext(), fsGroup: HELPER_USER.runAsGroup },
              ...spec,
            },
          },
        },
      },
    });

  const user = ({ service }: DatabaseCopy) => kubernetesDatabaseFacts(service).user;
  const arch = databases
    .map(({ service }) => kubernetesDatabaseFacts(service).onlyOn?.(service))
    .find((only) => only !== undefined);
  const others: K8sComponent[] = ["snapshot", "restore", "passwords", "drill", "drill-check"];
  const dump = cronJob("drill-dump", {
    ...(arch === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": arch } }),
    affinity: {
      podAntiAffinity: {
        // On no node while one of these runs on any, and none of them starts beside it.
        requiredDuringSchedulingIgnoredDuringExecution: [
          {
            labelSelector: {
              matchLabels: {
                [K8S_LABELS.app]: plan.app.name,
                [K8S_LABELS.env]: selectorLabels(plan, "drill-dump")[K8S_LABELS.env],
              },
              matchExpressions: [
                { key: K8S_LABELS.component, operator: "In", values: [...others] },
              ],
            },
            topologyKey: "kubernetes.io/os",
          },
        ],
      },
    },
    initContainers: [
      container("begin", IMAGES.rclone.ref, beginScript(databases), {
        memoryMb: 32,
        volumeMounts: [scratch, { name: "hold", mountPath: HOLD }],
      }),
      ...(waitForDatabases(plan).initContainers ?? []),
      ...databases.map((copy) =>
        container(
          `dump-${fileOf(copy)}`,
          databaseImageOf(copy.service, images),
          step(
            [`rm -rf ${CLAIM}/${dataOf(copy)} || exit 1`, dumpScript(plan, copy, RUN)].join("\n"),
            "dump",
            copy.part.file,
          ),
          {
            memoryMb: DUMP_MEMORY_MB,
            user: user(copy),
            env: [{ name: "ROOM_KB", value: String(copy.sizeGb * 1024 * 1024) }],
            envFrom: [{ secretRef: { name: k8sDatabaseName(plan, copy.service) } }],
            volumeMounts: [scratch, { name: tmpOf(copy.service).name, mountPath: "/tmp" }],
          },
        ),
      ),
      container(
        "upload",
        IMAGES.rclone.ref,
        step(
          [
            "(",
            uploadScript(plan, copies, "scheduled", false, images, RUN),
            ") || exit 1",
            ": > uploaded",
            outsideScript(offsitePlace(plan, offsite), "new"),
            `mv new "${CLAIM}/${PROOF}/$due/copies"`,
          ].join("\n"),
          "upload",
        ),
        {
          memoryMb: OFFSITE_MEMORY_MB,
          env: [...uploadEnvironment(offsite, secret)],
          volumeMounts: [
            scratch,
            { name: "tools", mountPath: "/tools" },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
      ),
    ],
    containers: databases.map((copy) =>
      container(guardOf(copy), databaseImageOf(copy.service, images), guardScript(copy), {
        memoryMb: 32,
        user: user(copy),
        volumeMounts: [scratch],
      }),
    ),
    volumes: [
      ...volumes,
      { name: "hold", configMap: { name: k8sHoldName(plan), optional: true } },
      { name: "tools", emptyDir: {} },
      { name: "tmp", emptyDir: {} },
      ...databases.map(({ service }) => tmpOf(service)),
    ],
  });

  // Where the dump's Pod is: the volume is on that node, and its view of the network is the question.
  const affinity = {
    podAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: [
        {
          labelSelector: { matchLabels: selectorLabels(plan, "drill-dump") },
          topologyKey: "kubernetes.io/hostname",
        },
      ],
    },
  };
  const loads = databases.map((copy, i) => {
    const { service } = copy;
    const facts = kubernetesDatabaseFacts(service);
    const [dataDir] = dataDirs(serviceSpec(service.kind));
    if (dataDir === undefined) throw new Error(`${service.name} keeps no data.`);
    const folder = `${dataDir[1]}/${dataOf(copy)}`;
    return {
      container: container(
        `load-${fileOf(copy)}`,
        databaseImageOf(service, images),
        loadScript(plan, copy, folder),
        {
          memoryMb: service.memoryMb + facts.loadMemoryMb(service),
          user: facts.user,
          env: databaseEnvironment(plan, service, folder),
          volumeMounts: [
            scratch,
            { name: "drill", mountPath: dataDir[1] },
            ...facts.writable.map((path, k) => ({ name: `scratch-${i}-${k}`, mountPath: path })),
          ],
        },
      ),
      volumes: facts.writable.map((_, k) => ({ name: `scratch-${i}-${k}`, emptyDir: {} })),
    };
  });
  const load = cronJob("drill-load", {
    affinity,
    // One after the other.
    initContainers: [
      container("cut-off", IMAGES.rclone.ref, proofScript(), {
        memoryMb: 32,
        volumeMounts: [proof],
      }),
      ...loads.slice(0, -1).map((one) => one.container),
    ],
    containers: loads.slice(-1).map((one) => one.container),
    volumes: [...volumes, ...loads.flatMap((one) => one.volumes)],
  });
  const control = cronJob("drill-control", {
    affinity,
    containers: [
      container("control", IMAGES.rclone.ref, beside(plan), {
        memoryMb: 32,
        volumeMounts: [proof],
      }),
    ],
    volumes,
  });
  return [claim, policy, dump, load, control];
}
