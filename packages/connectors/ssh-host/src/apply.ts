/**
 * `applyHostPlan`: runs an approved host plan step by step (check, record, apply, verify), with
 * SSH and firewall changes under a dead-man switch on the server. Refuses any plan whose hash is
 * not the approved one. Idempotent and resumable: steps already in place are skipped.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  isBcryptHash,
  isPlanHash,
  OpsCrewError,
  Redactor,
  redactOutput,
} from "@opscrew/core";
import { z } from "zod";
import {
  addonTaken,
  isOpensshPrivateKey,
  isPemCertificate,
  isPemPrivateKey,
  ownerGone,
} from "./addons";
import {
  ADDON_KINDS,
  type AddonKind,
  DEFAULT_DEAD_MAN_SECONDS,
  MAX_PREVIEW_VALUES_BYTES,
  PRIVATE_INTERFACE_DEAD_MAN_SECONDS,
} from "./constants";
import { CRYPT_DATA_KEY_RE, parseCryptHeaderBackup } from "./crypt";
import { areDeploySecrets, deploySecretLines, INVALID_DEPLOY_SECRETS } from "./deploy-secrets";
import {
  alloyOwners,
  assumedApps,
  HOST_ADAPTER_VERSION,
  type HostRecord,
  HostRecordSchema,
  otherActiveApps,
} from "./facts";
import { claimFindings, type HostFindings, hostFindings } from "./findings";
import { hostPlanHash } from "./hash";
import { probePrivilege, readAppsScript } from "./inspect";
import { type SteamValue, steamValueIssue } from "./linuxgsm-steam";
import { WireGuardKeySchema } from "./network";
import { linesOf, parseAppRecords } from "./parse";
import { HOST_PROGRESS_PREFIX } from "./pool-rehearsal";
import {
  callOptions,
  type HostPrivilege,
  type RemoteCall,
  ROOT_IMAGE_TIMEOUT_MS,
  requireRootImage,
  rootCall,
} from "./privilege";
import {
  parseRemovedRunnerKeys,
  parseRunnerGpgKey,
  type RemovedRunnerKey,
  type RunnerGpgKey,
} from "./runner-keys";
import { parseRemovedRunnerAgeRecipient, parseRunnerAgeRecipient } from "./runner-sops";
import { asDeployUser, asLogin } from "./shell";
import {
  armScript,
  cancelScript,
  type GuardedStep,
  readRecordScript,
  runAsOf,
  type StepScripts,
  stepScripts,
  triggerScript,
  writeRecordScript,
} from "./steps";
import {
  AccessModeSchema,
  type ApplyOptions,
  type ApplyResult,
  type ApplySecrets,
  EnvNameSchema,
  type HostPlan,
  HostPlanSchema,
  type HostStep,
  type HostStepId,
  type SecretName,
  spaceList,
} from "./types";

/**
 * A command the adapter sends with `RemoteExec.run`. `input` is written to the command's stdin
 * and is the only way secrets reach the server (`secret`: it holds one). A transport that dropped
 * it would make the secret steps fail with a plain message (their scripts refuse an empty stdin),
 * never write an empty secret.
 */
interface Call extends RemoteCall {
  secret: boolean;
}

const TOKEN_RE = /^[A-Za-z0-9+/=_.-]{16,8192}$/;
const PASSWORD_RE = /^[\x20-\x7e]{12,128}$/;
/** GitHub's runner registration and remove tokens (29 upper-case letters and digits today). */
const RUNNER_TOKEN_RE = /^[A-Za-z0-9_-]{16,512}$/;
/** A Git platform's runner token: GitLab's has dots too (`glrt-….01.…`). */
const PLATFORM_TOKEN_RE = /^[A-Za-z0-9._-]{16,512}$/;

const PREVIEW_BASIC_AUTH_RE =
  /^@opscrew_basic_auth \{\n\tnot path (\/[A-Za-z0-9._~/-]*(?: \/[A-Za-z0-9._~/-]*)*)\n\}\nbasic_auth @opscrew_basic_auth bcrypt "([^"\\\r\n]{1,64})" \{\n\t([A-Za-z0-9._-]{1,64}) (\S+)\n\}\n?$/;

function isPreviewBasicAuthSnippet(value: string): boolean {
  if (value.length === 0 || value.length > 4096 || value.includes("\0")) return false;
  const match = PREVIEW_BASIC_AUTH_RE.exec(value);
  if (match === null) return false;
  const hash = match[4];
  return hash !== undefined && isBcryptHash(hash);
}

/**
 * How a secret is checked before anything is sent, what an invalid one says, and what a step
 * needs supplied (`needs`, for the refusal when a required secret is missing).
 */
interface SecretCheck<K extends SecretName> {
  label: string;
  needs: string;
  valid: (value: NonNullable<ApplySecrets[K]>) => boolean;
  invalid: string;
  hint?: string;
}

/** A part of the game's Steam login; its refusal says which rule it breaks (`steamValueIssue`). */
function steamSecret(
  kind: SteamValue,
  label: string,
  needs: string,
): SecretCheck<`steam${string}` & SecretName> {
  return {
    label,
    needs,
    valid: (value) => steamValueIssue(kind, value) === undefined,
    invalid: `${needs.charAt(0).toUpperCase()}${needs.slice(1)} has a character OpsCrew can't write or send safely.`,
    hint:
      kind === "code"
        ? "Type the code as Steam shows it."
        : "Set it again with `opscrew values set`, which says what is wrong with it.",
  };
}

/** One of mailcow's passwords, or its API key: letters and digits only (`ApplySecrets`). */
function mailcowSecret(label: string, needs: string): SecretCheck<`mailcow${string}` & SecretName> {
  return {
    label,
    needs,
    valid: (value) => /^[A-Za-z0-9]{20,128}$/.test(value),
    invalid: `${needs.charAt(0).toUpperCase()}${needs.slice(1)} must be 20 to 128 letters and digits.`,
  };
}

