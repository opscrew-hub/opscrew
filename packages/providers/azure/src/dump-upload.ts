/**
 * A dump on its way from the app's old server to the data task (feature 104, plan.md decision 10):
 * through the app's own container registry, which takes images from the internet anyway, as the one
 * blob of a repository made for the move. The old server gets a sign-in for that repository alone.
 * The deploy and the app may read the whole registry, so the dump is encrypted, and its key goes only
 * to the old server and to the data task's Key Vault. A move away from Azure goes the same way round:
 * the data task sends its dump there (`store-program.ts`) and the new server reads it. Sources:
 * research.md, section 8.
 */
import { createHash, randomBytes } from "node:crypto";
import type {
  FetchLike,
  ManagedCloudDumpPlace,
  ManagedCloudDumpRead,
  ManagedCloudDumpUpload,
  ProviderRedactor,
} from "@opscrew/contracts";
import { AzureProviderError } from "./connector";
import { isVault, type TaskVaultTools, taskSecret } from "./task-vault";

/** The move's repository. An app's name has no underscore, so its images are never in it. */
export const DUMP_REPOSITORY = "opscrew_move_dump";
/** The key's name in the data task's Key Vault. */
export const DUMP_SECRET = "dump-key";
/**
 * The largest file: a run of the data task with two virtual processors has 8 GiB of disk, and
 * something has to be left for the database's own programs.
 * https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts
 */
export const MOST_DUMP_BYTES = 7 * 1024 ** 3;

const REGISTRY = /^[a-z0-9][a-z0-9-]{3,62}\.azurecr\.io$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const EMPTY = "{}";
/** What encrypting adds to a file: 12 bytes before it and 16 after it. */
const SEAL_BYTES = 28;

const digestOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

export interface DumpTools {
  readonly fetch: FetchLike;
  readonly acquireToken: (scope: string) => Promise<{ readonly token: string }>;
  readonly vault: TaskVaultTools;
  readonly redactor: ProviderRedactor;
}

/** The registry and the Key Vault of the output `data_task`. */
export function dumpPlace(task: unknown): { host: string; vault: string } {
  const { registry, vault } = (typeof task === "object" && task !== null ? task : {}) as Record<
    string,
    unknown
  >;
  if (typeof registry === "string" && REGISTRY.test(registry) && isVault(vault)) {
    return { host: registry, vault };
  }
  throw new AzureProviderError(
    "PHASE_PRECONDITION",
    "The app's infrastructure on Azure has no container registry of its own that its data task reads, through which a copy of the database travels. Nothing was sent.",
    {
      hint: "Run `opscrew provision`: its plan adds it (after `opscrew design`, for a design from before OpsCrew made a registry on Azure). Then run this command again.",
    },
  );
}

const keyOf = (tools: DumpTools, vault: string) =>
  taskSecret(tools.vault, vault, DUMP_SECRET, "the key of the database's copy");

