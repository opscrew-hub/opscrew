/**
 * Whether a registry takes a login that pushes and pulls an image, asked as Docker asks it
 * (https://distribution.github.io/distribution/spec/auth/token/): the registry names where to get
 * a token, and that token then starts an upload, cancelled at once, and looks for the image.
 * Nothing is pushed.
 */
import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError, type Redactor } from "@opscrew/core";
import { z } from "zod";

/** The login to check, and the image (`host/path`, no tag) it has to push and pull. */
export interface RegistryLogin {
  image: string;
  user: string;
  token: string;
}

const TokenReplySchema = z.looseObject({
  token: z.string().min(1).optional(),
  access_token: z.string().min(1).optional(),
});

const ANSWER_MS = 30_000;

/** The registry's API address and the image's name there; Docker Hub's API has its own. */
function addressOf(image: string): { api: string; name: string } {
  const slash = image.indexOf("/");
  const host = image.slice(0, slash);
  const api = ["docker.io", "index.docker.io"].includes(host) ? "registry-1.docker.io" : host;
  return { api: `https://${api}`, name: image.slice(slash + 1) };
}

/** One `key="value"` of a `WWW-Authenticate` header. */
const parameter = (header: string, key: string) =>
  new RegExp(`(?:^|[\\s,])${key}="([^"]*)"`, "i").exec(header)?.[1];

/**
 * @throws OpsCrewError `CREDENTIALS_INVALID` when the registry refuses the login, or its push or
 * pull; `PROVIDER_ERROR` when it can't be asked. Neither says what was left unchanged.
 */
export async function checkRegistryLogin(
  deps: { fetch: FetchLike; redactor: Pick<Redactor, "addLiteral" | "redact"> },
  { image, user, token }: RegistryLogin,
): Promise<void> {
  const { api, name } = addressOf(image);
  const host = new URL(api).host;
  const ask = async (url: string, init: { method?: string; auth?: string }) => {
    try {
      return await deps.fetch(url, {
        method: init.method ?? "GET",
        headers: {
          Accept:
            "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json, application/json",
          ...(init.auth === undefined ? {} : { Authorization: init.auth }),
        },
        // A login never follows a redirect to another host.
        redirect: "manual",
        signal: AbortSignal.timeout(ANSWER_MS),
      });
    } catch {
      throw unreachable("it didn't answer");
    }
  };
  const unreachable = (why: string) =>
    new OpsCrewError("PROVIDER_ERROR", `OpsCrew can't check the login at ${host}: ${why}.`);
  const refused = (what: string) =>
    new OpsCrewError("CREDENTIALS_INVALID", `The registry ${host} ${what}.`);
  const denied = (status: number) => status === 401 || status === 403;

  const basic = `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
  const challenge = await ask(`${api}/v2/`, {});
  const header = challenge.headers.get("www-authenticate") ?? "";
  let auth = basic;
  if (/^bearer\s/i.test(header)) {
    const realm = URL.parse(parameter(header, "realm") ?? "");
    if (realm?.protocol !== "https:") throw unreachable("it names no https address for its tokens");
    const service = parameter(header, "service");
    if (service !== undefined) realm.searchParams.set("service", service);
    realm.searchParams.set("scope", `repository:${name}:pull,push`);
    const reply = await ask(realm.href, { auth: basic });
    if (denied(reply.status)) throw refused("refused the new login");
    const body = TokenReplySchema.safeParse(await reply.json().catch(() => undefined)).data;
    const bearer = body?.token ?? body?.access_token;
    if (!reply.ok || bearer === undefined) {
      throw unreachable(`its token service answered ${reply.status}`);
    }
    deps.redactor.addLiteral(bearer, "registry-session");
    auth = `Bearer ${bearer}`;
  } else if (challenge.status !== 401 && !challenge.ok) {
    throw unreachable(`it answered ${challenge.status}`);
  }

  const upload = await ask(`${api}/v2/${name}/blobs/uploads/`, { method: "POST", auth });
  if (denied(upload.status)) throw refused(`doesn't let the new login push ${image}`);
  if (upload.status !== 202) throw unreachable(`a push of ${image} got ${upload.status}`);
  const location = URL.parse(upload.headers.get("location") ?? "", api);
  // Left open, a registry drops it by itself.
  if (location?.host === host) {
    await ask(location.href, { method: "DELETE", auth }).catch(() => undefined);
  }
  // 404: no image there yet.
  const pull = await ask(`${api}/v2/${name}/manifests/latest`, { method: "HEAD", auth });
  if (denied(pull.status)) throw refused(`doesn't let the new login pull ${image}`);
  if (!pull.ok && pull.status !== 404) throw unreachable(`a pull of ${image} got ${pull.status}`);
}
