/**
 * A restore drill in the app's namespace (feature 125, D9), in Pods that never meet the app's data:
 * - the fetch has the network and no database. It puts the snapshot's files, opened with a key made for
 *   this drill alone, onto a scratch volume;
 * - one check per database has that volume and a database server of its own on it, and a policy that lets
 *   nothing in or out. Before it opens the files it must prove that it is cut off ({@link cutOffScript});
 * - its control has the network and only the folder the two prove it in.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { dataDirs, secretVariables, serviceSpec } from "../catalog";
import { drillName } from "../drill";
import { DRILL_LIMIT_SECONDS } from "../drill/record";
import { offsitePlace } from "../offsite";
import { IMAGES } from "../pins";
import { shellQuote } from "../runtime/services";
import { type CutOffAddress, controlScript, cutOffScript, stillReached } from "./cut-off";
import {
  databaseEnvironment,
  databaseImageOf,
  type KubernetesDatabaseImages,
  kubernetesDatabaseFacts,
} from "./databases";
import { k8sDatabaseName, sanitizeK8sName } from "./names";
import { failed, fetchContainer, fetchVolumes, type RestoreFile, saidOf } from "./restore";
import { copiesOf, type DatabaseCopy, jobSecurity, roomFor } from "./snapshots";
import {
  commonLabels,
  containerResources,
  HELPER_USER,
  type K8sObject,
  kubernetesTarget,
  podSecurityContext,
  selectorLabels,
  shellCommand,
} from "./workloads";

/** The scratch volume's folder in the Pods. */
const FOLDER = "/drill";
/** The scratch volume's folder that the check's Pod shares with its control, and where the copies are. */
const PROOF = "proof";
const COPIES = "copies";
/** What the line of a check's log starts with that says how the database did. */
export const K8S_DRILL_RESULT = "opscrew-drill";

/** How a check ended, by its line {@link K8S_DRILL_RESULT}. */
export type KubernetesDrillEnd =
  /**
   * The snapshot loaded, and its database has so many tables (none when it didn't answer), or is a
   * store without tables that answers.
   */
  | { end: "loaded"; seconds: number; tables?: number | "no such thing" }
  /** The snapshot didn't load. */
  | { end: "broken"; seconds: number }
  /** The Pod still reached `reached`, or with none of them nothing could prove that it is cut off. */
  | { end: "network"; reached: CutOffAddress[] }
  /** The scratch volume is full. */
  | { end: "disk" };

/** What a check's `log` says of its end. */
export function kubernetesDrillEnd(log: string): KubernetesDrillEnd | undefined {
  const reached = stillReached(log);
  if (reached !== undefined) return { end: "network", reached };
  const [, end, seconds, tables] =
    new RegExp(`^${K8S_DRILL_RESULT} (loaded|broken|disk)(?: (\\d+))?(?: (\\d+|-))?$`, "m").exec(
      log,
    ) ?? [];
  if (end === "disk") return { end };
  if (end === "broken") return { end, seconds: Number(seconds) };
  if (end !== "loaded") return undefined;
  return {
    end,
    seconds: Number(seconds),
    ...(tables === undefined
      ? {}
      : { tables: tables === "-" ? ("no such thing" as const) : Number(tables) }),
  };
}

/** What a drill creates, in the order it is needed. Each is gone once the drill has ended. */
export interface KubernetesDrill {
  /** Lets nothing in or out of the checks' Pods. */
  policy: K8sObject;
  /** The scratch volume. */
  claim: K8sObject;
  /** The Job with the network; its one-time key is in the Secret of its own name. */
  fetch: K8sObject;
  /** One Job per database, by the database's name, with its control: that one is made first. */
  checks: { service: string; job: K8sObject; control: K8sObject }[];
}

/** Writes the address and port of `place`, where the copies are, into `file`, for {@link cutOffScript}. */
export const outsideScript = (place: string, file: string) =>
  [
    'to="${RCLONE_CONFIG_OFFSITE_ENDPOINT:-}"',
    'if [ -n "$to" ]; then',
    "  port=443",
    '  case "$to" in http://*) port=80 ;; esac',
    '  to="${to#*://}"; to="${to%%/*}"',
    '  case "$to" in *:*) port="${to##*:}"; to="${to%:*}" ;; esac',
    "else",
    '  to="$RCLONE_CONFIG_OFFSITE_HOST"; port="$RCLONE_CONFIG_OFFSITE_PORT"',
    "fi",
    `at="$(getent ahostsv4 "$to" | awk '{ print $1; exit }')"`,
    `[ -n "$at" ] || at="$(getent hosts "$to" | awk '{ print $1; exit }')"`,
    `[ -n "$at" ] || ${failed(`the drill could not note where ${place} is, which its next pod must not reach.`)}`,
    `echo "$at $port" > ${file}`,
  ].join("\n");

