/**
 * The data task's own Key Vault: a secret is in it for one run, and turned off after it. OpsCrew
 * doesn't delete it: the vault keeps a deleted secret, and its name, for a week.
 */
import { AzureProviderError } from "./connector";

const VAULT = /^https:\/\/[a-z0-9-]+\.vault\.azure\.net\/?$/i;

/** True for the address of a Key Vault, which alone gets a vault's token. */
export const isVault = (value: unknown): value is string =>
  typeof value === "string" && VAULT.test(value);

export interface TaskVaultTools {
  /** A call to a service with a token of its own. */
  readonly call: (
    scope: string,
    method: "GET" | "PUT" | "PATCH" | "POST",
    url: string,
    payload?: unknown,
  ) => Promise<{ readonly status: number; readonly json?: unknown; readonly text: string }>;
  readonly vaultRoleHint: (vault: string) => string;
  readonly redact: (text: string) => string;
  readonly apiVersion: string;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The secret `secret` of the vault at `address`; `what` it holds, for messages. */
export function taskSecret(tools: TaskVaultTools, address: string, secret: string, what: string) {
  const vault = new URL(address).hostname.split(".")[0] ?? "";
  const url = `${address.replace(/\/$/, "")}/secrets/${secret}`;

  async function ask(method: "GET" | "PUT" | "PATCH", at: string, payload?: unknown) {
    const answer = await tools.call(
      "https://vault.azure.net/.default",
      method,
      `${at}?api-version=${tools.apiVersion}`,
      payload,
    );
    if (answer.status >= 200 && answer.status < 300) return recordOf(answer.json);
    // No version of it was ever there.
    if (method === "GET" && answer.status === 404) return {};
    throw new AzureProviderError(
      "COMMAND_FAILED",
      `The data task's Key Vault ${vault} didn't take the change of ${what} (HTTP ${answer.status}): ${tools.redact(answer.text).slice(0, 200)}`,
      answer.status === 403 ? { hint: tools.vaultRoleHint(vault) } : {},
    );
  }

  /** The versions that are on. */
  async function versions(): Promise<{ id: string; created: number }[]> {
    const { value } = await ask("GET", `${url}/versions`);
    return (Array.isArray(value) ? value : []).flatMap((one: unknown) => {
      const { id, attributes } = recordOf(one);
      const { enabled, created } = recordOf(attributes);
      return typeof id !== "string" || enabled === false
        ? []
        : [{ id, created: Number(created ?? 0) }];
    });
  }

  const newest = async () => (await versions()).sort((a, b) => b.created - a.created)[0]?.id;

  return {
    vault,
    /** Keeps `value` and answers its version's address. */
    async put(value: string): Promise<string> {
      const { id } = await ask("PUT", url, { value });
      if (typeof id === "string" && id.toLowerCase().startsWith(`${url.toLowerCase()}/`)) return id;
      throw new AzureProviderError(
        "PROVIDER_ERROR",
        `The data task's Key Vault ${vault} didn't say where it keeps ${what}. Nothing was started.`,
      );
    },
    /** The address of the newest version that is on. */
    newest,
    /** What the newest version that is on holds. */
    async value(): Promise<string | undefined> {
      const id = await newest();
      if (id === undefined) return undefined;
      // Only this vault gets the token.
      const { value } = await ask(
        "GET",
        `${url}/${encodeURIComponent(id.split("/").at(-1) ?? "")}`,
      );
      return typeof value === "string" && value !== "" ? value : undefined;
    },
    /** Turns off every version, or the one at `only` alone. */
    async disable(only?: string): Promise<void> {
      for (const { id } of await versions()) {
        if (only !== undefined && id !== only) continue;
        // Only this vault gets the token.
        const version = id.split("/").at(-1) ?? "";
        await ask("PATCH", `${url}/${encodeURIComponent(version)}`, {
          attributes: { enabled: false },
        });
      }
    },
  };
}