const SECRET_CHECKS: { [K in SecretName]: SecretCheck<K> } = {
  mailcowDbPassword: mailcowSecret("mailcow-db-password", "mailcow's database password"),
  mailcowDbRootPassword: mailcowSecret(
    "mailcow-db-root-password",
    "mailcow's database root password",
  ),
  mailcowRedisPassword: mailcowSecret("mailcow-redis-password", "mailcow's Redis password"),
  mailcowApiKey: mailcowSecret("mailcow-api-key", "mailcow's API key"),
  mailcowAdminPassword: mailcowSecret("mailcow-admin-password", "mailcow's admin password"),
  mailcowOffsiteEnv: {
    label: "offsite-key",
    needs: "the key of the off-server copy",
    valid: isPreviewValues,
    invalid: "The off-server copy's settings must be lines of NAME=value, each name once.",
  },
  tunnelToken: {
    label: "tunnel-token",
    needs: "the tunnel token",
    valid: (value) => TOKEN_RE.test(value),
    invalid: "The tunnel token does not look like a Cloudflare Tunnel token.",
    hint: "Read the token again from the tunnel's IaC output.",
  },
  portainerPassword: {
    label: "portainer-password",
    needs: "the Portainer admin password",
    valid: (value) => PASSWORD_RE.test(value),
    invalid: "The Portainer password must be 12 to 128 printable characters on one line.",
  },
  beszelPassword: {
    label: "beszel-password",
    needs: "Beszel's dashboard password",
    valid: (value) => /^[A-Za-z0-9_-]{16,128}$/.test(value),
    invalid:
      "Beszel's dashboard password must be 16 to 128 letters, digits, dashes and underscores.",
  },
  beszelToken: {
    label: "beszel-token",
    needs: "Beszel's agent token",
    valid: (value) => /^[A-Za-z0-9-]{16,128}$/.test(value),
    invalid: "Beszel's agent token must be 16 to 128 letters, digits and dashes.",
    hint: "Copy the token again from your Beszel hub (Add system).",
  },
  beszelHubKey: {
    label: "beszel-hub-key",
    needs: "Beszel's hub key",
    valid: isOpensshPrivateKey,
    invalid: "Beszel's hub key must be an unencrypted OpenSSH private key.",
  },
  grafanaCloudToken: {
    label: "grafana-cloud-token",
    needs: "the Grafana Cloud token",
    valid: (value) => TOKEN_RE.test(value),
    invalid: "The Grafana Cloud token does not look like an access policy token.",
    hint: "Copy the token again from your Grafana Cloud stack's Access Policies.",
  },
  wireguardKey: {
    label: "wireguard-key",
    needs: "the server's WireGuard private key",
    valid: (value) => WireGuardKeySchema.safeParse(value).success,
    invalid:
      "The WireGuard private key must be the base64 of 32 bytes (44 characters ending in =).",
  },
  wireguardPresharedKeys: {
    label: "wireguard-psk",
    needs: "the WireGuard preshared keys",
    valid: (value) =>
      Object.entries(value).every(
        ([peer, key]) =>
          /^[a-z][a-z0-9-]{0,31}$/.test(peer) && WireGuardKeySchema.safeParse(key).success,
      ),
    invalid:
      "Each WireGuard preshared key must be keyed by a peer name and be the base64 of 32 bytes (44 characters ending in =).",
  },
  grantPassword: {
    label: "grant-password",
    needs: "the password of the device's database login",
    valid: (value) => /^[A-Za-z0-9]{16,128}$/.test(value),
    invalid: "The database login's password must be 16 to 128 letters and digits.",
  },
  grafanaAdminPassword: {
    label: "grafana-admin-password",
    needs: "Grafana's admin password",
    valid: (value) => /^[A-Za-z0-9_-]{16,128}$/.test(value),
    invalid: "Grafana's admin password must be 16 to 128 letters, digits, dashes and underscores.",
  },
  monitoringPostgresPassword: {
    label: "monitoring-postgres-password",
    needs: "the password of the monitoring login to Postgres",
    // Letters and digits only: it goes into the data source's URL and the statements as it is.
    valid: (value) => /^[A-Za-z0-9]{16,128}$/.test(value),
    invalid: "The monitoring login's password must be 16 to 128 letters and digits.",
  },
  previewValues: {
    label: "preview-values",
    needs: "the preview values",
    valid: isPreviewValues,
    invalid:
      "The preview values must be lines of NAME=value, each name once, at most 64 KiB in all.",
    hint: "Check the preview environment's values file (.env.<environment>), then try again.",
  },
  previewTls: {
    label: "preview-tls",
    needs: "the previews' certificate and its key",
    valid: (value) => isPemCertificate(value.certificate) && isPemPrivateKey(value.key),
    invalid: "The previews' certificate must be a PEM certificate and its key a PEM private key.",
    hint: "Set up the preview environment again with OpsCrew to make a new certificate.",
  },
  previewBasicAuth: {
    label: "preview-basic-auth",
    needs: "the previews' HTTP Basic Auth snippet",
    valid: isPreviewBasicAuthSnippet,
    invalid: "The previews' HTTP Basic Auth snippet is missing or invalid.",
    hint: "Run `opscrew env set <env> --basic-auth <username>` and then `opscrew provision` again.",
  },
  dnsUpdaterToken: {
    label: "dns-updater-token",
    needs: "the address updater's Cloudflare token",
    valid: (value) => /^[\x21-\x7e]{40,255}$/.test(value),
    invalid: "The address updater's token must be 40 to 255 printable characters without spaces.",
    hint: "Copy the token again into OPSCREW_DNS_UPDATER_TOKEN, then try again.",
  },
  uptimeReportKey: {
    label: "uptime-report-key",
    needs: "the environment's uptime report key",
    valid: (value) => /^[0-9a-f]{64}$/.test(value),
    invalid: "The uptime report key must be 64 lower-case hex characters.",
  },
  giteaEnv: {
    label: "gitea-env",
    needs: "Gitea's secret environment file",
    valid: (value) => value.length > 0 && isPreviewValues(value),
    invalid: "Gitea's secret environment file must contain valid NAME=value lines.",
  },
  giteaPostgresEnv: {
    label: "gitea-postgres-env",
    needs: "Gitea's PostgreSQL secret environment file",
    valid: (value) => value.length > 0 && isPreviewValues(value),
    invalid: "Gitea's PostgreSQL secret environment file must contain valid NAME=value lines.",
  },
  giteaBootstrapEnv: {
    label: "gitea-bootstrap-env",
    needs: "Gitea's initial administrator credentials",
    valid: (value) => value.length > 0 && isPreviewValues(value),
    invalid: "Gitea's bootstrap credentials must contain valid NAME=value lines.",
  },
  tailscaleAuthKey: {
    label: "tailscale-auth-key",
    needs: "the Tailscale or Headscale mesh auth key",
    valid: (value) => /^[\x21-\x7e]{16,256}$/.test(value),
    invalid: "The mesh auth key must be 16 to 256 printable characters without spaces.",
    hint: "Set OPSCREW_MESH_AUTHKEY or TS_AUTHKEY to a valid Tailscale or Headscale pre-auth key, then try again.",
  },
  controllerToken: {
    label: "controller-token",
    needs: "the on-demand pool's credential",
    valid: (value) =>
      value.length <= 8_192 && !/[\r\n\0]/.test(value) && poolCredentialValues(value).length > 0,
    invalid:
      "The on-demand pool's credential must be one line of JSON with a text for each variable.",
  },
  dnssrvAcmeToken: {
    label: "dnssrv-acme-token",
    needs: "the OpsCrew Managed DNS ACME DNS-01 token",
    valid: (value) => /^dnssrv_acme_[0-9A-Za-z_-]{8,200}$/.test(value),
    invalid:
      "The OpsCrew Managed DNS ACME token must start with dnssrv_acme_ followed by 8 to 200 URL-safe characters.",
    hint: "Create an ACME DNS-01 token scoped to _acme-challenge.<your domain> (the previews' domain for previews) in your OpsCrew Managed DNS dashboard and set OPSCREW_DNSSRV_ACME_TOKEN, then try again.",
  },
  acmeDns01Token: {
    label: "acme-dns01-token",
    needs: "the DNS provider's token for the server's certificate",
    valid: (value) => /^[0-9A-Za-z_$.-]{16,500}$/.test(value),
    invalid: "The DNS provider's token must be 16 to 500 letters, digits, _, ., - or $.",
    hint: "Set the token the message of `opscrew provision` names, then try again.",
  },
  deploySecrets: {
    label: "deploy-secret",
    needs: "the app's deploy secrets",
    valid: areDeploySecrets,
    invalid: INVALID_DEPLOY_SECRETS,
  },
  steamUser: steamSecret("user", "steam-user", "the game's Steam user name"),
  steamPassword: steamSecret("password", "steam-password", "the game's Steam password"),
  steamGuardCode: steamSecret("code", "steam-guard-code", "the Steam Guard code"),
  runnerKey: {
    label: "runner-key",
    needs: "the key that opens the encrypted file",
    // A dotenvx key as text, or a git-crypt key file.
    valid: (value) => /^[A-Za-z0-9+/]{40,4096}={0,2}$/.test(value) && value.length % 4 === 0,
    invalid: "The key for the runner isn't one line of base64.",
  },
  cryptDataKey: {
    label: "crypt-data-key",
    needs: "the environment's data encryption key",
    valid: (value) => CRYPT_DATA_KEY_RE.test(value) && Buffer.from(value, "base64").length === 32,
    invalid:
      "The data encryption key must be 32 random bytes encoded as one line of base64 (44 characters ending in =).",
  },
};

