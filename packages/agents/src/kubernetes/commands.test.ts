// Feature 111 (T11115): what the commands that work on a server say of an app in a cluster.
import { OpsCrewError } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { requireServerTarget } from "../addons/settings";
import { adviseWithFlags } from "../advise/run";
import { maintainApp } from "../app-control/maintenance";
import { controlApp } from "../app-control/run";
import type { PhaseDeps } from "../context";
import { promote } from "../promote/run";
import { previewDeploymentFiles } from "../provision/render";
import { rebootServer } from "../reboot/run";
import { createTestPhaseDeps, testKubernetesPlan } from "../testing";
import { checkValueChange } from "../values";

const plan = testKubernetesPlan();

const COMMANDS: [string, (deps: PhaseDeps) => Promise<unknown>, RegExp, RegExp][] = [
  [
    "opscrew restart",
    (deps) => controlApp(deps, { verb: "restart" }),
    /^Restarting the app is not available in a Kubernetes cluster/,
    /`kubectl -n shop-prod rollout restart deployment -l opscrew\.dev\/app=shop,opscrew\.dev\/env=prod`/,
  ],
  [
    "opscrew stop",
    (deps) => controlApp(deps, { verb: "stop" }),
    /^Stopping the app is not available in a Kubernetes cluster/,
    /--replicas=0` stops it, and `kubectl -n shop-prod scale deployment shop-web --replicas=\d+`/,
  ],
  [
    "opscrew maintenance on",
    (deps) => maintainApp(deps, { verb: "on" }),
    /an app in your Kubernetes cluster/,
    /Ingress controller/,
  ],
  [
    "opscrew reboot",
    (deps) => rebootServer(deps),
    /runs in your Kubernetes cluster, whose nodes OpsCrew never manages/,
    /kubectl drain/,
  ],
  [
    "opscrew promote",
    (deps) => promote(deps, { target: "prod" }),
    /runs in your Kubernetes cluster, whose deploy workflow doesn't promote another environment's image yet/,
    /`opscrew provision --image <repository>/,
  ],
  [
    "opscrew_render",
    (deps) => previewDeploymentFiles(deps),
    /those of an app in your Kubernetes cluster are written with its plan/,
    /`opscrew provision --plan-only`/,
  ],
  [
    "opscrew advise",
    (deps) => adviseWithFlags(deps, plan, {}),
    /runs in your Kubernetes cluster/,
    /`opscrew status`/,
  ],
  [
    "opscrew values set",
    (deps) => checkValueChange(deps, plan, { set: ["API_KEY"], unset: [] }),
    /live in a Secret in your Kubernetes cluster, not in GitHub's secrets/,
    /then run `opscrew provision/,
  ],
  [
    "opscrew addon enable",
    async () => requireServerTarget(plan, "beszel", "opscrew addon enable beszel"),
    /runs in your Kubernetes cluster/,
    /`opscrew logs`/,
  ],
];

describe("commands for a server on an app in a Kubernetes cluster", () => {
  it.each(COMMANDS)("%s says what to do there instead", async (_name, run, message, hint) => {
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const error = await run(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toMatch(message);
    expect((error as OpsCrewError).message).not.toMatch(/snapshot/i);
    expect((error as OpsCrewError).hint).toMatch(hint);
  });
});
