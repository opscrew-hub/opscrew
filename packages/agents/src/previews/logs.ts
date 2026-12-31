/**
 * `opscrew preview logs <n>` (FR-2219): the last 200 lines of each of a preview's containers, read
 * from Docker over the deploy login as `opscrew logs` reads them, each line masked by the redactor.
 */
import { join } from "node:path";
import type { ContainerLogLine } from "@opscrew/connector-portainer";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import { hasPreviewGate, swarmPreviewStackPrefix } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { dockerCommand, isContainerName, listArgs } from "../logs/commands";
import { addSplitLiterals, gameLineText, maskedLines } from "../logs/lines";
import { dockerSaid, previewGateLines, previewLines, previewSwarmLines } from "../logs/targets";
import { isOwnSwarmPlan } from "../own/swarm";
import { gameServices } from "../provision/docker-first-password";
import { parseDotenv } from "../shared/app-env";
import { registerAppSecrets } from "../shared/app-secrets";
import {
  type PreviewServices,
  previewCommandFailed,
  previewGatePortainer,
  previewNumber,
  previewPlace,
  previewServerTarget,
  previewShell,
  requirePreviews,
  runPreviewCommand,
} from "./remote";

/** The lines shown of each container. */
const TAIL = 200;

/**
 * Preview `number`'s latest lines (read-only), redacted after the app's known values and the
 * preview values (`.env.<env>`) are registered. Audited as `remote-exec` without the address.
 * @throws OpsCrewError `INVALID_INPUT` for an environment without previews or a bad number,
 * `PHASE_PRECONDITION` when the server has no such preview, `COMMAND_FAILED` when the command
 * fails.
 */
export async function previewLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  number: string,
  options: { services?: PreviewServices } = {},
): Promise<string[]> {
  requirePreviews(plan, deps.paths.environment, "opscrew preview logs");
  const n = previewNumber(number);
  await registerAppSecrets(deps, plan);
  // The preview values, from the environment's own file.
  const values = await readTextIfExists(join(deps.paths.root, `.env.${deps.paths.environment}`));
  for (const value of parseDotenv(values ?? "").values()) {
    if (value !== "") deps.redactor.addLiteral(value, "app-env");
  }
  const remote = await previewShell(deps, plan, options.services);
  deps.reporter.step(`Reading the lines of preview pr-${n} (read-only)`);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read a preview's logs (read-only)",
    target: previewServerTarget(plan),
    decision: "allow",
    detail: `pr-${n}`,
  });
  const project = `${plan.app.name}-pr-${n}`;
  // A Swarm's containers carry no Compose label: the preview command names the services there.
  const gate = hasPreviewGate(plan);
  const swarm = gate || isOwnSwarmPlan(plan);
  const listed = swarm
    ? { exitCode: 0, stdout: "", stderr: "" }
    : await remote.run(dockerCommand(listArgs(project)), { timeoutMs: 60_000 });
  if (listed.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Docker on the preview server could not list pr-${n}'s containers (exit code ${listed.exitCode})${dockerSaid(listed, deps.redactor)}.`,
      { hint: "Check that Docker runs there, then try again." },
    );
  }
  const names = listed.stdout
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter((name) => name.startsWith(`${project}-`) && isContainerName(name));
  addSplitLiterals(deps.redactor);
  const games = await gameServices(deps, plan);
  const section = (name: string, service: string, read: readonly ContainerLogLine[]) => {
    const lines = read.map((raw) => ({
      time: raw.time,
      service: name,
      stream: raw.stream,
      text: gameLineText(games, service, raw.line),
    }));
    const masked = maskedLines(lines, deps.redactor.redact).map((line) => line.text);
    return [`== ${name} ==`, ...masked.filter((text) => text.trim() !== "")];
  };
  if (names.length > 0) {
    const shown: string[] = [];
    for (const name of names.sort()) {
      // Compose names a container `<project>-<service>-<n>`.
      const service = name.slice(project.length + 1).replace(/-\d+$/, "");
      shown.push(...section(name, service, await previewLines(deps, remote, name, TAIL)));
    }
    return shown;
  }
  // Without a container, the preview command says whether there is such a preview.
  const answer = await runPreviewCommand(deps, plan, remote, `logs ${n}`, 60_000);
  if (answer.exitCode === 0 && answer.reply.state === "removed") {
    const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is no preview pr-${n} on the ${previewPlace(plan)}, so it has no lines.`,
      { hint: `\`opscrew preview list${flag}\` shows the previews there.` },
    );
  }
  if (answer.exitCode !== 0 || answer.reply.state !== "listed") {
    throw await previewCommandFailed(deps, plan, answer, `read pr-${n}'s logs`);
  }
  if (!swarm) return [];
  // Each service is read again with its lines' times, which the preview command's answer lacks.
  const stack = `${swarmPreviewStackPrefix(plan.app.name)}${n}`;
  const shown: string[] = [];
  const warnings = new Set<string>();
  const warn = (warning: string) => warnings.add(deps.redactor.redact(warning));
  if (gate) {
    const { client, environmentId } = await previewGatePortainer(deps, plan, options.services);
    const services = await client.listSwarmServices(environmentId);
    for (const service of services.filter((one) => one.stack === stack)) {
      const lines = await previewGateLines(client, environmentId, service.id, TAIL, warn);
      shown.push(...section(service.name, service.name.slice(stack.length + 1), lines));
    }
    return [...shown, ...warnings];
  }
  const services = answer.lines.flatMap((line) => {
    const name = /^== (\S+) ==$/.exec(line)?.[1];
    return name?.startsWith(`${stack}_`) ? [name.slice(stack.length + 1)] : [];
  });
  for (const service of new Set(services)) {
    const lines = await previewSwarmLines(deps, remote, stack, service, TAIL, warn);
    shown.push(...section(`${stack}_${service}`, service, lines));
  }
  return [...shown, ...warnings];
}