/**
 * `NAME=value` lines (the last one may end without a newline), each name once, within
 * {@link MAX_PREVIEW_VALUES_BYTES}; empty for no values.
 */
function isPreviewValues(text: string): boolean {
  if (Buffer.byteLength(text, "utf8") > MAX_PREVIEW_VALUES_BYTES) return false;
  if (text === "") return true;
  const lines = text.replace(/\n$/, "").split("\n");
  const names = lines.map((line) => line.slice(0, line.indexOf("=")));
  return (
    lines.every((line) => line.includes("=") && !/[\r\0]/.test(line)) &&
    names.every((name) => EnvNameSchema.safeParse(name).success) &&
    new Set(names).size === names.length
  );
}

/**
 * Registers the supplied secret `name` with `redactor` (each preview value also on its own; of the
 * previews' certificate, its key and each of its lines), then checks it.
 */
function checkSecret<K extends SecretName>(
  name: K,
  secrets: ApplySecrets,
  redactor: Redactor,
): void {
  const supplied = secrets[name];
  if (supplied === undefined) return;
  const value: NonNullable<ApplySecrets[K]> = supplied;
  const check: SecretCheck<K> = SECRET_CHECKS[name];
  const valid = check.valid(value);
  if (typeof value === "string") {
    redactor.addLiteral(value, check.label);
    if ((name === "cryptDataKey" || name === "runnerKey") && valid) {
      redactor.addLiteral(Buffer.from(value, "base64").toString("hex"), check.label);
    }
    if (name === "runnerKey" && valid) {
      redactor.addLiteral(Buffer.from(value, "base64").toString("latin1").trim(), check.label);
    }
    if (
      name === "previewValues" ||
      name === "mailcowOffsiteEnv" ||
      name === "giteaEnv" ||
      name === "giteaPostgresEnv" ||
      name === "giteaBootstrapEnv"
    ) {
      for (const text of previewValueTexts(value)) redactor.addLiteral(text, check.label);
    }
    if (name === "controllerToken") {
      for (const text of poolCredentialValues(value)) redactor.addLiteral(text, check.label);
    }
  } else if (name === "wireguardPresharedKeys") {
    const map = value as Record<string, string>;
    for (const psk of Object.values(map)) {
      if (psk !== "") redactor.addLiteral(psk, check.label);
    }
    const encoded = encodeWireGuardPsks(map);
    if (encoded !== "") {
      redactor.addLiteral(Buffer.from(encoded, "utf8").toString("base64"), check.label);
    }
  } else if (name === "deploySecrets") {
    for (const text of Object.values(value as Record<string, string>)) {
      // The whole secret, each of its lines and each line's value, as above.
      for (const part of [text, ...text.split(/\r?\n/), ...previewValueTexts(text)]) {
        redactor.addLiteral(part, check.label);
      }
      redactor.addLiteral(Buffer.from(text, "utf8").toString("base64"), check.label);
    }
  } else {
    const tls = value as { certificate: string; key: string };
    // Each line too: a failed script's detail joins its last lines.
    for (const text of [tls.key, ...tls.key.split(/\r?\n/)]) {
      redactor.addLiteral(text, check.label);
    }
  }
  if (!valid) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      check.invalid,
      check.hint === undefined ? {} : { hint: check.hint },
    );
  }
}

/** The values in a pool's credential (`poolCredentialText`); none when it isn't one. */
function poolCredentialValues(text: string): string[] {
  try {
    const values: unknown = Object.values(JSON.parse(text));
    return z.array(z.string().min(1)).parse(values);
  } catch {
    return [];
  }
}

/** Each preview value, the text after the first `=` of each line (so each is redacted alone). */
function previewValueTexts(text: string): string[] {
  return text.split("\n").map((line) => line.slice(line.indexOf("=") + 1));
}

/** Encodes peer->PSK map as sorted `name:psk` lines (`:` never appears in peer names or base64). */
function encodeWireGuardPsks(map: Readonly<Record<string, string>>): string {
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([peer, key]) => `${peer}:${key}`)
    .join("\n");
}

/**
 * What goes on stdin for a step's secrets: one line each, in order; the Beszel hub's key and the
 * preview values (several lines) as their base64, the previews' certificate and key as two lines
 * of base64; the deploy secrets as `<name> <base64>` a line. Undefined when none is supplied.
 */
export function stdinOf(names: readonly SecretName[], secrets: ApplySecrets): string | undefined {
  if (names.every((name) => secrets[name] === undefined)) return undefined;
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const lines = names.map((name) => {
    if (name === "previewTls") {
      const tls = secrets.previewTls;
      return `${b64(tls?.certificate ?? "")}\n${b64(tls?.key ?? "")}`;
    }
    if (name === "wireguardPresharedKeys") {
      const map = secrets.wireguardPresharedKeys;
      if (map === undefined) return "";
      const encoded = encodeWireGuardPsks(map);
      return encoded === "" ? "" : b64(encoded);
    }
    if (name === "deploySecrets") {
      return deploySecretLines(secrets.deploySecrets ?? {}).trimEnd();
    }
    const value = secrets[name] ?? "";
    return name === "beszelHubKey" ||
      name === "previewValues" ||
      name === "mailcowOffsiteEnv" ||
      name === "previewBasicAuth" ||
      name === "giteaEnv" ||
      name === "giteaPostgresEnv" ||
      name === "giteaBootstrapEnv"
      ? b64(value)
      : value;
  });
  while (lines.length > 1 && lines.at(-1) === "") {
    lines.pop();
  }
  return `${lines.join("\n")}\n`;
}

interface Context {
  remote: RemoteExec;
  plan: HostPlan;
  privilege: HostPrivilege | null;
  /** The image root steps run in with the `docker` privilege. */
  rootImage: string | undefined;
  redactor: Redactor;
  secrets: ApplySecrets;
  runnerToken: ApplyOptions["runnerToken"];
  platformRunner: ApplyOptions["platformRunner"];
  verifyLogin: () => Promise<boolean>;
  onProgress: ApplyOptions["onProgress"];
  deadManSeconds: number;
  recorder: Recorder | null;
  /** The apps whose runner was removed without GitHub unregistering it. */
  stillRegistered: string[];
  /** What the steps said they did not do (`ApplyResult.notes`). */
  notes: string[];
  /** See `ApplyResult.droppedWorkers`. */
  droppedWorkers: string[];
  /** Base64 LUKS2 header backup captured from a `data-crypt` step, when applied. */
  cryptHeaderBackup: string | undefined;
  /** Public age recipients created or confirmed by `runner-sops`, keyed by app name. */
  runnerAgeRecipients: Record<string, string>;
  /** Public age recipients removed by `runner-sops`, keyed by app name. */
  removedRunnerAgeRecipients: Record<string, string>;
  /** See `ApplyResult.runnerGpgKeys` and `ApplyResult.removedRunnerKeys`. */
  runnerGpgKeys: Record<string, RunnerGpgKey>;
  removedRunnerKeys: Record<string, RemovedRunnerKey[]>;
  /** The add-on removals whose check found a history (`data/`) that stays on the server. */
  historyKept: Set<string>;
  /** Written to the host record as `opscrewVersion`. */
  version: string;
  /** Clock for the host record's timestamps. */
  now: () => Date;
  /** What the user runs again once a problem is fixed, for example `opscrew provision`. */
  command: string;
  /** The findings that name `command`. */
  findings: HostFindings;
}

