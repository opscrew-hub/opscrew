/**
 * Zero-downtime rotation for `shared-header` edge origin-verification tokens (ADR 0038 D6,
 * `opscrew rotate edge-origin-token`):
 *
 * 1. If an earlier rotation stopped mid-flight (`existing.previous` is set), resume with that
 *    exact `{ current, previous }` pair so the edge's live token is never dropped (B4). Otherwise
 *    generate a new 32-byte hex token `next`, keeping `previous = existing.current`.
 * 2. Plan the edge provider origin-header switch and request a SHA-256 hash-bound approval BEFORE
 *    mutating anything locally, on the server, in GitHub, or at the edge provider (constitution I).
 *    A refusal leaves every store and file completely untouched.
 * 3. Once approved:
 *    a. Persist `{ current: next, previous }` in `generated_values.json` (0600), update
 *       `OPSCREW_EDGE_ORIGIN_TOKEN` in GitHub Actions to `next\nprevious`, and install the
 *       dual-accept snippet on the server (`/srv/edge/tls/<app>/origin-token.<ext>`, mode 0600) +
 *       reload the server's reverse proxy over SSH.
 *    b. Apply `next` to the edge provider through its typed registry connector (bound to the
 *       approved plan hash).
 *    c. Narrow the server snippet to `[next]` and reload the proxy, update
 *       `OPSCREW_EDGE_ORIGIN_TOKEN` to `next`, persist `{ current: next }` locally (dropping
 *       `previous`), record the rotation date, and refresh the encrypted recovery copy.
 *
 * No deploy runs from the first change to the last (#775, `./services-host`): it writes the snippet
 * anew from the secret it read, so one that read the old token must not end after the edge sends
 * the new one. Only the computer that began can go on: no other knows which token the edge sends.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists, sha256Hex, writeFileAtomic } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  AWS_CLOUDFRONT_ORIGIN_HEADER,
  CADDY_RELOAD,
  DEPLOY_SECRETS,
  deploySecretName,
  EDGE_DIR,
  EDGE_PROJECT,
  type EdgeProxy,
  edgeProxy,
  OPENLITESPEED_COMMAND,
  originTokenServerPath,
  originTokenSnippet,
  shellQuote,
  usesSharedOriginHeader,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  activeEdgeProvider,
  type DeployPlan,
  hasCloudFront,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { loadAwsPlugin, resolveAwsConnector } from "../aws/loader";
import type { PutCloudFrontKvsKeyFn } from "../aws/server";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { moveShell } from "../move/shells";
import type { GitHubSetup } from "../provision/credentials";
import {
  EDGE_ORIGIN_TOKEN_CREDENTIAL,
  formatEdgeOriginTokenSecret,
  generateEdgeOriginToken,
  readEdgeOriginToken,
  requireThirdPartyEdgeKey,
  writeEdgeOriginToken,
} from "../provision/edge-origin-token";
import type { GitPlatformSetup } from "../provision/git-platform";
import { requireNoMoveInProgress } from "../provision/guard";
import { deploySecretPlace, setSecretAt } from "../provision/secrets";
import {
  approveServerSecrets,
  requireMovedBack,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import type { ProvisionServices } from "../provision/types";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import { requireAppFolder } from "../shared/app-hold";
import { generatedValuesFile } from "../shared/app-secrets";
import { requestApproval } from "../shared/approvals";
import { infrastructureOutputs } from "../shared/engine";
import { requireOwnPlace } from "../shared/managed-place";
import { serverShell } from "../status/servers";
import type { RotationEngineOptions } from "./infra";
import { platformHost, platformSecretsText } from "./platform-host";
import { assertValuesCurrent, recordRotation } from "./record";
import {
  heldDeploysText,
  leftHold,
  leftHoldEnded,
  lookAtDeploys,
  withDeploysHeld,
} from "./services-host";

export interface EdgeOriginTokenRotationOptions extends Partial<RotationEngineOptions> {
  /** Edge provider resource id (if omitted, read from Terraform outputs via `resourceIdOutput`). */
  resourceId?: string;
  /** Repository where `OPSCREW_EDGE_ORIGIN_TOKEN` is stored (optional in local tests). */
  github?: Pick<GitHubSetup, "api" | "owner" | "repo">;
  /** The same on a Git host that isn't GitHub. */
  platform?: GitPlatformSetup;
  /** Tests: the waits for a running deploy there. */
  sleep?: ProvisionServices["sleep"];
  now?: ProvisionServices["now"];
  /** Remote shell override for tests (defaults to OpsCrew's typed SSH `serverShell`). */
  remote?: ProvisionServices["remote"];
  /** The host adapter that writes the token on the app's server (122) (default ssh-host's). */
  host?: ServerSecretsServices["host"];
  /** Injectable CloudFront KVS writer for tests (defaults to the AWS plugin's `putCloudFrontKvsKey`). */
  putKvsKey?: PutCloudFrontKvsKeyFn;
  /** HTTP fetch override for tests. */
  fetch?: FetchLike;
  /** Command shown in refusal hints (default `opscrew rotate edge-origin-token`). */
  command?: string;
  /** Deterministic randomness override for tests. */
  randomBytes?: (n: number) => Buffer;
}

