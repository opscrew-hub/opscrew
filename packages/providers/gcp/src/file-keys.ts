/**
 * The keys of the account that an app's S3 client reaches its bucket with (feature 109, plan.md
 * decision 6), over the JSON API. Google shows a key's secret once, in the answer that made it: it
 * goes from there to the caller alone, and no error here shows that answer.
 * https://docs.cloud.google.com/storage/docs/json_api/v1/projects/hmacKeys
 *
 * One run at a time changes them, on whichever computer: it has a label on the secret with the key's
 * id, which Secret Manager gives to one of two that ask at once (its etag).
 * https://docs.cloud.google.com/secret-manager/docs/etags
 */
import { randomBytes } from "node:crypto";
import type { ManagedCloudConnectorDeps, ManagedCloudFileKeys } from "@opscrew/contracts";
import { GcpProviderError } from "./connector";

const KEYS = "https://storage.googleapis.com/storage/v1/projects/{projectId}/hmacKeys";
const MAX_PAGES = 5;
/** An account that was just made isn't known everywhere yet: about two minutes in all. */
const TRIES = 13;
const WAIT_MS = 10_000;

/** The label of the run that has the keys: until when, in seconds, and which run. */
const RUN_LABEL = "opscrew_key_run";
/** Longer than a run needs to make a key, wait until Google knows it and store it. */
const LOCK_MS = 10 * 60_000;
/** Another change of the secret, such as a label of the user's own, may come in between. */
const LOCK_TRIES = 3;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly projectId?: string;
  readonly headers?: Headers;
}

interface Tools {
  readonly fetch: (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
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
  {
    account,
    secret,
    now,
    stored,
  }: {
    account: string;
    /** The address of the secret with the key's id. */
    secret: string;
    now: () => Date;
    stored: () => Promise<string | undefined>;
  },
): ManagedCloudFileKeys {
  const { fetch, refused, deps, sleep } = tools;
  const one = (id: string) => `${KEYS}/${encodeURIComponent(id)}`;

  /** The secret with who has the keys; the time is Google's, as two computers' may differ. */
  const readRun = async () => {
    const answer = await fetch("GET", secret);
    if (!succeeded(answer)) return { answer };
    const { etag, labels } = recordOf(answer.json);
    const at = Date.parse(answer.headers?.get("date") ?? "") || now().getTime();
    const run = recordOf(labels)[RUN_LABEL];
    const until = Number.parseInt(String(run ?? ""), 10) * 1000;
    const busyUntil = until > at ? new Date(until).toISOString() : undefined;
    return { answer, at, etag, labels: recordOf(labels), run, busyUntil };
  };
  const what = `the secret with the id of the key of the app's bucket (${secret.split("/").at(-1)})`;
  const setLabels = (etag: unknown, labels: Record<string, unknown>) =>
    fetch("PATCH", `${secret}?updateMask=labels`, { etag, labels });
  const changedMeanwhile = ({ status, text }: Answer) =>
    status === 409 || status === 412 || (status === 400 && /etag|FAILED_PRECONDITION/i.test(text));

  return {
    stored,

    async busyUntil() {
      const { answer, busyUntil } = await readRun();
      if (succeeded(answer) || answer.status === 404) return busyUntil;
      throw refused(`Secret Manager didn't show ${what}`, answer, "secretmanager.secrets.get");
    },

    async lock() {
      let until = "";
      for (let tried = 0; tried < LOCK_TRIES; tried++) {
        const { answer, at = 0, etag, labels, busyUntil } = await readRun();
        if (!succeeded(answer)) {
          throw refused(`Secret Manager didn't show ${what}`, answer, "secretmanager.secrets.get");
        }
        if (busyUntil !== undefined) return { busyUntil };
        until = new Date(at + LOCK_MS).toISOString();
        const mine = `${Math.floor((at + LOCK_MS) / 1000)}-${randomBytes(6).toString("hex")}`;
        const set = await setLabels(etag, { ...labels, [RUN_LABEL]: mine });
        if (succeeded(set)) {
          return {
            async release() {
              const { run, etag: latest, labels: all } = await readRun();
              if (run !== mine) return;
              const { [RUN_LABEL]: _mine, ...others } = all ?? {};
              await setLabels(latest, others);
            },
          };
        }
        if (!changedMeanwhile(set)) {
          throw refused(`Secret Manager didn't label ${what}`, set, "secretmanager.secrets.update");
        }
      }
      return { busyUntil: until };
    },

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
