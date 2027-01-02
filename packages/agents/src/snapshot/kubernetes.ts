/**
 * Snapshots of the databases in the app's Kubernetes namespace (feature 125, D7): a Job in the
 * namespace dumps them, encrypts the dumps and puts them where the off-server copies go. None stays
 * in the cluster, so `snapshot list` and `snapshot delete` work on that place alone.
 */
import {
  assertNotHeld,
  fetchJobPodLogs,
  type JobWords,
  type K8sClient,
  type K8sResource,
  type K8sWaitOptions,
  OPSCREW_COMPONENT_LABEL,
  ownerSelector,
  type ReleaseJobWaitOptions,
  runSnapshotJob,
  snapshotJobWords,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import {
  K8S_SNAPSHOT_RESULT,
  k8sDatabaseName,
  k8sOffsiteSecretName,
  kubernetesTarget,
  offsitePlace,
  offsiteVariables,
  renderSnapshotJob,
  snapshotJobFor,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases, snapshotOffsiteOf } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import {
  deployedImage,
  liveAppDeployment,
  releaseRunIdFromImage,
  resolveK8sClient,
} from "../provision/kubernetes-client";
import { runningDatabaseImages } from "../provision/kubernetes-manifests";
import { mergeListings, snapshotListLines } from "./list";
import { NOTHING_TAKEN, type SnapshotRun } from "./run";
import { type About, aboutOf, snapshotIdAt } from "./store";
import type { SnapshotEntry, TakenSnapshot } from "./types";

/** What a snapshot's Job says of it in its log, once its copies are at their place. */
export function snapshotInLog(log: string): About | undefined {
  const lines = log.split(/\r?\n/).filter((line) => line.startsWith(`${K8S_SNAPSHOT_RESULT} `));
  const last = lines.at(-1);
  return last === undefined ? undefined : aboutOf(last.slice(K8S_SNAPSHOT_RESULT.length + 1));
}

/** What a snapshot that succeeded still warns of: old copies it couldn't delete. */
const warningsInLog = (log: string): string[] =>
  log
    .split(/\r?\n/)
    .filter((line) => line.startsWith("OpsCrew: "))
    .map((line) => line.slice("OpsCrew: ".length));

/** `about` as the lists show a snapshot. */
const entryOf = (about: About): SnapshotEntry =>
  mergeListings([
    {
      name: "your cluster",
      listing: { abouts: [about], offsite: new Set([about.id]), unreadable: 0 },
    },
  ])[0] as SnapshotEntry;

/** Runs one snapshot's `job` and returns what it took, with what it warns of. */
async function runSnapshot(
  client: K8sClient,
  namespace: string,
  job: K8sResource,
  words: JobWords,
  wait: ReleaseJobWaitOptions | undefined,
): Promise<{ about: About; warnings: string[] }> {
  const { jobName, log } = await runSnapshotJob(client, namespace, job, words, wait);
  const about = snapshotInLog(log);
  if (about !== undefined) return { about, warnings: warningsInLog(log) };
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The Snapshot Job "${jobName}" ended well, but its log doesn't say what it took. ${words.unchanged}`,
    {
      hint: `\`opscrew snapshot list\` shows whether its copy is there. If not, ${words.again}.`,
    },
  );
}

/** What a release's snapshot needs. */
export interface ReleaseSnapshotInput {
  namespace: string;
  /** The Job's manifest, as `snapshot-job.yaml` has it. */
  job: K8sResource;
  /** The image the release starts. */
  image: string;
  /** The image the app runs; absent before its first release. */
  previous: string | undefined;
  /** What takes the release again: `deploy again`. */
  again: string;
  /** Says `line` while the release waits for a snapshot that runs already. */
  say: (line: string) => void;
  wait?: K8sWaitOptions | undefined;
}

/**
 * The snapshot before a release in the cluster, of the data the version before works with. One that
 * runs already, such as the schedule's, is waited for, within this one's own minutes. Returns the line that says what it took, and nothing when the release changes no version or is the first.
 * @throws OpsCrewError when it fails, which stops the release before anything changed.
 */
