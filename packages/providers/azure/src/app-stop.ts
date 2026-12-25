/**
 * Stops the app's Container App and starts it again (feature 104), with no change of the
 * infrastructure and no new revision.
 * https://learn.microsoft.com/rest/api/resource-manager/containerapps/container-apps/stop
 */
import type { ManagedCloudConnector, ManagedRunningApp } from "@opscrew/contracts";
import { AzureProviderError, azureAppResourceName, azureResourceGroupName } from "./connector";

/** The first version whose answer says whether the app runs. */
const API_VERSION = "2025-01-01";
const POLL_MS = 3_000;
const POLLS = 100;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly headers: Headers;
}

interface Tools {
  readonly arm: (method: "GET" | "POST", path: string) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, group: string) => Error;
  /** Waits for a change that Azure goes on with after its answer. */
  readonly finished: (started: Answer, what: string) => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const good = ({ status }: Answer) => status >= 200 && status < 300;

/** The app's Container App; `ask` calls it, or one of its actions. */
function containerApp({ arm, refused }: Tools, app: ManagedRunningApp) {
  if (app.computeKind !== "container-apps") {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at Azure, only one on Container Apps.`,
    );
  }
  const group = azureResourceGroupName(app.appName, app.environment);
  const name = azureAppResourceName(app.appName, app.environment);
  const path = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/Microsoft.App/containerApps/${encodeURIComponent(name)}`;
  const ask = (method: "GET" | "POST", action = "") =>
    arm(method, `${path}${action}?api-version=${API_VERSION}`);
  return {
    /** What Azure says of it, such as `Running`; `undefined` without the app. */
    status: async (): Promise<string | undefined> => {
      const answer = await ask("GET");
      if (answer.status === 404) return undefined;
      if (!good(answer)) {
        throw refused("Azure didn't show the app's Container App", answer, group);
      }
      const properties = isRecord(answer.json) ? answer.json.properties : undefined;
      const status = isRecord(properties) ? properties.runningStatus : undefined;
      return typeof status === "string" ? status : "unknown";
    },
    change: async (action: "/start" | "/stop", what: string): Promise<Answer> => {
      const answer = await ask("POST", action);
      if (!good(answer)) throw refused(what, answer, group);
      return answer;
    },
  };
}

/** The connector's `stopApp`. The Container App has no workers of its own. */
export async function stopAzureApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0],
): Promise<void> {
  if (input.keepWeb === true) return;
  const app = containerApp(tools, input);
  const was = await app.status();
  if (was === undefined || was === "Stopped") return;
  await input.note({ web: { runningStatus: was } });
  const what = "Azure didn't stop the app";
  await tools.finished(await app.change("/stop", what), "the app's stop");
  for (let poll = 0; ; poll++) {
    const now = await app.status();
    if (now === undefined || now === "Stopped") return;
    if (poll >= POLLS) {
      throw new AzureProviderError("PROVIDER_ERROR", `${what}: its status is still ${now}.`, {
        hint: "Look at the Container App in the Azure portal, then run the command again.",
      });
    }
    await tools.sleep(POLL_MS);
  }
}

/** The connector's `startApp`. */
export async function startAzureApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["startApp"]>>[0],
): Promise<void> {
  if (input.stopped.web === undefined) return;
  const app = containerApp(tools, input);
  if ((await app.status()) === "Running") return;
  const started = await app.change("/start", "Azure didn't start the app again");
  await tools.finished(started, "the app's start");
}
