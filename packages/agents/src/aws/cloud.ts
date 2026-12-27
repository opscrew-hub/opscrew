/** AWS, as the commands ask it (`../clouds`). */
import { AwsTargetSchema } from "@opscrew/plan-schema";
import { outputTexts } from "../clouds/outputs";
import type { Cloud } from "../clouds/types";
import { AWS_FACTS } from "./facts";
import {
  loadAwsPlugin,
  requireAwsTarget,
  resolveAwsConnector,
  runAwsAdvise,
  runAwsDesign,
  runAwsDestroy,
  runAwsDrift,
  runAwsLogs,
  runAwsProvision,
  runAwsRotateSecrets,
  runAwsSnapshotList,
  runAwsSnapshotTake,
  runAwsStatus,
  runAwsVerify,
} from "./index";
import { awsApp, awsDatabase } from "./operations";
import { awsValueStore, requireAwsStoreInUse } from "./provision";

export const AWS_CLOUD: Cloud = {
  ...AWS_FACTS,
  design: (deps, input) => runAwsDesign(deps, input),
  provision: (deps, input) =>
    runAwsProvision(deps, {
      ...input,
      githubRepo: input.githubRepo ?? `owner/${input.plan.app.name}`,
    }),
  destroy: (deps, input) => runAwsDestroy(deps, input),
  drift: (deps, input) => runAwsDrift(deps, input),
  status: (deps, input) => runAwsStatus(deps, input),
  verify: (deps, input) => runAwsVerify(deps, input),
  logs: async (deps, { plan, limit, since }) => {
    const { logGroup, lines } = await runAwsLogs(deps, {
      plan,
      limit,
      ...(since === undefined ? {} : { since }),
    });
    return { store: `CloudWatch Logs (${logGroup})`, lines, note: "" };
  },
  advise: (deps, input) => runAwsAdvise(deps, input),
  requireStoreInUse: (deps, plan) => requireAwsStoreInUse(deps, plan),
  rotateSecrets: (deps, { plan, secrets }) => runAwsRotateSecrets(deps, { plan, secrets }),
  valueStore: async (deps, { plan }) => {
    const plugin = await loadAwsPlugin(deps);
    const connector = resolveAwsConnector(plugin, deps);
    return {
      plugin,
      store: awsValueStore(deps, { plan, target: requireAwsTarget(plan), connector }),
    };
  },
  snapshotList: (deps, { plan }) => runAwsSnapshotList(deps, { plan }),
  snapshotTake: (deps, { plan }) => runAwsSnapshotTake(deps, { plan }),
  database: (deps, { plan }) => awsDatabase(deps, { plan }),
  running: (deps, { plan }) => awsApp(deps, { plan }),
  plugin: (deps) => loadAwsPlugin(deps),
  connector: async (deps) => resolveAwsConnector(await loadAwsPlugin(deps), deps),
  connectorHere: (deps, plugin) => resolveAwsConnector(plugin, deps),
  // AWS makes that listener only once the certificate is there, so the first apply goes without it.
  withHttps: (target, plugin) => {
    const setFlags = ["edge.httpsListener=true"];
    const secured = plugin.applyOverrides?.({ target, setFlags }).target;
    const parsed = AwsTargetSchema.safeParse(secured);
    return parsed.success && parsed.data.components.edge?.config.httpsListener === true
      ? parsed.data
      : undefined;
  },
  bindLast: undefined,
  deploySignIn: ({ deploy_role_arn }) => outputTexts({ roleArnVar: deploy_role_arn }),
};