export async function snapshotBeforeClusterRelease(
  client: K8sClient,
  input: ReleaseSnapshotInput,
): Promise<string | undefined> {
  const { namespace, image, previous, again } = input;
  if (previous === undefined || previous === image) return undefined;
  const { about, warnings } = await runSnapshot(
    client,
    namespace,
    snapshotJobFor(input.job, { run: releaseRunIdFromImage(image), image: previous }),
    snapshotJobWords(
      again,
      "To release without one, set deploy.snapshots to false in opscrew/plan.yaml and run `opscrew provision`.",
    ),
    {
      ...input.wait,
      waitForOther: (other) =>
        input.say(
          `Another snapshot of the app's databases is being taken (Job ${other}): the release waits for it, then takes its own.`,
        ),
    },
  );
  return [`Took the snapshot ${about.id} before the release.`, ...warnings].join(" ");
}

/**
 * Stops before what needs the copies' place and the databases in the namespace, which this plan, or the
 * namespace as it is, doesn't have. `nothing` didn't happen, and `again` is the command.
 */
export async function requireReady(
  run: SnapshotRun,
  client: K8sClient,
  { nothing, again }: { nothing: string; again: string },
): Promise<void> {
  const { plan, flags } = run;
  const { namespace } = kubernetesTarget(plan);
  const offsite = snapshotOffsiteOf(plan);
  const secret = k8sOffsiteSecretName(plan);
  if (offsite === undefined || secret === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `No snapshot stays in the cluster, and the plan doesn't say where the copies go. ${nothing}`,
      {
        hint: `Turn them on with \`opscrew snapshot offsite on${flags}\`, run \`opscrew provision${flags}\`, then \`${again}\` again.`,
      },
    );
  }
  const needs: [name: string, keys: string[]][] = [
    ...kubernetesDatabases(plan).map((service): [string, string[]] => [
      k8sDatabaseName(plan, service),
      [],
    ]),
    [secret, offsiteVariables(offsite)],
  ];
  for (const [name, keys] of needs) {
    const live = await client.getResource(namespace, { apiVersion: "v1", kind: "Secret", name });
    const data = (live as { data?: Record<string, string> } | undefined)?.data ?? {};
    if (live !== undefined && keys.every((key) => key in data)) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The namespace "${namespace}" isn't set up for the plan's snapshots yet: what the Secret ${name} must hold isn't there. ${nothing}`,
      {
        hint: `Run \`opscrew provision${flags}\` first, then \`${again}\` again.`,
      },
    );
  }
}

/**
 * Takes a snapshot of the databases in the cluster and returns its record. With `keepOld` none of the
 * older copies is deleted after it.
 */
export async function snapshotNow(
  run: SnapshotRun,
  client: K8sClient,
  o: { keepOld?: boolean; again?: string; wait: K8sWaitOptions | undefined },
): Promise<About> {
  const { deps, plan, flags } = run;
  const job = renderSnapshotJob(plan, "manual", {
    images: await runningDatabaseImages(client, plan),
    keepOld: o.keepOld === true,
  }) as K8sResource;
  const { about, warnings } = await runSnapshot(
    client,
    kubernetesTarget(plan).namespace,
    snapshotJobFor(job, {
      run: snapshotIdAt(deps.clock.now()),
      image: deployedImage(await liveAppDeployment(client, plan)),
    }),
    snapshotJobWords(`run \`${o.again ?? `opscrew snapshot${flags}`}\` again`),
    o.wait,
  );
  for (const warning of warnings) deps.reporter.warn(deps.redactor.redact(warning));
  return about;
}

/**
 * `opscrew snapshot` on a cluster: `show` says what it copies, then the Job takes it. Nothing stops
 * for it, so nothing is asked.
 * @throws OpsCrewError `PHASE_PRECONDITION` without a place for the copies, before provision put its
 * login into the namespace, and while another snapshot runs; `COMMAND_FAILED` when the Job fails.
 */
export async function takeInCluster(
  run: SnapshotRun,
  show: () => Promise<unknown>,
): Promise<TakenSnapshot> {
  const { deps, plan, flags, services } = run;
  const { client } = await resolveK8sClient(deps, plan, services.kubernetes);
  const again = `opscrew snapshot${flags}`;
  await requireReady(run, client, { nothing: NOTHING_TAKEN, again });
  await assertNotHeld(client, kubernetesTarget(plan).namespace, {
    app: plan.app.name,
    environment: run.environment,
  });
  await show();
  deps.reporter.step("Taking the snapshot in your cluster");
  const about = await snapshotNow(run, client, { wait: services.kubernetes?.wait });
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "take a snapshot",
    target: "kubernetes",
    detail: `${about.id}: ${about.services.map(({ name }) => name).join(", ")}`,
  });
  return { id: about.id, where: placeText(plan), services: entryOf(about).services };
}