function nextStep(command: string): string {
  return `fix the problem on the server, then run ${command} again; steps that are already done are skipped`;
}

/**
 * Plain detail from a failed script: its `opscrew: ` lines, else the last stderr lines. Redacted
 * whole before any part is taken, so no secret is split.
 */
function detail(result: CommandResult, redactor: Redactor): string {
  if (result.timedOut) return "it took too long";
  const lines = linesOf(redactOutput(result.stderr, redactor.redact));
  const own = lines.filter((line) => line.startsWith("opscrew: ")).map((line) => line.slice(9));
  const text = own.length > 0 ? own.join(" ") : lines.slice(-3).join(" / ");
  const clipped = text.length > 500 ? `${text.slice(0, 500)}…` : text;
  return clipped || `the command exited with code ${result.exitCode}`;
}

/** Sends `call` to the server; `onLine` gets each line of its stdout as it arrives. */
function send(
  ctx: Context,
  call: Call,
  timeoutMs: number,
  onLine?: (line: string) => void,
): Promise<CommandResult> {
  const options = callOptions(call, timeoutMs);
  if (onLine === undefined) return ctx.remote.run(call.command, options);
  return ctx.remote.run(call.command, {
    ...options,
    onLine: (stream, line) => {
      if (stream === "stdout") onLine(line);
    },
  });
}

async function run(
  ctx: Context,
  call: Call,
  timeoutMs: number,
  doing: string,
  onLine?: (line: string) => void,
): Promise<CommandResult> {
  try {
    return await send(ctx, call, timeoutMs, onLine);
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew lost the connection to the server while ${doing}.`,
      {
        hint: `Check that the server is reachable over SSH, then ${nextStep(ctx.command)}.`,
        // Never attach the error of a command that carried a secret on stdin.
        ...(call.secret ? {} : { cause: error }),
      },
    );
  }
}

async function runOk(
  ctx: Context,
  call: Call,
  timeoutMs: number,
  doing: string,
  answered?: (result: CommandResult) => void,
  onLine?: (line: string) => void,
): Promise<CommandResult> {
  const result = await run(ctx, call, timeoutMs, doing, onLine);
  answered?.(result);
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew stopped while ${doing}: ${detail(result, ctx.redactor)}.`,
      { hint: `Nothing after this step was changed. Then ${nextStep(ctx.command)}.` },
    );
  }
  return result;
}

/**
 * The call for one of `step`'s scripts with `input` (its secrets) on the script's stdin;
 * `asDeploy`: as the deploy user (`StepScripts.asDeploy`).
 */
function wrap(
  ctx: Context,
  step: HostStep,
  script: string,
  input?: string,
  asDeploy = false,
): Call {
  const secret = input !== undefined;
  if (runAsOf(step) === "login" || ctx.privilege === null) {
    const command = asLogin(script);
    return input === undefined ? { command, secret } : { command, input, secret };
  }
  const own = asDeploy ? asDeployUser(script) : script;
  return { ...rootCall(ctx.privilege, own, input, ctx.rootImage), secret };
}

function wrapRoot(ctx: Context, script: string): Call {
  return { ...rootCall(ctx.privilege ?? "root", script, undefined, ctx.rootImage), secret: false };
}

/** `prev.<key>=<value>` lines from a check script. */
function previousValues(stdout: string): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const line of linesOf(stdout)) {
    const match = /^prev\.([A-Za-z][A-Za-z0-9]*)=(.*)$/.exec(line);
    if (!match?.[1]) continue;
    const value = match[2] ?? "";
    values[match[1]] = value === "true" ? true : value === "false" ? false : value;
  }
  return values;
}

/** Keeps `/etc/opscrew/host.json` up to date: each change is recorded before it is made. */
class Recorder {
  private record: HostRecord;
  private readonly ctx: Context;

  /** The apps the host record lists. */
  get apps(): readonly string[] {
    return this.record.apps;
  }

  constructor(ctx: Context, record: HostRecord) {
    this.ctx = ctx;
    this.record = record;
  }

  static async load(ctx: Context): Promise<Recorder> {
    const result = await runOk(
      ctx,
      wrapRoot(ctx, readRecordScript()),
      // The apply's first call as root.
      ctx.privilege === "docker" ? ROOT_IMAGE_TIMEOUT_MS : 60_000,
      "reading OpsCrew's record of its changes",
    );
    const text = result.stdout.trim();
    let record: HostRecord | undefined;
    if (text !== "") {
      try {
        record = HostRecordSchema.parse(JSON.parse(text));
      } catch {
        const finding = ctx.findings.recordDamaged();
        throw new OpsCrewError("PHASE_PRECONDITION", finding.message, { hint: finding.hint });
      }
    }
    // The host record is shared by the apps on the server: no app owns it.
    if (record === undefined) {
      record = { schemaVersion: 1, apps: [], opscrewVersion: ctx.version, changes: [] };
    } else if (ctx.plan.purpose === "setup") {
      record = { ...record, opscrewVersion: ctx.version };
    }
    return new Recorder(ctx, record);
  }

  /** Lists `app` among the apps set up on the server, or no longer; written only on a change. */
  async list(app: string, listed: boolean): Promise<void> {
    const apps = new Set(this.record.apps);
    if (listed) apps.add(app);
    else apps.delete(app);
    const next = [...apps].sort();
    if (next.join(" ") === this.record.apps.join(" ")) return;
    this.record = { ...this.record, apps: next };
    await this.write();
  }

  /** The app that turned a single-owner add-on on, undefined while it is off. */
  addonOwner(kind: Exclude<AddonKind, "alloy">): string | undefined {
    return this.record.addons?.[kind];
  }

  /** All apps participating in Grafana Alloy on this server (0, 1, or more). */
  alloyOwners(): string[] {
    return alloyOwners(this.record.addons);
  }

  /** Records that `app` turned a single-owner add-on on, or (null) that it is off. */
  async setAddon(kind: Exclude<AddonKind, "alloy">, app: string | null): Promise<void> {
    if ((this.addonOwner(kind) ?? null) === app) return;
    const { [kind]: _, ...others } = this.record.addons ?? {};
    const addons = app === null ? others : { ...others, [kind]: app };
    this.record = { ...this.record, addons };
    await this.write();
  }

  /** Adds or removes `app` in `addons.alloy` (1 owner stored as string, 2+ as sorted array). */
  async setAlloyOwner(app: string, present: boolean, replaceAll = false): Promise<void> {
    const next = new Set(replaceAll ? [] : this.alloyOwners());
    if (present) next.add(app);
    else next.delete(app);
    const list = [...next].sort();
    const { alloy: _, ...others } = this.record.addons ?? {};
    const encoded = list.length === 0 ? undefined : list.length === 1 ? list[0] : list;
    const prev = this.record.addons?.alloy;
    const same =
      prev === encoded ||
      (Array.isArray(prev) &&
        Array.isArray(encoded) &&
        prev.length === encoded.length &&
        prev.every((v, i) => v === encoded[i]));
    if (same) return;
    const addons = encoded === undefined ? others : { ...others, alloy: encoded };
    this.record = { ...this.record, addons };
    await this.write();
  }