/** Where the app's live databases answer, which a drill's Pod must not reach either. */
export const liveDatabases = (plan: DeployPlan) =>
  (copiesOf(plan)?.databases ?? []).map(({ service }) => ({
    host: k8sDatabaseName(plan, service),
    port: serviceSpec(service.kind).port,
  }));

/**
 * What a check's container runs on the dump in `file`: a server of its own with its data in `folder`, the
 * load, and the count of ADR 0034.
 */
export function checkScript(
  plan: DeployPlan,
  { service, part }: DatabaseCopy,
  file: string,
  folder: string,
): string {
  const facts = kubernetesDatabaseFacts(service);
  const { name } = service;
  const words = (list: readonly string[]) => list.map(shellQuote).join(" ");
  const here = "127.0.0.1";
  const load = facts.load(part, here, file);
  const count = facts.count?.(part, here);
  return [
    "umask 077",
    `need=$(($(wc -c < ${file}) / 1024))`,
    roomFor(FOLDER, `the drill's copy of ${name}`),
    "random() { od -An -tx1 -N24 /dev/urandom | tr -d ' \\n'; }",
    // None of the app's passwords is here.
    ...secretVariables(plan, service).map(
      ({ variable, before }) => `export ${variable}=${shellQuote(before)}"$(random)"`,
    ),
    `${words(facts.command({ plan, service, folder, alone: true }))} > /tmp/server.log 2>&1 &`,
    "server=$! tries=0",
    `until ${words(facts.ready)} > /dev/null 2>&1; do`,
    "  tries=$((tries + 1))",
    `  { [ "$tries" -lt 180 ] && kill -0 "$server" 2> /dev/null; } || { tail -n 20 /tmp/server.log >&2; echo "OpsCrew: the drill's own server of ${name} did not start; the reason is above." >&2; exit 1; }`,
    "  sleep 1",
    "done",
    `${facts.login()} || exit 1`,
    "began=$(date +%s)",
    `(${load}) > /dev/null 2> /tmp/load.log`,
    "code=$?",
    saidOf("/tmp/load.log"),
    "took=$(($(date +%s) - began))",
    'if [ "$code" != 0 ]; then',
    // Its server may have given the room back by now, but it said so.
    `  if grep -qi "no space left" /tmp/load.log /tmp/server.log || [ "$(df -Pk ${FOLDER} | awk 'END { print $4 }')" -le 65536 ]; then echo "${K8S_DRILL_RESULT} disk"; exit 1; fi`,
    `  echo "${K8S_DRILL_RESULT} broken $took"`,
    "  exit 0",
    "fi",
    count === undefined
      ? `tables=; ! ${facts.restore.answers(here)} || tables=-`
      : `tables="$(${count})" || tables=`,
    `echo "${K8S_DRILL_RESULT} loaded $took\${tables:+ $tables}"`,
  ].join("\n");
}

/** What a database's objects and folders in a drill are called after. */
const nameOf = ({ service }: DatabaseCopy) => sanitizeK8sName(service.name, 20);

