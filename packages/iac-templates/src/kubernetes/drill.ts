/**
 * A restore drill in the app's namespace (feature 125, D9), in Pods that never meet the app's data:
 * - the fetch has the network and no database. It puts the snapshot's files, opened with a key made for
 *   this drill alone, onto a scratch volume;
 * - one check per database has that volume and a database server of its own on it, and a policy that lets
 *   nothing in or out. Before it opens the files it must find itself cut off from where the fetch was.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { dataDirs, secretVariables, serviceImageRef, serviceSpec } from "../catalog";
import { drillName } from "../drill";
import { DRILL_LIMIT_SECONDS } from "../drill/record";
import { offsitePlace } from "../offsite";
import { IMAGES } from "../pins";
import { shellQuote } from "../runtime/services";
import { databaseCount, partRestore } from "../workflow/snapshots";
import { databaseEnvironment, kubernetesDatabaseFacts } from "./databases";
import { sanitizeK8sName } from "./names";
import { failed, fetchContainer, fetchVolumes, type RestoreFile, saidOf } from "./restore";
import { copiesOf, type DatabaseCopy, jobSecurity, loginOf, roomFor } from "./snapshots";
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
/** The address of the place of the copies, as the fetch reached it. */
const OUTSIDE = `${FOLDER}/outside`;
/** What the line of a check's log starts with that says how the database did. */
export const K8S_DRILL_RESULT = "opscrew-drill";

/** How a check ended, by its line {@link K8S_DRILL_RESULT}. */
export type KubernetesDrillEnd =
  /** The snapshot loaded, and its database has so many tables (none when it didn't answer). */
  | { end: "loaded"; seconds: number; tables?: number }
  /** The snapshot didn't load. */
  | { end: "broken"; seconds: number }
  /** The Pod isn't cut off from the network. */
  | { end: "network" }
  /** The scratch volume is full. */
  | { end: "disk" };

/** What a check's `log` says of its end. */
export function kubernetesDrillEnd(log: string): KubernetesDrillEnd | undefined {
  const [, end, seconds, tables] =
    new RegExp(
      `^${K8S_DRILL_RESULT} (loaded|broken|network|disk)(?: (\\d+))?(?: (\\d+))?$`,
      "m",
    ).exec(log) ?? [];
  if (end === "network" || end === "disk") return { end };
  if (end === "broken") return { end, seconds: Number(seconds) };
  if (end !== "loaded") return undefined;
  return {
    end,
    seconds: Number(seconds),
    ...(tables === undefined ? {} : { tables: Number(tables) }),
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
  /** One Job per database, by the database's name. */
  checks: { service: string; job: K8sObject }[];
}

/** After the fetch: the place it was at, by its address, so a Pod without a name server can look too. */
const outsideScript = (place: string) =>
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
    `nc -z -w 5 "$at" "$port" || ${failed(`the drill could not note where ${place} is, which its next pod must not reach.`)}`,
    `echo "$at $port" > ${OUTSIDE}`,
  ].join("\n");

/**
 * Passes once the Pod can't reach what the fetch reached. A cluster may apply a policy to a new Pod only
 * a while after it started, so it looks for a minute, and wants to be refused three times in a row.
 */
const CUT_OFF = [
  `read -r at port < ${OUTSIDE} || exit 1`,
  "shut=0 looks=0",
  'while [ "$shut" -lt 3 ]; do',
  '  if nc -z -w 3 "$at" "$port" 2> /dev/null; then shut=0; else shut=$((shut + 1)); fi',
  "  looks=$((looks + 1))",
  `  if [ "$looks" -ge 60 ] && [ "$shut" -lt 3 ]; then echo "${K8S_DRILL_RESULT} network"; exit 1; fi`,
  "  sleep 1",
  "done",
].join("\n");