export interface EdgeOriginTokenRotationResult {
  rotated: boolean;
  edgePlanHash: string;
  serverPath: string;
  proxy: EdgeProxy;
  copy?: RefreshRecoveryResult;
}

const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * Staged next token beside `generated_values.json` (0600) so non-interactive `--approve <hash>`
 * reruns get the same plan hash without mutating `generated_values.json` before approval. A second
 * line, {@link BEGUN} and the run's id, says that this computer's run began to take the app's hold
 * for it. The hold says that id too, so another computer's is never taken for this one's.
 */
export function nextEdgeOriginTokenFile(deps: Pick<PhaseDeps, "paths">): string {
  return `${generatedValuesFile(deps)}.edge-origin-token.next`;
}

const BEGUN = "begun";

/** The line of a run that began, with its id. One without an id says nothing of whose hold it is. */
const BEGUN_LINE = new RegExp(`^${BEGUN} ([0-9a-f]{16})$`);

/** The staged token, and this computer's run that began to take the app's hold for it. */
async function readStaged(file: string): Promise<{ token?: string; run?: string }> {
  const [token = "", mark = ""] = ((await readTextIfExists(file)) ?? "").trim().split(/\r?\n/);
  if (!HEX_64.test(token)) return {};
  const run = BEGUN_LINE.exec(mark)?.[1];
  return { token, ...(run === undefined ? {} : { run }) };
}

const RELOAD_COMMAND: Record<EdgeProxy, string> = {
  caddy: `docker compose -p ${EDGE_PROJECT} -f ${EDGE_DIR}/compose.yaml exec -T caddy ${CADDY_RELOAD} < /dev/null`,
  nginx: `docker compose -p ${EDGE_PROJECT} -f ${EDGE_DIR}/compose.yaml exec -T nginx sh -c 'nginx -t -q && nginx -s reload' < /dev/null`,
  openlitespeed: `docker compose -p ${EDGE_PROJECT} -f ${EDGE_DIR}/compose.yaml exec -T openlitespeed ${OPENLITESPEED_COMMAND.reload} < /dev/null`,
};