function requests(tools: DumpTools, host: string) {
  const { fetch, redactor } = tools;
  const base = `https://${host}`;
  const name = host.split(".")[0] ?? "";

  function refused(what: string, status: number, text: string) {
    return new AzureProviderError(
      "COMMAND_FAILED",
      `${what} (HTTP ${status}): ${redactor.redact(text).slice(0, 200)}`,
      status === 401 || status === 403
        ? {
            hint: `The identity you run OpsCrew with may not write to the container registry ${name} or delete there. Give it the roles AcrPush and AcrDelete on it (its page Access control (IAM) in the Azure portal), then run the command again. A role that was just given can take ten minutes.`,
          }
        : {},
    );
  }

  /** The value `field` that the registry's sign-in answers. */
  async function signIn(path: string, fields: Record<string, string>, field: string) {
    const answer = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ service: host, ...fields }).toString(),
    });
    const text = await answer.text();
    let value: unknown;
    try {
      value = (JSON.parse(text) as Record<string, unknown>)[field];
    } catch {
      value = undefined;
    }
    if (!answer.ok || typeof value !== "string" || value === "") {
      throw refused(
        `The app's container registry ${name} refused the sign-in`,
        answer.status,
        answer.ok ? "its answer has no token" : text,
      );
    }
    redactor.addLiteral(value, "registry-token");
    return value;
  }

  /** A sign-in for `actions` on the move's repository, and nothing else. */
  async function token(actions: string): Promise<string> {
    const { token: own } = await tools.acquireToken("https://containerregistry.azure.net/.default");
    const refresh = await signIn(
      "/oauth2/exchange",
      { grant_type: "access_token", access_token: own },
      "refresh_token",
    );
    return signIn(
      "/oauth2/token",
      {
        grant_type: "refresh_token",
        scope: `repository:${DUMP_REPOSITORY}:${actions}`,
        refresh_token: refresh,
      },
      "access_token",
    );
  }

  /** One call; `accepts` are the statuses that are no failure. */
  async function ask(
    what: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    bearer: string,
    accepts: readonly number[],
    body?: { readonly type: string; readonly text: string },
  ) {
    const answer = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(method === "GET" ? { accept: MANIFEST } : {}),
        ...(body === undefined ? {} : { "content-type": body.type }),
      },
      ...(body === undefined ? {} : { body: body.text }),
    });
    const text = await answer.text();
    if (!accepts.includes(answer.status)) throw refused(what, answer.status, text);
    return { status: answer.status, headers: answer.headers, text };
  }

  return { base, name, token, ask };
}

/** A sign-in that may write to the move's repository in the registry of `task`, for about an hour. */
export const azureDumpToken = (tools: DumpTools, task: unknown): Promise<string> =>
  requests(tools, dumpPlace(task).host).token("pull,push");

/** The connector's `openDump`. */
export async function openAzureDump(
  tools: DumpTools,
  input: ManagedCloudDumpPlace,
): Promise<ManagedCloudDumpRead> {
  const { host, vault } = dumpPlace(input.task);
  const { base, name, token, ask } = requests(tools, host);
  const at = `${base}/v2/${DUMP_REPOSITORY}`;
  const key = await keyOf(tools, vault).value();
  if (key !== undefined) tools.redactor.addLiteral(key, "dump-key");
  const bearer = await token("pull");
  const { status, text } = await ask(
    `The app's container registry ${name} didn't show the database's copy`,
    "GET",
    `${at}/manifests/${encodeURIComponent(input.file)}`,
    bearer,
    [200, 404],
  );
  if (key === undefined || status === 404) {
    throw new AzureProviderError(
      "PHASE_PRECONDITION",
      "The database's copy is no longer at Azure.",
      { hint: "Run this command again: it makes a new copy." },
    );
  }
  let digest: unknown;
  try {
    digest = (JSON.parse(text) as { layers?: { digest?: unknown }[] }).layers?.[0]?.digest;
  } catch {
    digest = undefined;
  }
  if (typeof digest !== "string" || !DIGEST.test(digest)) {
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      `The app's container registry ${name} didn't say where the database's copy is.`,
      { hint: "Run this command again: it makes a new copy." },
    );
  }
  return {
    url: `${at}/blobs/${digest}`,
    headers: { authorization: `Bearer ${bearer}` },
    sealed: { name: input.file, key },
  };
}