/** Where the snapshots of a cluster's databases are, in words: `in your bucket …`. */
export function placeText(plan: DeployPlan): string {
  const offsite = snapshotOffsiteOf(plan);
  return offsite === undefined ? "nowhere" : `in ${offsitePlace(plan, offsite)}`;
}

/** The newest copy at the place they go to, or why this computer can't look there. */
export type NewestCopy =
  | { readonly newest: SnapshotEntry | undefined; readonly unread?: undefined }
  | { readonly unread: string };

/** What `status` says of a cluster's snapshots. */
export interface ClusterSnapshotStatus {
  lines: string[];
  /** The newest one known; absent without one. */
  last?: SnapshotEntry;
}

interface SnapshotJob {
  metadata: K8sResource["metadata"];
  status?: {
    conditions?: { type?: string; status?: string; lastTransitionTime?: string }[];
  };
}

/** When `job` ended and how; undefined while it runs. */
function ended(job: SnapshotJob): { at: number; well: boolean } | undefined {
  const end = job.status?.conditions?.find(
    ({ type, status }) => status === "True" && (type === "Complete" || type === "Failed"),
  );
  if (end === undefined) return undefined;
  return { at: Date.parse(end.lastTransitionTime ?? "") || 0, well: end.type === "Complete" };
}

/**
 * The newest snapshot of a cluster's databases and, when a later one failed, why (D7). `newestCopy`
 * says which one the place of the copies has; the log of its Job, while that is there, says what it
 * holds. When this computer can't read that place, the newest Job that ended well has to do. Read-only.
 */
export async function clusterSnapshotStatus(
  run: Pick<SnapshotRun, "deps" | "plan" | "environment" | "flags">,
  client: K8sClient,
  newestCopy: () => Promise<NewestCopy>,
): Promise<ClusterSnapshotStatus> {
  const { deps, plan, environment, flags } = run;
  if (kubernetesDatabases(plan).length === 0) return { lines: [] };
  if (snapshotOffsiteOf(plan) === undefined) {
    return {
      lines: [
        `Snapshots: off, so nothing backs up the app's data. \`opscrew snapshot offsite on${flags}\` says where its copies go.`,
      ],
    };
  }
  const { namespace } = kubernetesTarget(plan);
  const owner = { app: plan.app.name, environment };
  const jobs = (await client.listResources(namespace, "batch/v1", "Job", {
    labelSelector: `${ownerSelector(owner)},${OPSCREW_COMPONENT_LABEL}=snapshot`,
  })) as SnapshotJob[];
  const past = jobs
    .flatMap((job) => {
      const end = ended(job);
      return end === undefined ? [] : [{ name: job.metadata.name, ...end }];
    })
    .sort((a, b) => b.at - a.at);
  const copy = await newestCopy();
  let last = copy.unread === undefined ? copy.newest : undefined;
  if (last !== undefined || copy.unread !== undefined) {
    for (const { name } of past.filter(({ well }) => well)) {
      const about = snapshotInLog(await fetchJobPodLogs(client, namespace, name));
      if (about === undefined || (last !== undefined && about.id !== last.id)) continue;
      last = { ...entryOf(about), where: placeText(plan), onlyCopy: true };
      break;
    }
  }
  const failed = past[0]?.well === false ? past[0] : undefined;
  const lines = [
    last !== undefined
      ? `Last snapshot: ${snapshotListLines([last])[0]}.`
      : copy.unread === undefined
        ? `Snapshots: none yet; \`opscrew snapshot${flags}\` takes one.`
        : "Snapshots: this computer knows of none.",
    ...(copy.unread === undefined
      ? []
      : [`This computer can't look at the snapshots ${placeText(plan)}: ${copy.unread}`]),
  ];
  if (failed !== undefined) {
    const log = await fetchJobPodLogs(client, namespace, failed.name);
    // Kubernetes' own reason counts first: what it stopped may have said nothing.
    const evicted = log.split(/\r?\n/).filter((line) => line.startsWith("Evicted: "));
    const why = (evicted.at(-1) ?? warningsInLog(log).at(-1))?.replace("; the reason is above", "");
    lines.push(
      `Warning: a snapshot failed at ${formatUtc(new Date(failed.at).toISOString())} (Job ${failed.name})${why === undefined ? "." : `: ${why.replace(/[^.]$/, "$&.")}`} \`kubectl -n ${namespace} logs job/${failed.name} --all-containers\` shows its log.`,
    );
  }
  return {
    lines: lines.map((line) => deps.redactor.redact(line)),
    ...(last === undefined ? {} : { last }),
  };
}
