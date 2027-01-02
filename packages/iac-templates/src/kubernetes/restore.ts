/**
 * A restore of the databases in the app's namespace (feature 125, D8), as two Jobs:
 * - the load fetches the snapshot's files, opens them with a key made for this restore alone, sets the
 *   app's data aside and loads the files in its place;
 * - the end puts the data that is aside back, or deletes it once the app may have the new one.
 * The app is down meanwhile, and until the end the data from before is whole on the same volume.
 */
import {
  type DeployPlan,
  kubernetesDatabases,
  type PlanService,
  type SnapshotOffsite,
} from "@opscrew/plan-schema";
import { LOGINS_LOAD_NOTE } from "../catalog/postgres-logins";
import { AGE_BINARY, OFFSITE_MEMORY_MB, offsitePlace, offsiteRoot } from "../offsite";
import { IMAGES } from "../pins";
import { shellQuote } from "../runtime/services";
import {
  databaseImageOf,
  type KubernetesDatabaseImages,
  kubernetesDatabaseFacts,
  setAsideName,
} from "./databases";
import { k8sDatabaseName, k8sWorkloadName, sanitizeK8sName } from "./names";
import {
  ageForNode,
  copiesOf,
  type DatabaseCopy,
  jobSecurity,
  k8sOffsiteSecretName,
  MOST_HOURS,
  offsiteEnvironment,
  roomFor,
  tmpOf,
} from "./snapshots";
import {
  commonLabels,
  containerResources,
  HELPER_USER,
  type K8sObject,
  kubernetesTarget,
  podSecurityContext,
  selectorLabels,
  shellCommand,
  waitForDatabases,
} from "./workloads";

/** The Pod's folder for the opened dumps, gone with the Pod. */
const FOLDER = "/restore";
/** Where the Secret of the one-time key and the new headers is mounted. */
const KEY_FOLDER = "/key";
/** The one-time age identity in that Secret. */
export const RESTORE_KEY = "identity";
/** The Secret's entry with the new header of `service`'s file. */
export const restoreHeaderKey = (service: string): string => `${service}.header`;

/** One file of a snapshot a Job in the cluster opens. */
export interface RestoreFile {
  /** The database it is of. */
  service: string;
  /** Its object, below the copies' root. */
  object: string;
  /** How many bytes of it the new header takes the place of. */
  replaces: number;
  /** Its size once opened, as the snapshot's record has it. */
  size: number;
  /** How many KiB the data took in the database it was copied from, when the record says it. */
  dataKb?: number;
}

/** Ends the script with OpsCrew's own words for it: the CLI shows what the log says last. */
export const failed = (why: string) => `{ echo ${shellQuote(`OpsCrew: ${why}`)} >&2; exit 1; }`;

/**
 * What fetches `files` into `folder`, each opened as it arrives. Its data comes from the bucket and its
 * header from the Secret at {@link KEY_FOLDER}, so the Pod can open these files and no other.
 */
export function fetchScript(
  plan: DeployPlan,
  offsite: SnapshotOffsite,
  files: readonly RestoreFile[],
  folder: string,
): string {
  const place = offsitePlace(plan, offsite);
  return [
    "set -o pipefail",
    "umask 027",
    `cd ${folder} || exit 1`,
    `need=${Math.ceil(files.reduce((sum, { size }) => sum + size, 0) / 1024)}`,
    roomFor(folder, "the snapshot's files"),
    ...ageForNode(),
    "age_ready || exit 1",
    ...files.flatMap(({ service, object, replaces, size }) => {
      const file = shellQuote(service);
      return [
        `{ cat ${shellQuote(`${KEY_FOLDER}/${restoreHeaderKey(service)}`)} && rclone cat --offset ${replaces} ${shellQuote(`${offsiteRoot(plan, offsite)}/${object}`)}; } | (ulimit -f ${Math.ceil(size / 512) + 1} && ${AGE_BINARY} -d -i ${KEY_FOLDER}/${RESTORE_KEY} > ${file}) || ${failed(`the copy of ${service} could not be read from ${place}, or has changed there; the reason is above.`)}`,
        `[ "$(wc -c < ${file})" -eq ${size} ] || ${failed(`the copy of ${service} in ${place} isn't as big as its record says.`)}`,
      ];
    }),
  ].join("\n");
}

/**
 * What of a load's messages the log may have: the notes of {@link LOGINS_LOAD_NOTE}, and the first lines
 * of errors with every quoted part left out. The rest may quote the app's rows.
 */