  /** The app whose private network the WireGuard interface is, undefined when none's is. */
  networkOwner(iface: string): string | undefined {
    return this.record.networks?.[iface];
  }

  /** Records that the interface is `app`'s network, or (null) no one's; written only on a change. */
  async setNetwork(iface: string, app: string | null): Promise<void> {
    if ((this.networkOwner(iface) ?? null) === app) return;
    const { [iface]: _, ...others } = this.record.networks ?? {};
    const networks = app === null ? others : { ...others, [iface]: app };
    this.record = { ...this.record, networks };
    await this.write();
  }

  /**
   * Records the value a step is about to replace (the first setup change of a step only).
   * For `canary` purpose, replaces any previous canary entry for the same step and app so
   * `/etc/opscrew/host.json` stays bounded at one current-state entry per app.
   */
  async before(step: HostStepId, previous: Record<string, string | boolean>): Promise<void> {
    const purpose = this.ctx.plan.purpose;
    // A join's one step runs as the login (`applyHostPlan` checks), so it never loads the record.
    if (purpose === "join") throw new Error("A join plan writes no host record.");
    if (purpose === "setup") {
      const known = this.record.changes.some(
        (entry) => entry.step === step && entry.purpose === "setup",
      );
      if (known) return;
    }
    const existing =
      purpose === "canary"
        ? this.record.changes.filter(
            (entry) =>
              !(
                entry.step === step &&
                entry.purpose === "canary" &&
                (previous.app === undefined || entry.previous.app === previous.app)
              ),
          )
        : this.record.changes;
    this.record = {
      ...this.record,
      changes: [...existing, { step, purpose, at: this.ctx.now().toISOString(), previous }],
    };
    await this.write();
  }

  /** After an undo step: OpsCrew no longer owns that change. */
  async undone(step: HostStepId): Promise<void> {
    if (step === "app-record") return; // the record itself is gone
    this.record = {
      ...this.record,
      changes: this.record.changes.filter(
        (entry) => !(entry.step === step && entry.purpose === "setup"),
      ),
    };
    await this.write();
  }

  private async write(): Promise<void> {
    await runOk(
      this.ctx,
      wrapRoot(this.ctx, writeRecordScript(JSON.stringify(this.record))),
      60_000,
      "recording the change in /etc/opscrew/host.json",
    );
  }
}

/** Runs the scheduled undo now; true when the server confirmed it. */
async function trigger(ctx: Context, step: HostStep, guarded: GuardedStep): Promise<boolean> {
  try {
    const result = await send(ctx, wrap(ctx, step, triggerScript(guarded)), 120_000);
    return result.exitCode === 0 && result.stdout.includes("restored");
  } catch {
    return false;
  }
}

/**
 * Runs a step's apply under the dead-man switch: the undo is scheduled first, and cancelled only
 * once new logins work (`verifyLogin`); otherwise it runs now, or on the server on its own.
 */
async function guardedApply(
  ctx: Context,
  step: HostStep,
  scripts: StepScripts,
  deadMan: NonNullable<StepScripts["deadMan"]>,
  input: string | undefined,
): Promise<void> {
  // A wrong interface file can cut the server off, so its undo never waits longer than two minutes.
  const seconds =
    deadMan.step === "private-interface"
      ? Math.min(ctx.deadManSeconds, PRIVATE_INTERFACE_DEAD_MAN_SECONDS)
      : ctx.deadManSeconds;
  const what = {
    sshd: "SSH settings",
    ufw: "firewall settings",
    "ssh-firewall": "SSH firewall settings",
    "server-firewall": "server firewall settings",
    "private-interface": "network settings",
  }[deadMan.step];
  await runOk(
    ctx,
    wrap(ctx, step, armScript(deadMan, seconds)),
    120_000,
    `scheduling the automatic undo for the ${what}`,
  );
  try {
    await runOk(ctx, wrap(ctx, step, scripts.apply, input), scripts.timeoutMs, scripts.doing);
  } catch (error) {
    const restored = await trigger(ctx, step, deadMan.step);
    if (error instanceof OpsCrewError) {
      throw new OpsCrewError(
        error.code,
        restored
          ? `${error.message} The previous ${what} are back.`
          : `${error.message} The server puts the previous ${what} back on its own within ${seconds} seconds.`,
        { hint: error.hint ?? nextStep(ctx.command) },
      );
    }
    throw error;
  }

  let loginsWork: boolean;
  try {
    loginsWork = await ctx.verifyLogin();
  } catch {
    loginsWork = false;
  }
  if (!loginsWork) {
    const restored = await trigger(ctx, step, deadMan.step);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      restored
        ? `New SSH logins did not work after ${scripts.doing}, so OpsCrew put the previous ${what} back.`
        : `New SSH logins did not work after ${scripts.doing}, and OpsCrew could not reach the server to undo it right away. The server puts the previous ${what} back on its own within ${seconds} seconds.`,
      {
        hint: `Wait ${restored ? "a moment" : `${seconds} seconds`}, check that you can still log in, then ${nextStep(ctx.command)}.`,
      },
    );
  }

  let cancel: CommandResult | undefined;
  try {
    // Longer than the cancel's own wait for a running undo (flock -w 80).
    cancel = await send(ctx, wrap(ctx, step, cancelScript(deadMan.step)), 90_000);
  } catch {
    cancel = undefined;
  }
  if (cancel === undefined || cancel.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not cancel the automatic undo after ${scripts.doing}, so the server puts the previous ${what} back on its own within ${seconds} seconds.`,
      { hint: `Wait ${seconds} seconds, then ${nextStep(ctx.command)}.` },
    );
  }
  if (!cancel.stdout.includes("cancelled")) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Checking the new logins took longer than ${seconds} seconds, so the server already put the previous ${what} back.`,
      {
        hint: `Try again (a slow connection may need a longer automatic-undo delay), then ${nextStep(ctx.command)}.`,
      },
    );
  }
}

/**
 * Fetches the runner token a step needs, now that it runs. It is known to the redactor before it
 * goes anywhere, so no error or output line can carry it.
 */