/** What a check's container runs: a server of its own, the load, and the count of ADR 0034. */
function checkScript(plan: DeployPlan, { service, part }: DatabaseCopy): string {
  const { start, ready } = kubernetesDatabaseFacts(service);
  const { name } = service;
  const words = (list: readonly string[]) => list.map(shellQuote).join(" ");
  const here = { ...part, name: "127.0.0.1" };
  const file = `${FOLDER}/${name}`;
  const load = partRestore(here).load?.(file);
  const count = databaseCount(here);
  if (load === undefined || count === undefined) {
    throw new Error(`${name} can't be drilled in a cluster.`);
  }
  return [
    "umask 077",
    `need=$(($(wc -c < ${file}) / 1024))`,
    roomFor(FOLDER, `the drill's copy of ${name}`),
    "random() { od -An -tx1 -N24 /dev/urandom | tr -d ' \\n'; }",
    // None of the app's passwords is here.
    ...secretVariables(plan, service).map(
      ({ variable, before }) => `export ${variable}=${shellQuote(before)}"$(random)"`,
    ),
    `${words(start)} > /tmp/server.log 2>&1 &`,
    "server=$! tries=0",
    `until ${words(ready)} > /dev/null 2>&1; do`,
    "  tries=$((tries + 1))",
    `  { [ "$tries" -lt 180 ] && kill -0 "$server" 2> /dev/null; } || { tail -n 20 /tmp/server.log >&2; echo "OpsCrew: the drill's own server of ${name} did not start; the reason is above." >&2; exit 1; }`,
    "  sleep 1",
    "done",
    `${loginOf(service)} || exit 1`,
    "began=$(date +%s)",
    `(${load}) > /dev/null 2> /tmp/load.log`,
    "code=$?",
    saidOf("/tmp/load.log"),
    "took=$(($(date +%s) - began))",
    'if [ "$code" != 0 ]; then',
    `  [ "$(df -Pk ${FOLDER} | awk 'END { print $4 }')" -gt 65536 ] || { echo "${K8S_DRILL_RESULT} disk"; exit 1; }`,
    `  echo "${K8S_DRILL_RESULT} broken $took"`,
    "  exit 0",
    "fi",
    `tables="$(${count})" || tables=`,
    `echo "${K8S_DRILL_RESULT} loaded $took\${tables:+ $tables}"`,
  ].join("\n");
}

/** The parts of a drill of `files` that has the id `run`, each named after the app's drill. */
export function renderKubernetesDrill(
  plan: DeployPlan,
  { run, files }: { run: string; files: readonly RestoreFile[] },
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
  ) =>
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
          after: outsideScript(offsitePlace(plan, copies.offsite)),
        }),
      ],
      volumes: [
        volume("restore"),
        ...fetchVolumes(object("batch/v1", "Job", "fetch", {}).metadata.name),
      ],
    },
    // The others belong to it and go with it, so it outlives every check.
    DRILL_LIMIT_SECONDS * (databases.length + 1),
  );
  const checks = databases.map((database) => {
    const { service } = database;
    const facts = kubernetesDatabaseFacts(service);
    const [dataDir] = dataDirs(serviceSpec(service.kind));
    if (dataDir === undefined) throw new Error(`${service.name} keeps no data.`);
    const [, mountPath] = dataDir;
    const name = sanitizeK8sName(service.name, 20);
    const scratch = facts.writable.map((path, i) => ({ name: `scratch-${i}`, mountPath: path }));
    const spec = {
      initContainers: [
        {
          name: "cut-off",
          image: IMAGES.rclone.ref,
          command: shellCommand(CUT_OFF),
          resources: containerResources(32),
          securityContext: jobSecurity(HELPER_USER),
          volumeMounts: [{ name: "drill", mountPath: FOLDER, readOnly: true }],
        },
      ],
      containers: [
        {
          name: "check",
          image: serviceImageRef(service),
          command: shellCommand(checkScript(plan, database)),
          env: databaseEnvironment(plan, service, `${mountPath}/${facts.dataFolder}-${name}`),
          resources: containerResources(service.memoryMb),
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
    return {
      service: service.name,
      job: job(`check-${name}`, "drill-check", spec, 600, facts.onlyOn?.(service)),
    };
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