export const saidOf = (log: string) => {
  const note = `grep -E ${shellQuote(LOGINS_LOAD_NOTE)}`;
  return `{ ${note} ${log}; grep -E '^(PostgreSQL |ERROR|FATAL|Mongo[A-Za-z]*Error:|[a-z_-]+:[^ ]* (Got )?(error|ERROR|FATAL):|[0-9TZ:.+-]+[[:space:]]+Failed:)' ${log} | ${note} -v | sed -e 's/"[^"]*"/(...)/g' -e "s/'[^']*'/(...)/g" -e "s/[\\"'{].*$/(...)/" | head -n 5; } >&2`;
};

/** Runs `step`, and ends the script with `said` when it fails: its own messages may quote rows too. */
const quietly = (step: string, said: string): string[] => [
  `(${step}) > /dev/null 2> /tmp/step.log`,
  `[ $? = 0 ] || { ${saidOf("/tmp/step.log")}; ${failed(said)}; }`,
];

/** The load of one database: room for both, the app's data aside, the snapshot's in its place. */
function loadScript(
  plan: DeployPlan,
  { service, part, sizeGb }: DatabaseCopy,
  { run, dataKb }: { run: string; dataKb: number | undefined },
): string {
  const host = k8sDatabaseName(plan, service);
  const { restore, login, ...facts } = kubernetesDatabaseFacts(service);
  const { name } = service;
  const load = facts.load(part, host, `${FOLDER}/${name}`);
  const count = facts.count?.(part, host);
  const unread = failed(`${name} doesn't answer with the snapshot's data; the reason is above.`);
  return [
    "umask 077",
    `${login()} || exit 1`,
    `room="$(${restore.room(host, sizeGb * 1024 * 1024)})" || ${failed(`${name} could not say how much room it has; the reason is above.`)}`,
    "free=${room% *} used=${room#* }",
    ...(dataKb === undefined
      ? [
          // A dump is compressed: its data may take a few times as much.
          `dump=$(($(wc -c < ${FOLDER}/${name}) / 1024 * 3))`,
          '[ "$dump" -le "$used" ] || used=$dump',
        ]
      : // What is set aside as a copy takes as much as it does now.
        [restore.copies ? `[ "$used" -ge ${dataKb} ] || used=${dataKb}` : `used=${dataKb}`]),
    ...(restore.needs === "memory"
      ? [
          `[ "$free" -ge "$used" ] || { echo "OpsCrew: ${name} has $((free / 1024)) MiB of its memory free, and the restore needs about $((used / 1024)) MiB, since the data from before stays there until the snapshot's is whole. Give ${name} more memory (its memoryMb in the plan) and run opscrew provision." >&2; exit 1; }`,
        ]
      : [
          // The data, as much again for the server's own log of it up to 1 GiB, and some for the rest.
          "more=$used",
          '[ "$more" -le 1048576 ] || more=1048576',
          "need=$((used + more + 65536))",
          `[ "$free" -ge "$need" ] || { echo "OpsCrew: the volume of ${name} has $((free / 1024)) MiB free, and the restore needs about $((need / 1024)) MiB, since the data from before stays there until the snapshot's is whole. Give ${name} a bigger volume (target.databaseVolumes.${name}.sizeGb in the plan) and run opscrew provision." >&2; exit 1; }`,
        ]),
    // The look before the app stopped found none: this one is for the time between.
    `left="$(${restore.left(host)})" || ${failed(`${name} could not say whether an earlier restore left data; the reason is above.`)}`,
    `[ -z "$left" ] || ${failed(`${name} still has data an earlier restore set aside.`)}`,
    ...quietly(
      restore.aside(host, setAsideName(run)),
      `the data of ${name} could not be set aside; the reason is above.`,
    ),
    `(${load}) > /dev/null 2> /tmp/load.log`,
    "code=$?",
    saidOf("/tmp/load.log"),
    `[ "$code" = 0 ] || ${failed(`the snapshot's data could not be loaded into ${name}; the reason is above.`)}`,
    ...(count === undefined
      ? [`${restore.answers(host)} || ${unread}`, `echo "${name}: the snapshot's data is loaded"`]
      : [
          `count="$(${count})" || ${unread}`,
          `echo "${name}: the snapshot's data is loaded ($count tables or collections)"`,
        ]),
  ].join("\n");
}

/** The metadata of the Job of the run `run` that does `what`. */
const jobMetadata = (plan: DeployPlan, what: string, run: string) => {
  const suffix = `-${what}-${sanitizeK8sName(run, 20)}`;
  return {
    name: `${sanitizeK8sName(plan.app.name, 63 - suffix.length)}${suffix}`,
    namespace: kubernetesTarget(plan).namespace,
    labels: commonLabels(plan, "restore"),
  };
};

