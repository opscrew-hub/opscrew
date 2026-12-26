/**
 * Stops the app's Container App, or its web app on App Service, and starts it again (feature 104),
 * with no change of the infrastructure and no new version.
 * https://learn.microsoft.com/rest/api/resource-manager/containerapps/container-apps/stop
 * https://learn.microsoft.com/en-us/rest/api/appservice/web-apps/stop
 */
import type { ManagedCloudConnector, ManagedRunningApp } from "@opscrew/contracts";
import { AzureProviderError, azureAppResourceName, azureResourceGroupName } from "./connector";

/** Where Azure has the app, and which word of its answer says whether it runs. */
interface Kind {
  readonly type: string;
  readonly name: (tools: Tools, app: ManagedRunningApp) => string;
  readonly apiVersion: string;
  readonly status: string;
}
const KINDS: Readonly<Record<string, Kind>> = {
  "container-apps": {
    type: "Microsoft.App/containerApps",
    name: (_tools, { appName, environment }) => azureAppResourceName(appName, environment),
    // The first version whose answer has the status.
    apiVersion: "2025-01-01",
    status: "runningStatus",
  },
  "app-service": {
    type: "Microsoft.Web/sites",
    name: (tools, app) => tools.webApp(app),
    apiVersion: "2023-12-01",
    status: "state",
  },
};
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
  /** The name of the app's web app on App Service. */
  readonly webApp: (app: ManagedRunningApp) => string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const good = ({ status }: Answer) => status >= 200 && status < 300;

/** The app at Azure; `ask` calls it, or one of its actions. */
function appAt(tools: Tools, app: ManagedRunningApp) {
  const { arm, refused } = tools;
  const kind = KINDS[app.computeKind ?? ""];
  if (kind === undefined) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at Azure, only one on Container Apps or App Service.`,
    );
  }
  const group = azureResourceGroupName(app.appName, app.environment);
  const path = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/${kind.type}/${encodeURIComponent(kind.name(tools, app))}`;
  const ask = (method: "GET" | "POST", action = "") =>
    arm(method, `${path}${action}?api-version=${kind.apiVersion}`);
  return {
    /** The part that goes into the note. */
    word: kind.status,
    /** What Azure says of it, such as `Running`; `undefined` without the app. */
    status: async (): Promise<string | undefined> => {
      const answer = await ask("GET");
      if (answer.status === 404) return undefined;
      if (!good(answer)) {
        throw refused("Azure didn't show the app", answer, group);
      }
      const properties = isRecord(answer.json) ? answer.json.properties : undefined;
      const status = isRecord(properties) ? properties[kind.status] : undefined;
      return typeof status === "string" ? status : "unknown";
    },
    change: async (action: "/start" | "/stop", what: string): Promise<Answer> => {
      const answer = await ask("POST", action);
      if (!good(answer)) throw refused(what, answer, group);
      return answer;
    },
  };
}

/** The connector's `stopApp`. Neither has workers of its own. */
export async function stopAzureApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0],
): Promise<void> {
  if (input.keepWeb === true) return;
  const app = appAt(tools, input);
  const was = await app.status();
  if (was === undefined || was === "Stopped") return;
  await input.note({ web: { [app.word]: was } });
  const what = "Azure didn't stop the app";
  await tools.finished(await app.change("/stop", what), "the app's stop");
  for (let poll = 0; ; poll++) {
    const now = await app.status();
    if (now === undefined || now === "Stopped") return;
    if (poll >= POLLS) {
      throw new AzureProviderError("PROVIDER_ERROR", `${what}: its status is still ${now}.`, {
        hint: "Look at the app in the Azure portal, then run the command again.",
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
  const app = appAt(tools, input);
  if ((await app.status()) === "Running") return;
  const started = await app.change("/start", "Azure didn't start the app again");
  await tools.finished(started, "the app's start");
}