/** The connector's `deleteDump`. */
export async function deleteAzureDump(
  tools: DumpTools,
  input: ManagedCloudDumpPlace,
): Promise<void> {
  const { host, vault } = dumpPlace(input.task);
  const { base, name, token, ask } = requests(tools, host);
  const key = keyOf(tools, vault);
  const left: { why: string; command: string }[] = [];
  const why = (error: unknown) => (error instanceof Error ? error.message : String(error));
  // The key first: without it nobody reads what is left.
  await key.disable().catch((error: unknown) => {
    left.push({
      why: why(error),
      command: `az keyvault secret set-attributes --vault-name ${key.vault} --name ${DUMP_SECRET} --enabled false`,
    });
  });
  try {
    await ask(
      `The app's container registry ${name} didn't delete the database's copy`,
      "DELETE",
      `${base}/acr/v1/${DUMP_REPOSITORY}`,
      await token("delete,metadata_read"),
      [200, 202, 404],
    );
  } catch (error) {
    left.push({
      why: why(error),
      command: `az acr repository delete --name ${name} --repository ${DUMP_REPOSITORY} --yes`,
    });
  }
  if (left.length === 0) return;
  throw new AzureProviderError("COMMAND_FAILED", left.map((one) => one.why).join(" "), {
    hint: `Remove what is left yourself with ${left.map(({ command }) => `\`${command}\``).join(" and ")}.`,
  });
}

/** The connector's `startDumpUpload`. */
export async function startAzureDumpUpload(
  tools: DumpTools,
  input: ManagedCloudDumpPlace & { readonly bytes: number },
): Promise<ManagedCloudDumpUpload> {
  const { bytes, file, task } = input;
  const { host, vault } = dumpPlace(task);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(file)) {
    throw new AzureProviderError("INVALID_INPUT", "A dump's file has no valid name.");
  }
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MOST_DUMP_BYTES) {
    throw new AzureProviderError(
      "PHASE_PRECONDITION",
      `The dump of the database has ${(bytes / 1024 ** 3).toFixed(1)} GB, and OpsCrew can bring one of at most ${MOST_DUMP_BYTES / 1024 ** 3} GB to Azure: the data task there has no larger disk. Nothing was sent.`,
      {
        hint: "Delete what the app no longer needs from its database, or move the app to a server, AWS or Google Cloud instead.",
      },
    );
  }
  const { base, name, token, ask } = requests(tools, host);
  const key = randomBytes(32).toString("base64");
  tools.redactor.addLiteral(key, "dump-key");
  const at = `${base}/v2/${DUMP_REPOSITORY}`;
  let sent: string | undefined;
  return {
    parts: [],
    sealed: {
      registry: base,
      repository: DUMP_REPOSITORY,
      name: file,
      key,
      token: () => token("pull,push"),
    },
    async finish([digest]) {
      if (digest === undefined || !DIGEST.test(digest)) {
        throw new AzureProviderError(
          "PROVIDER_ERROR",
          "The old server didn't say what it sent to the app's container registry.",
          { hint: "Run this command again: it sends the copy again." },
        );
      }
      sent = digest;
      await keyOf(tools, vault).put(key);
      const what = `The app's container registry ${name} didn't take the database's copy`;
      const bearer = await token("pull,push");
      // Without a manifest the registry forgets the blob, and nothing deletes it by a name.
      const begun = await ask(what, "POST", `${at}/blobs/uploads/`, bearer, [202]);
      const config = new URL(begun.headers.get("location") ?? "", base);
      if (config.origin !== base) {
        throw new AzureProviderError("PROVIDER_ERROR", `${what}: it named another address.`);
      }
      config.searchParams.set("digest", digestOf(EMPTY));
      await ask(what, "PUT", config.href, bearer, [201], {
        type: "application/octet-stream",
        text: EMPTY,
      });
      const manifest = {
        schemaVersion: 2,
        mediaType: MANIFEST,
        config: {
          mediaType: "application/vnd.oci.empty.v1+json",
          digest: digestOf(EMPTY),
          size: EMPTY.length,
        },
        layers: [{ mediaType: "application/octet-stream", digest, size: bytes + SEAL_BYTES }],
      };
      await ask(what, "PUT", `${at}/manifests/${file}`, bearer, [201], {
        type: MANIFEST,
        text: JSON.stringify(manifest),
      });
    },
    async cancel() {
      if (sent !== undefined) {
        const what = `The app's container registry ${name} didn't delete the database's copy`;
        // Deleting the repository misses a blob that no manifest names.
        await token("delete,pull")
          .then((bearer) => ask(what, "DELETE", `${at}/blobs/${sent}`, bearer, [200, 202, 404]))
          .catch(() => undefined);
      }
      await deleteAzureDump(tools, input);
    },
  };
}
