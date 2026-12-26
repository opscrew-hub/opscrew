/**
 * Stops the app's Cloud Run service and starts it again (feature 104), with no change of the
 * infrastructure and no new revision: its scaling goes to zero instances set by hand and back.
 * https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling
 */
import type { ManagedCloudConnector, ManagedRunningApp } from "@opscrew/contracts";
import { GcpProviderError } from "./connector";

const POLL_MS = 2_000;
const POLLS = 150;
const SETTINGS = ["scalingMode", "manualInstanceCount", "minInstanceCount"] as const;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
}

interface Tools {
  readonly fetch: (method: "GET" | "PATCH", url: string, payload?: unknown) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, permission?: string) => Error;
  readonly serviceUrl: (app: ManagedRunningApp) => string;
  readonly sleep: (ms: number) => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The scaling of the app's service; `undefined` without the service. */
async function scalingOf(
  { fetch, refused, serviceUrl }: Tools,
  app: ManagedRunningApp,
): Promise<Record<string, unknown> | undefined> {
  if (app.computeKind !== "cloud-run") {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at Google Cloud, only one on Cloud Run.`,
    );
  }
  const answer = await fetch("GET", serviceUrl(app));
  if (answer.status === 404) return undefined;
  if (answer.status < 200 || answer.status >= 300 || !isRecord(answer.json)) {
    throw refused("Cloud Run didn't show the app's service", answer, "run.services.get");
  }
  return isRecord(answer.json.scaling) ? answer.json.scaling : {};
}

/** Changes the service's scaling and waits until Cloud Run did it. */
async function scale(
  { fetch, refused, serviceUrl, sleep }: Tools,
  app: ManagedRunningApp,
  scaling: Record<string, unknown>,
  what: string,
): Promise<void> {
  const mask = Object.keys(scaling).map((name) => `scaling.${name}`);
  let answer = await fetch("PATCH", `${serviceUrl(app)}?updateMask=${mask.join(",")}`, { scaling });
  for (let poll = 0; ; poll++) {
    const operation = isRecord(answer.json) ? answer.json : {};
    if (answer.status < 200 || answer.status >= 300) {
      throw refused(what, answer, "run.services.update");
    }
    if (isRecord(operation.error)) {
      throw refused(what, { status: 200, text: String(operation.error.message ?? "") });
    }
    if (operation.done === true) return;
    if (typeof operation.name !== "string" || poll >= POLLS) {
      throw new GcpProviderError("PROVIDER_ERROR", `${what}: it doesn't say that it is done.`, {
        hint: "Look at the service in the Cloud Run console, then run the command again.",
      });
    }
    await sleep(POLL_MS);
    answer = await fetch("GET", `https://run.googleapis.com/v2/${operation.name}`);
  }
}

/** The connector's `stopApp`. The service has no workers of its own. */
export async function stopGcpApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0],
): Promise<void> {
  if (input.keepWeb === true) return;
  const was = await scalingOf(tools, input);
  if (was === undefined) return;
  if (was.scalingMode === "MANUAL" && (was.manualInstanceCount ?? 0) === 0) return;
  await input.note({
    web: Object.fromEntries(
      SETTINGS.flatMap((name) => {
        const value = was[name];
        return typeof value === "string" || typeof value === "number" ? [[name, value]] : [];
      }),
    ),
  });
  await scale(
    tools,
    input,
    { scalingMode: "MANUAL", manualInstanceCount: 0 },
    "Cloud Run didn't stop the app",
  );
}

/** The connector's `startApp`. */
export async function startGcpApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["startApp"]>>[0],
): Promise<void> {
  const { web } = input.stopped;
  if (web === undefined) return;
  const byHand = web.scalingMode === "MANUAL";
  await scale(
    tools,
    input,
    {
      scalingMode: byHand ? "MANUAL" : "AUTOMATIC",
      ...(byHand ? { manualInstanceCount: Number(web.manualInstanceCount ?? 1) } : {}),
      ...(web.minInstanceCount === undefined ? {} : { minInstanceCount: web.minInstanceCount }),
    },
    "Cloud Run didn't start the app again",
  );
}