/** What both Jobs are: one try, which ends, and goes some minutes after it ended. */
const jobSpec = (
  plan: DeployPlan,
  deadlineSeconds: number,
  services: readonly PlanService[],
  spec: Record<string, unknown>,
) => {
  const arch = services.map((service) => kubernetesDatabaseFacts(service).onlyOn?.(service));
  const only = arch.find((one) => one !== undefined);
  return {
    backoffLimit: 0,
    activeDeadlineSeconds: deadlineSeconds,
    ttlSecondsAfterFinished: 600,
    template: {
      metadata: {
        labels: { ...commonLabels(plan, "restore"), ...selectorLabels(plan, "restore") },
      },
      spec: {
        restartPolicy: "Never",
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        securityContext: { ...podSecurityContext(), fsGroup: HELPER_USER.runAsGroup },
        ...(only === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": only } }),
        ...spec,
      },
    },
  };
};

/** The container of `service`'s own image that runs `script` with its passwords. */
const databaseContainer = (
  plan: DeployPlan,
  service: PlanService,
  name: string,
  script: string,
  o: {
    images: KubernetesDatabaseImages;
    env?: { name: string; value: string }[];
    folder?: boolean;
  },
) => ({
  name: `${name}-${sanitizeK8sName(service.name)}`,
  image: databaseImageOf(service, o.images),
  command: shellCommand(script),
  ...(o.env === undefined ? {} : { env: o.env }),
  envFrom: [{ secretRef: { name: k8sDatabaseName(plan, service) } }],
  resources: containerResources(kubernetesDatabaseFacts(service).loadMemoryMb(service)),
  securityContext: jobSecurity(kubernetesDatabaseFacts(service).user),
  volumeMounts: [
    ...(o.folder === true ? [{ name: "restore", mountPath: FOLDER }] : []),
    { name: tmpOf(service).name, mountPath: "/tmp" },
  ],
});

/** The container that fetches `files` into the volume `restore` at `folder`, and runs `after`. */
export function fetchContainer(
  plan: DeployPlan,
  files: readonly RestoreFile[],
  { folder = FOLDER, after }: { folder?: string; after?: string } = {},
): Record<string, unknown> {
  const copies = copiesOf(plan);
  const secret = k8sOffsiteSecretName(plan);
  if (copies === undefined || secret === undefined) {
    throw new Error("The plan doesn't say where the copies are.");
  }
  const script = fetchScript(plan, copies.offsite, files, folder);
  return {
    name: "fetch",
    image: IMAGES.rclone.ref,
    command: shellCommand(after === undefined ? script : `${script}\n${after}`),
    env: offsiteEnvironment(copies.offsite, secret),
    resources: containerResources(OFFSITE_MEMORY_MB),
    securityContext: jobSecurity(HELPER_USER),
    volumeMounts: [
      { name: "restore", mountPath: folder },
      { name: "key", mountPath: KEY_FOLDER, readOnly: true },
      { name: "tools", mountPath: "/tools" },
      { name: "tmp", mountPath: "/tmp" },
    ],
  };
}

/** The volumes of {@link fetchContainer} besides `restore`; the Secret `key` may come after the Pod. */
export const fetchVolumes = (key: string) => [
  { name: "key", secret: { secretName: key, defaultMode: 0o440 } },
  { name: "tools", emptyDir: {} },
  { name: "tmp", emptyDir: {} },
];

/**
 * The Job that loads `files` of a snapshot into their databases, for the run `run`. It opens them with
 * the one-time key in the Secret of its own name. When it fails, the data from before is aside or still in
 * its place: {@link renderRestoreEndJob} puts it back.
 */
export function renderRestoreJob(
  plan: DeployPlan,
  {
    run,
    files,
    images = {},
  }: { run: string; files: readonly RestoreFile[]; images?: KubernetesDatabaseImages },
): K8sObject {
  const metadata = jobMetadata(plan, "restore", run);
  const databases = (copiesOf(plan)?.databases ?? []).filter(({ service }) =>
    files.some((file) => file.service === service.name),
  );
  const loads = databases.map((copy) =>
    databaseContainer(
      plan,
      copy.service,
      "load",
      loadScript(plan, copy, {
        run,
        dataKb: files.find(({ service }) => service === copy.service.name)?.dataKb,
      }),
      { images, folder: true },
    ),
  );
  const last = loads.pop();
  if (last === undefined) throw new Error("The restore has no database.");
  const bytes = files.reduce((sum, { size }) => sum + size, 0);
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata,
    spec: jobSpec(
      plan,
      MOST_HOURS * 3600,
      databases.map(({ service }) => service),
      {
        initContainers: [
          ...(waitForDatabases(plan).initContainers ?? []),
          fetchContainer(plan, files),
          ...loads,
        ],
        containers: [last],
        volumes: [
          {
            name: "restore",
            emptyDir: { sizeLimit: `${Math.ceil(bytes / 1024 ** 2) + 64}Mi` },
          },
          ...fetchVolumes(metadata.name),
          ...databases.map(({ service }) => tmpOf(service)),
        ],
      },
    ),
  };
}

