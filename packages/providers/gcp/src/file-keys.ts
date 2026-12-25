/**
 * The keys of the account that an app's S3 client reaches its bucket with (feature 109, plan.md
 * decision 6), over the JSON API. Google shows a key's secret once, in the answer that made it: it
 * goes from there to the caller alone, and no error here shows that answer.
 * https://docs.cloud.google.com/storage/docs/json_api/v1/projects/hmacKeys
 */
import type { ManagedCloudConnectorDeps, ManagedCloudFileKeys } from "@opscrew/contracts";
import { GcpProviderError } from "./connector";

const KEYS = "https://storage.googleapis.com/storage/v1/projects/{projectId}/hmacKeys";
const MAX_PAGES = 5;
/** An account that was just made isn't known everywhere yet: about two minutes in all. */
const TRIES = 13;
const WAIT_MS = 10_000;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly projectId?: string;
}

interface Tools {
  readonly fetch: (
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: unknown,
  ) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, permission?: string) => Error;
  readonly deps: Pick<ManagedCloudConnectorDeps, "redactor">;
  readonly sleep: (ms: number) => Promise<void>;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const succeeded = ({ status }: Answer) => status >= 200 && status < 300;

/** The connector's `fileKeys`. `stored` reads the id of the key the app has. */
export function gcpFileKeys(
  tools: Tools,
  { account, stored }: { account: string; stored: () => Promise<string | undefined> },
): ManagedCloudFileKeys {
  const { fetch, refused, deps, sleep } = tools;
  const one = (id: string) => `${KEYS}/${encodeURIComponent(id)}`;
  return {
    stored,

    async list() {
      const items: unknown[] = [];
      let page = "";
      for (let read = 0; read < MAX_PAGES; read++) {
        const query = new URLSearchParams({
          serviceAccountEmail: account,
          ...(page === "" ? {} : { pageToken: page }),
        });
        const answer = await fetch("GET", `${KEYS}?${query}`);
        if (!succeeded(answer)) {
          throw refused(
            `Google Cloud didn't list the storage keys of ${account}`,
            answer,
            "storage.hmacKeys.list",
          );
        }
        const body = recordOf(answer.json);
        if (Array.isArray(body.items)) items.push(...body.items);
        page = typeof body.nextPageToken === "string" ? body.nextPageToken : "";
        if (page === "") break;
      }
      return items
        .map(recordOf)
        .flatMap(({ accessId, timeCreated, state }) =>
          typeof accessId !== "string" || state === "DELETED"
            ? []
            : [{ id: accessId, createdAt: String(timeCreated ?? ""), active: state === "ACTIVE" }],
        );
    },

    async make() {
      const query = new URLSearchParams({ serviceAccountEmail: account });
      const ask = () => fetch("POST", `${KEYS}?${query}`);
      let answer = await ask();
      for (let tried = 1; answer.status === 404 && tried < TRIES; tried++) {
        await sleep(WAIT_MS);
        answer = await ask();
      }
      const { secret, metadata } = recordOf(answer.json);
      if (typeof secret === "string" && secret !== "") {
        deps.redactor.addLiteral(secret, "storage-key");
      }
      const id = recordOf(metadata).accessId;
      if (
        succeeded(answer) &&
        typeof secret === "string" &&
        secret !== "" &&
        typeof id === "string"
      ) {
        return { id, secret };
      }
      if (!succeeded(answer) && /restrictAuthTypes/i.test(answer.text)) {
        throw new GcpProviderError(
          "PHASE_PRECONDITION",
          `Your Google Cloud organisation forbids keys for storage (the policy constraints/storage.restrictAuthTypes), so OpsCrew can't make the one that the app's S3 client signs in to its bucket with.`,
          {
            hint: "Ask an administrator of the organisation to allow service accounts' HMAC keys in this project. Or change the app to Google's own storage client, which needs no key, and run `opscrew design --set storage.s3Key=false`. Or keep the storage the app uses now: answer keepExternalServices.s3: true in `opscrew interview`, then design again.",
          },
        );
      }
      const what = `Google Cloud didn't make a key for the app's bucket (${account})`;
      throw refused(
        what,
        // A success without what a key has may still hold its secret.
        succeeded(answer) ? { ...answer, text: "its answer isn't shown" } : answer,
        "storage.hmacKeys.create",
      );
    },

    async remove(id) {
      const failed = (answer: Answer, permission: string) =>
        refused(`Google Cloud didn't delete the storage key ${id}`, answer, permission);
      // Google deletes only a key that is turned off.
      const off = await fetch("PUT", one(id), { state: "INACTIVE" });
      if (off.status === 404) return;
      // A key that is off already may be refused here, and deleted all the same.
      if (!succeeded(off) && off.status !== 400) throw failed(off, "storage.hmacKeys.update");
      const gone = await fetch("DELETE", one(id));
      if (!succeeded(gone) && gone.status !== 404) throw failed(gone, "storage.hmacKeys.delete");
    },
  };
}
