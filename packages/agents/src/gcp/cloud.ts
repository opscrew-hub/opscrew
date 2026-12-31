/** Google Cloud, as the commands ask it (`../clouds`). */
import { OpsCrewError } from "@opscrew/core";
import { outputTexts } from "../clouds/outputs";
import { readRepoWithId } from "../clouds/repo-trust";
import type { Cloud } from "../clouds/types";
import { GCP_FACTS } from "./facts";
import {
  loadGcpPlugin,
  requireGcpTarget,
  resolveGcpConnector,
  runGcpAdvise,
  runGcpDesign,
  runGcpDestroy,
  runGcpDrift,
  runGcpLogs,
  runGcpProvision,
  runGcpRotateSecrets,
  runGcpSnapshotList,
  runGcpSnapshotTake,
  runGcpStatus,
  runGcpVerify,
} from "./index";
import { gcpApp, gcpDatabase } from "./operations";
import { appliedProject, withOwnProject } from "./project";
import { gcpValueStore } from "./provision";

/** The repository that the sign-in's condition names, from what `shared/token-subject` settled. */
function trusted(githubRepo: string, settled: string | undefined) {
  const { name, id } = readRepoWithId(settled ?? githubRepo);
  return { githubRepo: name, ...(id === undefined ? {} : { githubRepoId: id }) };
}

export const GCP_CLOUD: Cloud = {
  ...GCP_FACTS,
  design: (deps, input) => runGcpDesign(deps, input),
  provision: async (deps, { githubRepo, githubSubjectRepo, ...input }) => {
    if (githubRepo === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Cannot pin Google Cloud Workload Identity Federation without a known GitHub repository (owner/repo).",
        {
          hint: "Run `opscrew analyze` in a repository with a GitHub origin remote first so WIF pins the exact repository.",
        },
      );
    }
    return runGcpProvision(deps, { ...input, ...trusted(githubRepo, githubSubjectRepo) });
  },
  destroy: (deps, input) => runGcpDestroy(deps, input),
  drift: (deps, { githubRepo, githubSubjectRepo, ...input }) =>
    runGcpDrift(deps, { ...input, ...trusted(githubRepo, githubSubjectRepo) }),
  status: (deps, input) => runGcpStatus(deps, input),
  verify: (deps, input) => runGcpVerify(deps, input),
  logs: async (deps, { service: _service, ...input }) => {
    const { serviceName, lines } = await runGcpLogs(deps, input);
    const { target } = input.plan;
    let note = "";
    if ("compute" in target && target.compute === "compute-engine") {
      note =
        lines.length === 0
          ? ". The app's server sends its lines there once a minute, after an `opscrew provision` that lets it and a deploy that sets it up."
          : ". The app's server sends its lines there once a minute, so the last ones can be about a minute late.";
    }
    return { store: `Google Cloud Logging (${serviceName})`, lines, note };
  },
  advise: (deps, input) => runGcpAdvise(deps, input),
  // The app has one store there.
  requireStoreInUse: async () => undefined,
  rotateSecrets: (deps, { secrets, ...input }) =>
    runGcpRotateSecrets(deps, {
      ...input,
      secrets: secrets.map((value) => ({ store: "secret-manager" as const, ...value })),
    }),
  valueStore: async (deps, { plan, engine }) => {
    const plugin = await loadGcpPlugin(deps);
    const own = await withOwnProject(deps, plan, engine, true);
    const connector = resolveGcpConnector(plugin, own);
    const { region } = requireGcpTarget(plan);
    const { environment } = deps.paths;
    return { plugin, store: gcpValueStore(connector, region, { plan, environment }) };
  },
  snapshotList: (deps, input) => runGcpSnapshotList(deps, input),
  snapshotTake: (deps, input) => runGcpSnapshotTake(deps, input),
  database: (deps, input) => gcpDatabase(deps, input),
  running: (deps, input) => gcpApp(deps, input),
  plugin: (deps) => loadGcpPlugin(deps),
  connector: async (deps, { plan, engine, change }) =>
    resolveGcpConnector(
      await loadGcpPlugin(deps),
      await withOwnProject(deps, plan, engine, change),
    ),
  connectorHere: (deps, plugin) => resolveGcpConnector(plugin, deps),
  // Its load balancer has HTTPS from the start.
  withHttps: (target) =>
    target.components.edge?.service === "global-alb-cloud-cdn" ? target : undefined,
  bindLast: undefined,
  deploySignIn: (outputs) =>
    outputTexts({
      wifProviderVar: outputs.wif_provider,
      deployServiceAccountVar: outputs.deploy_service_account,
      projectIdVar: appliedProject(outputs),
    }),
};