/** The parts of a drill of `files` that has the id `run`, each named after the app's drill. */
export function renderKubernetesDrill(
  plan: DeployPlan,
  {
    run,
    files,
    images = {},
  }: { run: string; files: readonly RestoreFile[]; images?: KubernetesDatabaseImages },
): KubernetesDrill {
  const copies = copiesOf(plan);
  const databases = (copies?.databases ?? []).filter(({ service }) =>
    files.some((file) => file.service === service.name),
  );
  const [largest] = [...databases].sort((a, b) => b.sizeGb - a.sizeGb);
  if (copies === undefined || largest === undefined) throw new Error("The drill has no database.");
  const target = kubernetesTarget(plan);
  const object = (
    apiVersion: string,
    kind: string,
    what: string,
    spec: object,
    component: "drill" | "drill-check" = "drill",
  ): K8sObject => {
    const suffix = `${what === "" ? "" : `-${what}`}-${sanitizeK8sName(run, 20)}`;
    return {
      apiVersion,
      kind,
      metadata: {
        name: `${sanitizeK8sName(drillName(plan.app.name), 63 - suffix.length)}${suffix}`,
        namespace: target.namespace,
        labels: commonLabels(plan, component),
      },
      spec: { ...spec },
    };
  };
  const gigabytes = Math.ceil(files.reduce((sum, { size }) => sum + size, 0) / 1024 ** 3);
  const sizeGb = databases.reduce((sum, database) => sum + database.sizeGb, gigabytes + 1);
  const { storageClassName } = target.databaseVolumes?.[largest.service.name] ?? {};
  const claim = object("v1", "PersistentVolumeClaim", "", {
    accessModes: ["ReadWriteOnce"],
    ...(storageClassName === undefined ? {} : { storageClassName }),
    resources: { requests: { storage: `${sizeGb}Gi` } },
  });
  const volume = (name: string) => ({
    name,
    persistentVolumeClaim: { claimName: claim.metadata.name },
  });
  const job = (
    what: string,
    component: "drill" | "drill-check",
    spec: Record<string, unknown>,
    lifetime: number,
    onlyOn?: string,
  ): K8sObject =>
    object(
      "batch/v1",
      "Job",
      what,
      {
        backoffLimit: 0,
        activeDeadlineSeconds: DRILL_LIMIT_SECONDS,
        ttlSecondsAfterFinished: lifetime,
        template: {
          metadata: {
            labels: { ...commonLabels(plan, component), ...selectorLabels(plan, component) },
          },
          spec: {
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            securityContext: { ...podSecurityContext(), fsGroup: HELPER_USER.runAsGroup },
            ...(onlyOn === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": onlyOn } }),
            ...spec,
          },
        },
      },
      component,
    );

  const fetch = job(
    "fetch",
    "drill",
    {
      containers: [
        fetchContainer(plan, files, {
          folder: FOLDER,
          after: [
            `mkdir -p ${databases.map((one) => `${FOLDER}/${PROOF}/${nameOf(one)}`).join(" ")}`,
            outsideScript(offsitePlace(plan, copies.offsite), `${FOLDER}/${PROOF}/${COPIES}`),
          ].join("\n"),
        }),
      ],
      volumes: [
        volume("restore"),
        ...fetchVolumes(object("batch/v1", "Job", "fetch", {}).metadata.name),
      ],
    },
    // The others belong to it and go with it, so it outlives every check.
    DRILL_LIMIT_SECONDS * (databases.length + 1),
    // The volume may stay on the node it was made on, and the checks go where it is.
    databases
      .map(({ service }) => kubernetesDatabaseFacts(service).onlyOn?.(service))
      .find(Boolean),
  );
  const proof = { name: "drill", mountPath: `/${PROOF}`, subPath: PROOF };
  const lives = liveDatabases(plan);
  const controlOf = (name: string, check: K8sObject) =>
    job(
      `control-${name}`,
      "drill",
      {
        // On the node of the check's Pod: that one's view of the network is the question.
        affinity: {
          podAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: [
              {
                labelSelector: { matchLabels: { "job-name": check.metadata.name } },
                topologyKey: "kubernetes.io/hostname",
              },
            ],
          },
        },
        containers: [
          {
            name: "control",
            image: IMAGES.rclone.ref,
            command: shellCommand(controlScript(`/${PROOF}/${name}`, `/${PROOF}/${COPIES}`, lives)),
            resources: containerResources(32),
            securityContext: jobSecurity(HELPER_USER),
            volumeMounts: [proof],
          },
        ],
        volumes: [volume("drill")],
      },
      600,
    );
  const checks = databases.map((database) => {
    const { service } = database;
    const facts = kubernetesDatabaseFacts(service);
    const [dataDir] = dataDirs(serviceSpec(service.kind));
    if (dataDir === undefined) throw new Error(`${service.name} keeps no data.`);
    const [, mountPath] = dataDir;
    const name = nameOf(database);
    const folder = `${mountPath}/${facts.dataFolder}-${name}`;
    const scratch = facts.writable.map((path, i) => ({ name: `scratch-${i}`, mountPath: path }));
    const spec = {
      initContainers: [
        {
          name: "cut-off",
          image: IMAGES.rclone.ref,
          command: shellCommand(cutOffScript(`/${PROOF}/${name}`)),
          resources: containerResources(32),
          securityContext: jobSecurity(HELPER_USER),
          volumeMounts: [proof],
        },
      ],
      containers: [
        {
          name: "check",
          image: databaseImageOf(service, images),
          command: shellCommand(checkScript(plan, database, `${FOLDER}/${service.name}`, folder)),
          env: databaseEnvironment(plan, service, folder),
          // The server, and the load beside it.
          resources: containerResources(service.memoryMb + facts.loadMemoryMb(service)),
          securityContext: jobSecurity(facts.user),
          // Its server's data is on the scratch volume too, not on the node's own disk.
          volumeMounts: [
            { name: "drill", mountPath: FOLDER },
            { name: "drill", mountPath },
            ...scratch,
          ],
        },
      ],
      volumes: [volume("drill"), ...scratch.map(({ name }) => ({ name, emptyDir: {} }))],
    };
    const check = job(`check-${name}`, "drill-check", spec, 600, facts.onlyOn?.(service));
    return { service: service.name, job: check, control: controlOf(name, check) };
  });

  return {
    policy: object("networking.k8s.io/v1", "NetworkPolicy", "", {
      podSelector: { matchLabels: selectorLabels(plan, "drill-check") },
      policyTypes: ["Ingress", "Egress"],
    }),
    claim,
    fetch,
    checks,
  };
}