async function installSnippetOnServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    proxy: EdgeProxy;
    serverPath: string;
    content: string;
    remote?: ProvisionServices["remote"];
  },
): Promise<void> {
  const { remote } = await serverShell(deps, plan, APP_SERVER, {
    ...(input.remote === undefined ? {} : { remote: input.remote }),
  });
  const dir = `${EDGE_DIR}/tls/${plan.app.name}`;
  const path = input.serverPath;
  const cmd = [
    "set -eu",
    "umask 077",
    `mkdir -p ${shellQuote(EDGE_DIR)} ${shellQuote(dir)}`,
    `chmod 700 ${shellQuote(dir)}`,
    "(",
    "  flock 9",
    `  if [ -f ${shellQuote(path)} ]; then cp ${shellQuote(path)} ${shellQuote(`${path}.previous`)}; fi`,
    `  cat > ${shellQuote(`${path}.new`)}`,
    `  mv -f ${shellQuote(`${path}.new`)} ${shellQuote(path)}`,
    `  if ! ${RELOAD_COMMAND[input.proxy]}; then`,
    `    if [ -f ${shellQuote(`${path}.previous`)} ]; then mv -f ${shellQuote(`${path}.previous`)} ${shellQuote(path)}; else rm -f ${shellQuote(path)}; fi`,
    "    exit 1",
    "  fi",
    `  rm -f ${shellQuote(`${path}.previous`)}`,
    `) 9> ${shellQuote(`${EDGE_DIR}/.lock`)}`,
  ].join("\n");
  const result = await remote.run(cmd, { input: input.content, timeoutMs: 60_000 });
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to update ${path} and reload ${input.proxy} on the server (exit code ${result.exitCode}).`,
      {
        hint: "Re-run `opscrew rotate edge-origin-token` once the server is reachable; the previous token is still accepted.",
      },
    );
  }
}

/**
 * Rotates the per-app shared origin-verification token with zero downtime:
 * approve -> server dual-accept (`[next, previous]`) -> edge switch (`next`) -> server narrow (`[next]`).
 */
export async function rotateEdgeOriginToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: EdgeOriginTokenRotationOptions,
): Promise<EdgeOriginTokenRotationResult> {
  const { github, platform } = options;
  const command = options.command ?? "opscrew rotate edge-origin-token";
  const shell = options.remote === undefined ? {} : { remote: options.remote };
  const named = { name: "edge-origin-token", again: command } as const;
  if (!usesSharedOriginHeader(plan)) {
    const ended = await leftHoldEnded(deps, plan, options, named, shell);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `This environment does not use a shared-header edge provider, so there is no edge-origin-token to rotate. ${ended}`,
    );
  }
  const isAwsEc2CloudFront = hasCloudFront(plan.target);

  const edgeId = activeEdgeProvider(plan);
  if (!isAwsEc2CloudFront && edgeId === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This environment has no active edge provider, so there is no edge-origin-token to rotate. Nothing was changed.",
    );
  }
  const edge = edgeId !== undefined ? edgeProvider(edgeId) : undefined;
  const displayName = isAwsEc2CloudFront ? "Amazon CloudFront" : (edge?.displayName ?? "edge");
  const headerName = isAwsEc2CloudFront
    ? AWS_CLOUDFRONT_ORIGIN_HEADER
    : edge?.capabilities.originAuthHeader;
  const connector = edge?.connector;
  if (
    headerName === undefined ||
    (!isAwsEc2CloudFront &&
      (connector?.planOriginHeader === undefined || connector.applyOriginHeader === undefined))
  ) {
    throw new OpsCrewError(
      "INTERNAL",
      `Edge provider "${edgeId ?? "unknown"}" does not define a shared-header rotation connector.`,
    );
  }

  if (isAwsEc2CloudFront) {
    requireNoMoveInProgress(plan);
    await requireOwnPlace(deps, plan, { command: "rotate edge-origin-token" });
  }
  await requireMovedBack(deps, plan);
  await assertValuesCurrent(deps);
  const existing = await readEdgeOriginToken(deps);
  if (existing === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This computer does not keep the environment's current edge-origin-token yet. Nothing was changed.",
      {
        hint: "Run `opscrew provision` first, or rotate from the computer that provisioned this environment.",
      },
    );
  }

  const apiKey =
    !isAwsEc2CloudFront && edgeId !== undefined
      ? requireThirdPartyEdgeKey(deps, edgeId).apiKey
      : "";
  let resourceId = options.resourceId;
  if (resourceId === undefined) {
    const idOutputName = isAwsEc2CloudFront
      ? "cloudfront_origin_kvs_arn"
      : edge?.terraform.root?.resourceIdOutput;
    const outputs =
      idOutputName === undefined
        ? undefined
        : await infrastructureOutputs(deps, plan, {
            ...(options.services?.engine === undefined ? {} : { engine: options.services.engine }),
            ...(options.preference === undefined ? {} : { preference: options.preference }),
          });
    const raw = idOutputName === undefined ? undefined : outputs?.[idOutputName];
    resourceId = raw === undefined || raw === null ? undefined : String(raw);
  }
  if (resourceId === undefined || resourceId === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not read the ${displayName} resource id from Terraform state. Nothing was changed.`,
      {
        hint: "Run `opscrew provision` first so the edge resource exists in state, then try again.",
      },
    );
  }
  const proxy = edgeProxy(plan);
  const serverPath = originTokenServerPath(proxy, plan.app.name);

  const nextFile = nextEdgeOriginTokenFile(deps);
  const staged = await readStaged(nextFile);
  const app =
    github === undefined && platform === undefined && !releasedByUser(plan)
      ? undefined
      : await moveShell(deps, plan, shell, APP_SERVER);
  if (app !== undefined) await requireAppFolder(deps, app, plan, command);
  /** What an earlier run left: only this computer's own is gone on with, by the run's id in it. */
  const ownLeft = async (): Promise<boolean> => {
    const left = app === undefined ? undefined : await leftHold(deps, plan, options, named, app);
    if (left === undefined) return false;
    if (left.runs.includes(undefined)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `An earlier run of this rotation has not finished, and what it left doesn't say which computer began it: ${displayName} may already send a token only that computer has. Nothing was changed.`,
        {
          hint: `On the computer that began it, ${left.byHand}, then run \`${command}\`: it goes on with the tokens it keeps. Only if that computer is lost, do both here; the app may refuse requests until it has finished.`,
        },
      );
    }
    if (left.runs.every((run) => run === staged.run)) return true;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `An earlier run of this rotation began on another computer and has not finished: ${displayName} may already send a token only that computer has. Nothing was changed.`,
      {
        hint: `Run \`${command}\` there to finish it, then \`opscrew secrets restore\` here. Only if that computer is lost: ${left.byHand}, then run \`${command}\` here; the app may refuse requests until it has finished.`,
      },
    );
  };
  const goesOn = await ownLeft();
  const random = options.randomBytes ?? nodeRandomBytes;
  const id = staged.run ?? Buffer.from(random(8)).toString("hex").slice(0, 16);
  // Every value has changed and only the wait for the deploys, or the hold's end, is left.
  const finishing = goesOn && existing.previous === undefined && staged.token === existing.current;

  // B4: If an earlier rotation stopped after recording `previous`, resume with that exact pair so
  // the token the edge may still be sending is never dropped. Otherwise stage `next` in a separate
  // 0600 file before approval (without touching `generated_values.json`) so a non-interactive
  // `--approve <hash>` rerun computes the exact same plan hash.
  const resuming = existing.previous !== undefined;
  const stage = async (token: string, run?: string) => {
    await mkdir(dirname(nextFile), { recursive: true, mode: 0o700 });
    await writeFileAtomic(nextFile, `${token}\n${run === undefined ? "" : `${BEGUN} ${run}\n`}`, {
      mode: 0o600,
    });
  };
  let next: string;
  if (resuming || finishing) {
    next = existing.current;
  } else {
    const kept = staged.token === existing.current ? undefined : staged.token;
    next = kept ?? generateEdgeOriginToken(random);
    if (kept !== next) await stage(next);
  }
  const previous = existing.previous ?? existing.current;
  deps.redactor.addLiteral(next, "edge-origin-token");
  deps.redactor.addLiteral(previous, "edge-origin-token");

  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const host =
    platform === undefined ? undefined : await platformHost(deps, plan, platform, options.sleep);
  const run = { ...named, flags };
  const unseen = await lookAtDeploys(deps, plan, options, run);

  // Plan and approve BEFORE mutating any local file, server file, GitHub secret, or edge rule.
  const planOriginHeader = connector?.planOriginHeader;
  const applyOriginHeader = connector?.applyOriginHeader;
  const edgePlan = isAwsEc2CloudFront
    ? {
        hash: sha256Hex(
          JSON.stringify({
            provider: "aws-cloudfront-kvs",
            kvsArn: resourceId,
            key: "origin_verify",
            headerName,
            tokenSha256: sha256Hex(next),
          }),
        ),
        summary: `Update CloudFront KeyValueStore (${resourceId}) key "origin_verify" for ${headerName}.`,
      }
    : planOriginHeader !== undefined
      ? await planOriginHeader({
          apiKey,
          resourceId,
          headerName,
          token: next,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          redactor: deps.redactor,
        })
      : (() => {
          throw new OpsCrewError(
            "INTERNAL",
            `Edge provider "${edgeId ?? "unknown"}" does not define a shared-header rotation connector.`,
          );
        })();

  // The run that changed every value had the approval, which says that its hold ends.
  if (!finishing) {
    await requestApproval(deps, {
      kind: "iac-apply",
      title: `Rotate ${headerName} on ${displayName} (${resourceId}) and the server's ${proxy}`,
      details: [
        resuming
          ? "Resuming unfinished edge-origin-token rotation with the recorded token pair."
          : "Zero-downtime rotation: server accepts both tokens -> edge switches -> server narrows to the new token.",
        edgePlan.summary,
        ...(app === undefined ? [] : [heldDeploysText(plan, options)]),
        ...(unseen === undefined ? [] : [unseen]),
        ...(host === undefined || secretsOnServer(plan)
          ? []
          : [
              `${platformSecretsText(host, [deploySecretName(plan, DEPLOY_SECRETS.edgeOriginToken)])} gets both tokens, and at the end the new one alone (sent over HTTPS).`,
              ...host.notes,
            ]),
        `Plan hash: ${edgePlan.hash}`,
      ].join("\n"),
      hash: edgePlan.hash,
      refused: {
        plan: `${displayName} origin-token rotation`,
        unchanged: `Nothing was changed locally, on your server, ${secretsOnServer(plan) ? "" : `in ${host?.name ?? "GitHub"}, `}or at the edge provider.`,
        again: command,
      },
    });
    await deps.approvals.assertApprovedPlan(edgePlan.hash);
  }

  const secretPlace =
    github === undefined && host === undefined && !secretsOnServer(plan)
      ? undefined
      : deploySecretPlace(plan, DEPLOY_SECRETS.edgeOriginToken);

  const both = formatEdgeOriginTokenSecret({ current: next, previous });
  const nextOnly = formatEdgeOriginTokenSecret({ current: next });
  // On the app's own server (122): both writes approved here, before the first change.
  const store =
    secretPlace?.on === "server" && !finishing
      ? await approveServerSecrets(deps, plan, {
          values: { [secretPlace.name]: both },
          afterwards: { [secretPlace.name]: nextOnly },
          remove: [],
          command,
          phase: "provision",
          services: {
            ...(options.remote === undefined ? {} : { remote: options.remote }),
            ...(options.host === undefined ? {} : { host: options.host }),
          },
        })
      : undefined;

  const storeAtHost = async (value: string) => {
    if (secretPlace === undefined || secretPlace.on === "server") return;
    if (host !== undefined) {
      await host.store(deploySecretName(plan, DEPLOY_SECRETS.edgeOriginToken), value);
    } else if (github !== undefined) {
      await setSecretAt(deps, github, secretPlace, value);
    }
  };

  let applied = { applied: false };
  const change = async () => {
    if (finishing) return;
    // Step 1: Persist { current: next, previous } locally, update deploy secret, and enable dual-accept on server.
    await writeEdgeOriginToken(deps, { current: next, previous });
    if (store !== undefined) await store.first.write();
    else await storeAtHost(both);
    const dualSnippet = originTokenSnippet(proxy, headerName, [next, previous]);
    await installSnippetOnServer(deps, plan, {
      proxy,
      serverPath,
      content: dualSnippet,
      ...(options.remote === undefined ? {} : { remote: options.remote }),
    });

    // Step 2: Switch the edge provider to `next` using the approved hash.
    if (isAwsEc2CloudFront) {
      // Re-bind the KVS mutation arguments to the approved plan hash immediately before writing (Constitution I).
      const writeHash = sha256Hex(
        JSON.stringify({
          provider: "aws-cloudfront-kvs",
          kvsArn: resourceId,
          key: "origin_verify",
          headerName,
          tokenSha256: sha256Hex(next),
        }),
      );
      if (writeHash !== edgePlan.hash) {
        throw new OpsCrewError(
          "APPROVAL_REFUSED",
          "CloudFront KeyValueStore rotation arguments do not match the approved plan hash.",
        );
      }
      await deps.approvals.assertApprovedPlan(writeHash);
      let writeKvs = options.putKvsKey;
      if (writeKvs === undefined) {
        const plugin = await loadAwsPlugin(deps);
        const awsConn = resolveAwsConnector(plugin, deps) as {
          putCloudFrontKvsKey?: PutCloudFrontKvsKeyFn;
        };
        if (typeof awsConn.putCloudFrontKvsKey !== "function") {
          throw new OpsCrewError(
            "ARTIFACT_INVALID",
            "Installed AWS provider plugin does not support writing CloudFront KeyValueStore entries.",
            { hint: "Update the plugin with `opscrew plugin add aws` and re-run rotation." },
          );
        }
        writeKvs = awsConn.putCloudFrontKvsKey.bind(awsConn);
      }
      await writeKvs({ kvsArn: resourceId, key: "origin_verify", value: next });
      applied = { applied: true };
    } else if (applyOriginHeader !== undefined) {
      applied = await applyOriginHeader({
        apiKey,
        plan: edgePlan as Parameters<typeof applyOriginHeader>[0]["plan"],
        token: next,
        approvedHash: edgePlan.hash,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        redactor: deps.redactor,
      });
    } else {
      throw new OpsCrewError(
        "INTERNAL",
        `Edge provider "${edgeId ?? "unknown"}" does not define a shared-header rotation connector.`,
      );
    }

    // Step 3: Narrow the server to accept ONLY [next], update deploy secret, and drop `previous` locally.
    const narrowSnippet = originTokenSnippet(proxy, headerName, [next]);
    await installSnippetOnServer(deps, plan, {
      proxy,
      serverPath,
      content: narrowSnippet,
      ...(options.remote === undefined ? {} : { remote: options.remote }),
    });
    if (store !== undefined) await store.second?.write();
    else await storeAtHost(nextOnly);
    await writeEdgeOriginToken(deps, { current: next });
  };
  if (app === undefined) await change();
  else {
    await withDeploysHeld(
      deps,
      plan,
      options,
      options,
      {
        ...run,
        id,
        app,
        unseen: unseen !== undefined,
        // Until the pair is kept, this alone says that the hold is this computer's.
        begins: async () => {
          // Another computer may have begun while this run waited for its approval.
          await ownLeft();
          await stage(next, id);
        },
        onUnchanged: () => stage(next),
      },
      async () => {
        if (!secretsOnServer(plan) && !finishing) await host?.limit();
        await change();
      },
    );
  }
  await rm(nextFile, { force: true });
  await recordRotation(deps, [EDGE_ORIGIN_TOKEN_CREDENTIAL]);
  const copy = await refreshRecoveryCopy(deps, plan);

  return {
    rotated: applied.applied || resuming || finishing,
    edgePlanHash: edgePlan.hash,
    serverPath,
    proxy,
    copy,
  };
}