async function fetchRunnerToken(ctx: Context, kind: "registration" | "remove"): Promise<string> {
  if (ctx.runnerToken === undefined) throw new Error("runnerToken is checked before any change");
  const token = await ctx.runnerToken(kind);
  ctx.redactor.addLiteral(token, "runner-token");
  if (!RUNNER_TOKEN_RE.test(token)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The runner ${kind} token from GitHub does not look like one, so OpsCrew did not send it to the server.`,
      { hint: `Run ${ctx.command} again for a fresh token.` },
    );
  }
  return token;
}

/**
 * What a `platform-runner` step's script reads from stdin: the platform registers the runner now,
 * and each secret goes to the redactor before anything else sees it.
 */
async function registerPlatformRunner(
  ctx: Context,
  { call: _, ...runner }: Extract<StepScripts["platformRunner"], { call: "register" }>,
): Promise<string> {
  if (ctx.platformRunner === undefined) throw new Error("checked before any change");
  const { token, id, uuid } = await ctx.platformRunner.register(runner);
  ctx.redactor.addLiteral(token, "runner-token");
  if (
    !PLATFORM_TOKEN_RE.test(token) ||
    (uuid !== undefined && !/^[A-Za-z0-9-]{8,64}$/.test(uuid))
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The runner token from your Git host does not look like one, so OpsCrew did not send it to the server.",
      { hint: `Run ${ctx.command} again for a fresh token.` },
    );
  }
  return `${token}\n${id ?? ""}\n${uuid ?? ""}\n`;
}

/** The steps that say in `opscrew.note=` lines what they left undone (`ApplyResult.notes`). */
const NOTED_STEPS: ReadonlySet<HostStepId> = new Set([
  "admin-ports",
  "autoscale",
  "copy-control",
  "gitea",
  "pool-rehearsal",
  "storage",
  "sysctl",
]);

/** Runs one change step; false when the server shows it is already in place. */
async function runStep(ctx: Context, step: HostStep, scripts: StepScripts): Promise<boolean> {
  const own = (script: string, input?: string) =>
    wrap(ctx, step, script, input, scripts.asDeploy === true);
  const check = await runOk(ctx, own(scripts.check), 120_000, `checking "${step.title}"`);
  // An add-on's removal with keepData says whether a history stays (its check runs either way).
  if (/^addon\.history=kept$/m.test(check.stdout)) ctx.historyKept.add(step.id);
  if (/^state=in-place$/m.test(check.stdout)) return false;

  if (scripts.keepsOwnRecord !== true) {
    await ctx.recorder?.before(step.id, previousValues(check.stdout));
  }

  if (scripts.preApply !== undefined) {
    await runOk(ctx, wrap(ctx, step, scripts.preApply), scripts.timeoutMs, scripts.doing);
  }
  if (scripts.download !== undefined) {
    await runOk(ctx, own(scripts.download), scripts.timeoutMs, scripts.doing);
  }
  if (scripts.platformRunner?.call === "remove") {
    const { call: _, ...runner } = scripts.platformRunner;
    await ctx.platformRunner?.remove(runner);
  }
  const secrets =
    scripts.platformRunner?.call === "register"
      ? await registerPlatformRunner(ctx, scripts.platformRunner).catch(async (error: unknown) => {
          if (scripts.discard !== undefined) {
            // The refusal is what the user needs to read, whether or not this works.
            await send(ctx, own(scripts.discard), 60_000).catch(() => undefined);
          }
          throw error;
        })
      : scripts.runnerToken !== undefined
        ? `${await fetchRunnerToken(ctx, scripts.runnerToken)}\n`
        : scripts.secrets
          ? stdinOf(scripts.secrets.names, ctx.secrets)
          : undefined;
  // The plan's text too large for the script follows the secrets (the monitoring stack's files).
  const input = scripts.payload === undefined ? secrets : `${secrets ?? ""}${scripts.payload}`;
  if (scripts.deadMan !== undefined) {
    await guardedApply(ctx, step, scripts, scripts.deadMan, input);
  } else {
    const result = await runOk(
      ctx,
      own(scripts.apply, input),
      scripts.timeoutMs,
      scripts.doing,
      // Also when it fails: what it did before that stays done.
      ({ stdout }) => {
        if (!NOTED_STEPS.has(step.id)) return;
        for (const [, note = ""] of stdout.matchAll(/^opscrew\.note=(.+)\n/gm)) {
          ctx.notes.push(ctx.redactor.redact(note));
        }
        for (const [, worker = ""] of stdout.matchAll(/^copy-control\.dropped=([a-z0-9-]+)\n/gm)) {
          ctx.droppedWorkers.push(worker);
        }
      },
      step.id === "pool-rehearsal" && ctx.onProgress !== undefined
        ? (line) => {
            if (!line.startsWith(HOST_PROGRESS_PREFIX)) return;
            ctx.onProgress?.(ctx.redactor.redact(line.slice(HOST_PROGRESS_PREFIX.length)));
          }
        : undefined,
    );
    // A runner's removal says whether GitHub unregistered it.
    if (scripts.runnerToken === "remove" && /^runner\.unregistered=false$/m.test(result.stdout)) {
      ctx.stillRegistered.push(String(step.params.app));
    }
    if (step.id === "data-crypt") {
      const header = parseCryptHeaderBackup(result.stdout);
      if (header !== undefined) ctx.cryptHeaderBackup = header;
    }
    if (step.id === "runner-sops") {
      const appName = String(step.params.app ?? "");
      const recipient = parseRunnerAgeRecipient(result.stdout);
      if (recipient !== undefined && appName !== "") ctx.runnerAgeRecipients[appName] = recipient;
      const removed = parseRemovedRunnerAgeRecipient(result.stdout);
      if (removed !== undefined && appName !== "") {
        ctx.removedRunnerAgeRecipients[appName] = removed;
      }
      const gpgKey = parseRunnerGpgKey(result.stdout);
      if (gpgKey !== undefined && appName !== "") ctx.runnerGpgKeys[appName] = gpgKey;
      const removedKeys = parseRemovedRunnerKeys(result.stdout);
      if (removedKeys.length > 0 && appName !== "") ctx.removedRunnerKeys[appName] = removedKeys;
    }
  }
  if (scripts.postApply !== undefined) {
    await runOk(ctx, wrap(ctx, step, scripts.postApply), scripts.timeoutMs, scripts.doing);
  }
  // A second app's removal of its own key line checked its result itself: its login is gone now.
  if (scripts.verifiedInApply !== true) {
    await runOk(ctx, own(scripts.verify), 120_000, `checking the result of ${scripts.doing}`);
  }
  if (ctx.plan.purpose === "undo" && scripts.keepsOwnRecord !== true) {
    await ctx.recorder?.undone(step.id);
  }
  return true;
}

/**
 * Read-only, before the first change: another OpsCrew run may have changed the apps on the server
 * since the plan was made. A setup plan that records its app needs its name, hostnames and access
 * mode to still fit them (`listed`: the apps the host record lists), and every plan made for the
 * other apps as they were (`HostPlan.otherApps`) needs them unchanged, deploy keys included.
 */
async function appsCheck(ctx: Context, listed: readonly string[]): Promise<void> {
  const { plan } = ctx;
  const step = plan.steps.find((item) => item.id === "app-record" && item.state === "change");
  const claiming = plan.purpose === "setup" && step !== undefined;
  if (!claiming && plan.otherApps === undefined) return;
  const result = await runOk(
    ctx,
    wrapRoot(ctx, readAppsScript()),
    60_000,
    "checking the other OpsCrew apps on the server",
  );
  const apps = parseAppRecords(result.stdout);
  const found = claiming
    ? claimFindings(
        apps,
        listed,
        ClaimSchema.parse({ ...step?.params, app: plan.app }),
        ctx.findings,
      )
    : [];
  const now = assumedApps(otherActiveApps(apps, plan.app));
  if (plan.otherApps !== undefined && canonicalJson(now) !== canonicalJson(plan.otherApps)) {
    found.push(ctx.findings.appsChanged(now.map((other) => other.app)));
  }
  const [finding] = found;
  if (finding !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", finding.message, { hint: finding.hint });
  }
}

/** What an `app-record` step claims on the server (its scripts check the rest). */
const ClaimSchema = z
  .object({
    app: z.string(),
    projectId: z.string(),
    access: AccessModeSchema,
    hostnames: spaceList,
    homeIpv4: z.boolean().optional(),
    publicPorts: spaceList.optional(),
    mailServer: z.literal(true).optional(),
    releasedByUser: z.literal(true).optional(),
    loopbackPorts: spaceList.optional(),
    web: z.literal(false).optional(),
  })
  .transform(({ homeIpv4, loopbackPorts, ...claim }) => ({
    ...claim,
    linuxGsmPorts: loopbackPorts,
    home: homeIpv4 === undefined ? undefined : { ipv4: homeIpv4 },
  }));

/**
 * A host apply that stopped at a failed step: `applied` lists the steps of the plan that changed
 * the server before it, in order, so callers can audit them (step ids only, never a secret).
 */
export class HostApplyError extends OpsCrewError {
  readonly applied: HostStepId[];
  /** What the steps, the failed one included, said they left undone (`ApplyResult.notes`). */
  readonly notes: readonly string[];

  constructor(
    code: OpsCrewError["code"],
    message: string,
    applied: HostStepId[],
    options?: { hint?: string; cause?: unknown; notes?: readonly string[] },
  ) {
    super(code, message, options);
    this.name = "HostApplyError";
    this.applied = applied;
    this.notes = options?.notes ?? [];
  }
}

/**
 * The error of a failed step as a {@link HostApplyError} with the steps applied before it. Its
 * cause is the failed command's (never set for a command that carried a secret on stdin).
 */
function failure(
  error: unknown,
  applied: readonly HostStepId[],
  notes: readonly string[],
): HostApplyError {
  if (error instanceof OpsCrewError) {
    return new HostApplyError(error.code, error.message, [...applied], {
      ...(error.hint !== undefined && { hint: error.hint }),
      cause: error.cause,
      notes,
    });
  }
  return new HostApplyError(
    "INTERNAL",
    "OpsCrew stopped on an error it did not expect while changing the server.",
    [...applied],
    {
      hint: "Run the command again: steps that are already done are skipped. If it keeps failing, please report it to OpsCrew.",
      cause: error,
    },
  );
}

function refuse(message: string, hint: string): OpsCrewError {
  return new OpsCrewError("PHASE_PRECONDITION", message, { hint });
}

function isAddon(id: HostStepId): id is AddonKind {
  return (ADDON_KINDS as readonly string[]).includes(id);
}

/** The step removes what it manages (a teardown's or undo's steps, or `remove: true`). */
function isRemoval(plan: HostPlan, step: HostStep): boolean {
  return plan.purpose === "teardown" || plan.purpose === "undo" || step.params.remove === true;
}

/**
 * Applies an approved host plan. Refuses with PLAN_HASH_MISMATCH when the plan's hash is not
 * `approvedHash`, and with PHASE_PRECONDITION when it has findings or blocked steps or a secret
 * it needs is missing. When a step fails, it throws a {@link HostApplyError} whose `applied` lists
 * the steps that changed the server before it.
 * Secrets go to the server only on stdin, into root-only files or (a runner token) straight to
 * the runner's `config.sh`; they never appear in commands, records or errors. `opts.runnerToken`
 * is called only when a `github-runner` step runs. Every change is recorded in `/etc/opscrew/host.json` before it is made.
 * Root steps run as the login when it is root, through `sudo -n`, or, for a login that becomes
 * root only through Docker (the servers OpsCrew creates), in a one-shot privileged container of
 * `opts.rootImage` that reads the script and its secrets on its standard input. A second app's
 * plan there (030: its `app-dirs` step runs as the login) writes no host record: its record, and a
 * teardown's removal of it, are its only root steps.
 */
export async function applyHostPlan(
  remote: RemoteExec,
  plan: HostPlan,
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const parsed = HostPlanSchema.safeParse(plan);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", "The host plan is not valid.", {
      hint: `Make a fresh host plan with ${opts.command} and approve it.`,
    });
  }
  const valid = parsed.data;
  const hash = hostPlanHash(valid);
  if (!isPlanHash(opts.approvedHash) || opts.approvedHash.toLowerCase() !== hash) {
    // Same code as the IaC engine's hash-bound apply.
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "This host plan is not the one that was approved, so OpsCrew changes nothing.",
      { hint: "Look at the current host plan and approve it by its hash." },
    );
  }
  if (opts.version !== undefined && !/^[0-9A-Za-z.+-]{1,64}$/.test(opts.version)) {
    throw new OpsCrewError("INVALID_INPUT", "The OpsCrew version must be a version string.");
  }
  const coldFence = valid.steps.some((step) => step.id === "postgres-cold-fence");
  if (coldFence && (opts.rootImage !== undefined || valid.steps.length !== 1)) {
    throw refuse(
      "The replacement PostgreSQL fence requires a separate administrator host plan.",
      "Use an authenticated administrator SSH login or its noninteractive sudo, then review the restore again.",
    );
  }
  if (opts.rootImage !== undefined) requireRootImage(opts.rootImage);
  if (valid.findings.length > 0) {
    throw refuse(
      `OpsCrew cannot change this server yet: ${valid.findings.map((finding) => finding.message).join(" ")}`,
      valid.findings.map((finding) => finding.hint).join(" "),
    );
  }
  const blocked = valid.steps.filter((step) => step.state === "blocked");
  if (blocked.length > 0) {
    throw refuse(
      `The host plan has blocked steps (${blocked.map((step) => step.id).join(", ")}), so OpsCrew changes nothing.`,
      "Resolve what blocks them, then make and approve a fresh host plan.",
    );
  }
  // A join (095) only adds a second app's key line, as the login: it holds that step alone.
  const [joinStep] = valid.steps;
  if (
    valid.purpose === "join" &&
    (valid.steps.length !== 1 || joinStep?.id !== "deploy-key" || runAsOf(joinStep) !== "login")
  ) {
    throw refuse(
      "This join plan holds more than the second app's key line, so OpsCrew changes nothing.",
      `Make a fresh join plan with ${opts.command} and approve that one.`,
    );
  }
  const deadManSeconds = opts.deadManSeconds ?? DEFAULT_DEAD_MAN_SECONDS;
  if (!Number.isInteger(deadManSeconds) || deadManSeconds < 30 || deadManSeconds > 3600) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "deadManSeconds must be a whole number from 30 to 3600.",
    );
  }

  const redactor = new Redactor();
  const secrets = opts.secrets ?? {};
  for (const name of Object.keys(SECRET_CHECKS) as SecretName[]) {
    checkSecret(name, secrets, redactor);
  }

  // Build every script first: bad parameters fail before anything changes.
  const changes = valid.steps
    .filter((step) => step.state === "change")
    .map((step) => ({ step, scripts: stepScripts(valid, step) }));
  for (const { scripts } of changes) {
    const missing = scripts.secrets?.required
      ? scripts.secrets.names.find((name) => secrets[name] === undefined)
      : undefined;
    if (missing !== undefined) {
      throw refuse(
        `Applying this plan needs ${SECRET_CHECKS[missing].needs}, and none was supplied.`,
        "Supply it at apply time; it is never part of the plan.",
      );
    }
    if (scripts.runnerToken !== undefined && opts.runnerToken === undefined) {
      throw refuse(
        "Applying this plan needs a GitHub runner token, and no way to fetch one was supplied.",
        "Supply it at apply time; it is never part of the plan.",
      );
    }
    if (scripts.platformRunner !== undefined && opts.platformRunner === undefined) {
      throw refuse(
        "Applying this plan needs your Git host's API for its runner, and no way to reach it was supplied.",
        "Supply it at apply time; it is never part of the plan.",
      );
    }
  }

  const ctx: Context = {
    remote,
    plan: valid,
    privilege: null,
    rootImage: opts.rootImage,
    redactor,
    secrets,
    runnerToken: opts.runnerToken,
    platformRunner: opts.platformRunner,
    verifyLogin: opts.verifyLogin,
    onProgress: opts.onProgress,
    deadManSeconds,
    recorder: null,
    stillRegistered: [],
    notes: [],
    droppedWorkers: [],
    cryptHeaderBackup: undefined,
    runnerAgeRecipients: {},
    removedRunnerAgeRecipients: {},
    runnerGpgKeys: {},
    removedRunnerKeys: {},
    historyKept: new Set(),
    version: opts.version ?? HOST_ADAPTER_VERSION,
    now: opts.now ?? (() => new Date()),
    command: opts.command,
    findings: hostFindings(opts.command),
  };
  const needsRoot = changes.some(({ step }) => runAsOf(step) === "root");
  // A second app on a server OpsCrew created (its folders' step runs as the login) changes only its
  // own parts there: its record is its only root step, and it writes no host record. Only
  // `secondAppPlan` and `planTeardown` with `shares` make a plan whose `app-dirs` runs as the login.
  const secondApp = valid.steps.some((step) => step.id === "app-dirs" && runAsOf(step) === "login");
  if (needsRoot) {
    const privilege = await probePrivilege(remote);
    if (coldFence && privilege !== "root" && privilege !== "sudo") {
      throw refuse(
        "The replacement PostgreSQL fence requires an authenticated administrator login.",
        "Review the saved host plan with the server administrator. Use the registered root or noninteractive sudo login to install its marker, then rerun the backup restore.",
      );
    }
    if (privilege === "sudo-password" || privilege === "none") {
      const finding =
        privilege === "sudo-password"
          ? ctx.findings.sudoNeedsPassword("this login")
          : ctx.findings.noRoot("");
      throw refuse(finding.message, finding.hint);
    }
    ctx.privilege = privilege;
  }
  if (needsRoot && secondApp) {
    await appsCheck(ctx, []);
  } else if (needsRoot && !coldFence) {
    ctx.recorder = await Recorder.load(ctx);
    await appsCheck(ctx, ctx.recorder.apps);
    // One of each single-owner add-on per server: another app's stays as it is, unless that app is
    // gone and this plan turns the add-on off. Shared multi-app Alloy (`shared: true`) allows
    // multiple apps to coexist on the same server.
    for (const { step } of changes) {
      if (!isAddon(step.id)) continue;
      if (step.id === "alloy") {
        if (step.params.shared === true) {
          if (isRemoval(valid, step) && step.params.keepShared !== true) {
            const others = ctx.recorder.alloyOwners().filter((o) => o !== valid.app);
            const activeOther = others.find(
              (o) => !ownerGone("alloy", o, ctx.recorder?.apps ?? []),
            );
            if (activeOther !== undefined) {
              throw refuse(
                `Another app ("${activeOther}") joined Grafana Alloy since this plan was made, so OpsCrew changed nothing.`,
                `Make a fresh plan with ${opts.command}.`,
              );
            }
          }
          continue;
        }
        const owners = ctx.recorder.alloyOwners().filter((o) => o !== valid.app);
        const owner = owners[0];
        if (owner === undefined) continue;
        const gone = owners.every((o) => ownerGone("alloy", o, ctx.recorder?.apps ?? []));
        if (!gone || !isRemoval(valid, step)) throw addonTaken("alloy", owner, gone);
        continue;
      }
      const owner = ctx.recorder.addonOwner(step.id);
      if (owner === undefined || owner === valid.app) continue;
      const gone = ownerGone(step.id, owner, ctx.recorder.apps);
      if (!gone || !isRemoval(valid, step)) throw addonTaken(step.id, owner, gone);
    }
    // Another app's private network is never changed by this app's plan, and an app's plan removes
    // only an interface the record names as its own (an undo removes whatever OpsCrew left).
    for (const { step } of changes) {
      if (step.id !== "network" || valid.purpose === "undo") continue;
      const iface = String(step.params.interface);
      const owner = ctx.recorder.networkOwner(iface);
      if (isRemoval(valid, step) && owner !== valid.app) {
        throw refuse(
          `The WireGuard interface ${iface} on this server is ${owner === undefined ? "no OpsCrew app's private network on record" : `the private network of the OpsCrew app "${owner}"`}, so OpsCrew does not remove it for "${valid.app}". Nothing was changed.`,
          `Make a fresh plan with ${opts.command}.`,
        );
      }
      if (owner !== undefined && owner !== valid.app) {
        throw refuse(
          `The WireGuard interface ${iface} on this server is the private network of the OpsCrew app "${owner}", so OpsCrew does not change it for "${valid.app}".`,
          `This app's network needs another UDP port on this server: make a fresh plan with ${opts.command}.`,
        );
      }
    }
  }

  const applied: HostStepId[] = [];
  const skipped: HostStepId[] = [];
  for (const step of valid.steps) {
    const work = changes.find((item) => item.step === step);
    if (work === undefined) {
      skipped.push(step.id);
      continue;
    }
    // The host record names the app that turns an add-on on before its setup runs, so a failed
    // setup never leaves an add-on without an owner; a removal clears it only once it is done
    // (and never while a history really stays on the server: that is still the app's).
    const addon = isAddon(step.id) && runAsOf(step) === "root" ? step.id : undefined;
    // The same for the app's private network: named before its setup, cleared once removed.
    const network = step.id === "network" ? String(step.params.interface) : undefined;
    const removal = isRemoval(valid, step);
    try {
      if (addon === "alloy" && !removal) {
        await ctx.recorder?.setAlloyOwner(valid.app, true, step.params.shared !== true);
      } else if (addon !== undefined && addon !== "alloy" && !removal) {
        await ctx.recorder?.setAddon(addon, valid.app);
      }
      if (network !== undefined && !removal) await ctx.recorder?.setNetwork(network, valid.app);
      if (await runStep(ctx, step, work.scripts)) applied.push(step.id);
      else skipped.push(step.id);
      // The host record lists the apps set up on the server.
      if (step.id === "app-record" && valid.purpose !== "undo") {
        await ctx.recorder?.list(valid.app, valid.purpose === "setup");
      }
      if (addon === "alloy" && removal && !ctx.historyKept.has(step.id)) {
        await ctx.recorder?.setAlloyOwner(
          valid.app,
          false,
          step.params.shared !== true || step.params.keepShared !== true,
        );
      } else if (
        addon !== undefined &&
        addon !== "alloy" &&
        removal &&
        !ctx.historyKept.has(step.id)
      ) {
        await ctx.recorder?.setAddon(addon, null);
      }
      if (network !== undefined && removal) await ctx.recorder?.setNetwork(network, null);
    } catch (error) {
      throw failure(error, applied, ctx.notes);
    }
  }
  const {
    stillRegistered,
    notes,
    droppedWorkers,
    cryptHeaderBackup,
    runnerAgeRecipients,
    removedRunnerAgeRecipients,
    runnerGpgKeys,
    removedRunnerKeys,
  } = ctx;
  return {
    applied,
    skipped,
    ...(stillRegistered.length > 0 ? { stillRegistered } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(droppedWorkers.length > 0 ? { droppedWorkers } : {}),
    ...(cryptHeaderBackup !== undefined ? { cryptHeaderBackup } : {}),
    ...(Object.keys(runnerAgeRecipients).length > 0 ? { runnerAgeRecipients } : {}),
    ...(Object.keys(removedRunnerAgeRecipients).length > 0 ? { removedRunnerAgeRecipients } : {}),
    ...(Object.keys(runnerGpgKeys).length > 0 ? { runnerGpgKeys } : {}),
    ...(Object.keys(removedRunnerKeys).length > 0 ? { removedRunnerKeys } : {}),
  };
}