/** What a line of the look's log starts with that names data an earlier restore set aside. */
const SET_ASIDE_RESULT = "opscrew-set-aside";

/** The Job that looks, before the restore `run` stops the app, for data an earlier one left in `service`. */
export function renderRestoreLookJob(
  plan: DeployPlan,
  service: PlanService,
  o: { run: string; images?: KubernetesDatabaseImages },
): K8sObject {
  const { restore, login } = kubernetesDatabaseFacts(service);
  const look = [
    "umask 077",
    `${login()} || exit 1`,
    `left="$(${restore.left(k8sDatabaseName(plan, service))})" || ${failed(`${service.name} could not say whether an earlier restore left data; the reason is above.`)}`,
    `for one in $left; do echo "${SET_ASIDE_RESULT} $one"; done`,
  ].join("\n");
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: jobMetadata(plan, `look-${sanitizeK8sName(service.name, 15)}`, o.run),
    spec: jobSpec(plan, END_MINUTES * 60, [service], {
      ...waitForDatabases(plan),
      containers: [databaseContainer(plan, service, "look", look, { images: o.images ?? {} })],
      volumes: [tmpOf(service)],
    }),
  };
}

/** The names of the data a restore left aside, by the `log` of a look. */
export const setAsideIn = (log: string): string[] =>
  [...log.matchAll(new RegExp(`^${SET_ASIDE_RESULT} (\\S+)$`, "gm"))].map(([, name = ""]) => name);

/** How long the end of a restore may take, and the look before one. */
const END_MINUTES = 15;

/**
 * The Job that ends the restore `run`. It gives the app its data from before (`keep` `before`) or keeps
 * the snapshot's and deletes what is aside. Running it again changes nothing. `addresses` has each
 * database's Pod: one that restarted halfway isn't ready until this is done, so its Service has no address.
 */
export function renderRestoreEndJob(
  plan: DeployPlan,
  o: {
    run: string;
    keep: "before" | "snapshot";
    addresses: ReadonlyMap<string, string>;
    images?: KubernetesDatabaseImages;
  },
): K8sObject {
  const services = kubernetesDatabases(plan).filter(({ name }) => o.addresses.has(name));
  const ends = services.map((service) => {
    const { restore, login } = kubernetesDatabaseFacts(service);
    const { name } = service;
    const host = '"$DATABASE_HOST"';
    const aside = setAsideName(o.run);
    const script = [
      "umask 077",
      `${login()} || exit 1`,
      "tries=0",
      `until ${restore.answers(host)} > /dev/null 2> /tmp/answer; do`,
      "  tries=$((tries + 1))",
      `  [ "$tries" -lt 90 ] || { cat /tmp/answer >&2; echo "OpsCrew: ${name} doesn't answer." >&2; exit 1; }`,
      "  sleep 2",
      "done",
      ...(o.keep === "before"
        ? quietly(
            restore.back(host, aside),
            `the data of ${name} from before could not be put back; the reason is above.`,
          )
        : quietly(
            restore.done(host, aside),
            `the data of ${name} from before could not be deleted; the reason is above.`,
          )),
      `echo "${name}: done"`,
    ].join("\n");
    return databaseContainer(plan, service, "end", script, {
      images: o.images ?? {},
      env: [{ name: "DATABASE_HOST", value: o.addresses.get(name) as string }],
    });
  });
  const last = ends.pop();
  if (last === undefined) throw new Error("The restore has no database.");
  // A copy takes as long to put back as it took to make.
  const copies = services.some((each) => kubernetesDatabaseFacts(each).restore.copies);
  const minutes = copies && o.keep === "before" ? MOST_HOURS * 60 : END_MINUTES;
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: jobMetadata(plan, o.keep === "before" ? "back" : "done", o.run),
    spec: jobSpec(plan, minutes * 60, services, {
      ...(ends.length === 0 ? {} : { initContainers: ends }),
      containers: [last],
      volumes: services.map(tmpOf),
    }),
  };
}

/** The name of the ConfigMap that says the app is held: what the pipeline reads before it deploys. */
export const k8sHoldName = (plan: Pick<DeployPlan, "app">): string =>
  k8sWorkloadName(plan.app.name, "hold");
