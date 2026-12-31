/**
 * A real Portainer CE on the manager of a real, throwaway Docker Swarm (`swarmNodes`), set up
 * through its API as its user would: the administrator, its Swarm as the environment, and an access
 * token. The app's repository on GitHub is a bare one here, served by Git's own HTTP server, so
 * Portainer clones the deploy branch as it does from GitHub; only its address is swapped on the way
 * to Portainer and back. Needs Docker on Linux. Tests only.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { basename, dirname } from "node:path";
import {
  inspectCertificate,
  type PinnedRequest,
  type PortainerClientDeps,
  type PortainerEndpoint,
  pinnedRequest,
  portainerClient,
} from "@opscrew/connector-portainer";
import { IMAGES } from "@opscrew/iac-templates";
import { waitFor } from "../../addons/__fixtures__/swarm-world";
import type { SwarmNodes } from "../../provision/__fixtures__/swarm-nodes";

const NAME = "portainer";
const AGENTS = "agents";
/** Portainer's agent, in the version of the pinned Portainer. */
const AGENT_IMAGE =
  "portainer/agent:2.45.6@sha256:ad0da6eb9c15136cbb31b4da6fd4cf0a28e47cdb37e2ed191f2be41af561c30d";

export interface RealPortainer {
  endpoint: PortainerEndpoint;
  environmentId: number;
  token: string;
  /** Serves the bare repository `bare` to who has `password`, as GitHub's for Portainer. */
  serveRepository(bare: string, password: string): Promise<void>;
  /** The client OpsCrew makes, whose requests name GitHub and reach the repository served here. */
  client(
    endpoint: PortainerEndpoint,
    token: string,
    deps: PortainerClientDeps,
  ): ReturnType<typeof portainerClient>;
  /** Calls the stack's webhook `id`, as the deploy job does. */
  webhook(id: string): Promise<void>;
  remove(): void;
}

export interface RealPortainerOptions {
  /**
   * Portainer reaches the Swarm through its agent, a global service on every node, as Portainer's
   * own stack file for a Swarm sets it up; otherwise it has the manager's Docker socket.
   */
  agents?: boolean;
}

/** Starts Portainer on the Swarm's manager and answers how to use it. */
export async function realPortainer(
  nodes: SwarmNodes,
  { agents = false }: RealPortainerOptions = {},
): Promise<RealPortainer> {
  const socket = "/var/run/docker.sock";
  if (agents) {
    const volumes = "/var/lib/docker/volumes";
    const bind = (path: string) => ["--mount", `type=bind,source=${path},target=${path}`];
    nodes.onManager("network", "create", "--driver", "overlay", AGENTS);
    nodes.onManager(
      ...["service", "create", "--quiet", "--name", "agent", "--network", AGENTS],
      ...["--mode", "global", ...bind(socket), ...bind(volumes), AGENT_IMAGE],
    );
    nodes.onManager(
      ...["service", "create", "--quiet", "--name", NAME, "--network", AGENTS],
      ...["--constraint", "node.role==manager"],
      ...["--publish", "mode=host,published=9443,target=9443", IMAGES.portainer.ref],
    );
  } else {
    nodes.onManager(
      ...["run", "--detach", "--name", NAME, "--publish", "9443:9443"],
      ...["--volume", `${socket}:${socket}`, IMAGES.portainer.ref],
    );
  }
  const format = `{{(index .NetworkSettings.Networks "${nodes.network}").IPAddress}} {{(index .NetworkSettings.Networks "${nodes.network}").Gateway}}`;
  const [address = "", gateway = ""] = spawnSync(
    "docker",
    ["inspect", "--format", format, nodes.managerName],
    { encoding: "utf8" },
  )
    .stdout.trim()
    .split(" ");
  const url = `https://${address}:9443`;
  const { fingerprint } = await waitFor("Portainer's certificate", () => inspectCertificate(url));
  const endpoint: PortainerEndpoint = { url, certFingerprint: fingerprint };
  const direct = pinnedRequest(endpoint);
  /** One setup call; only the status is ever reported. */
  const api = async (
    path: string,
    body?: Record<string, string>,
    headers: Record<string, string> = {},
    form = false,
  ): Promise<Record<string, unknown>> => {
    const boundary = `opscrew-${randomBytes(12).toString("hex")}`;
    const text = form
      ? `${Object.entries(body ?? {})
          .map(
            ([name, value]) =>
              `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          )
          .join("")}--${boundary}--\r\n`
      : JSON.stringify(body);
    const answer = await direct({
      method: body === undefined ? "GET" : "POST",
      path,
      headers: {
        Accept: "application/json",
        ...(body === undefined
          ? {}
          : {
              "Content-Type": form
                ? `multipart/form-data; boundary=${boundary}`
                : "application/json",
            }),
        ...headers,
      },
      timeoutMs: 60_000,
      ...(body === undefined ? {} : { body: text }),
    });
    if (answer.status < 200 || answer.status >= 300) {
      throw new Error(`Portainer refused ${path} (HTTP ${answer.status}).`);
    }
    return answer.body === "" ? {} : (JSON.parse(answer.body) as Record<string, unknown>);
  };
  await waitFor("Portainer's API", () => api("/api/system/status"));
  const said = spawnSync(
    "docker",
    ["exec", nodes.managerName, "sh", "-c", `docker ${agents ? "service logs --raw" : "logs"} ${NAME} 2>&1`],
    { encoding: "utf8" },
  ).stdout;
  const setup = /^\s*setup_token=([0-9a-f]{16,})\b/m.exec(said)?.[1];
  const password = randomBytes(24).toString("base64url");
  await api(
    "/api/users/admin/init",
    { Username: "admin", Password: password },
    setup === undefined ? {} : { "X-Setup-Token": setup },
  );
  const { jwt } = await api("/api/auth", { Username: "admin", Password: password });
  const session = { Authorization: `Bearer ${String(jwt)}` };
  const environment = await api(
    "/api/endpoints",
    agents
      ? {
          Name: "swarm",
          EndpointCreationType: "2",
          URL: "tcp://tasks.agent:9001",
          TLS: "true",
          TLSSkipVerify: "true",
          TLSSkipClientVerify: "true",
        }
      : { Name: "local", EndpointCreationType: "1" },
    session,
    true,
  );
  const made = await api("/api/users/1/tokens", { description: "opscrew", password }, session);

  let server: http.Server | undefined;
  let served = "";
  /** The repository's address on GitHub, as OpsCrew gives it. */
  let repository = "";
  const swapped: PinnedRequest = async (init) => {
    const named = /"RepositoryURL":"([^"]+)"/.exec(init.body ?? "")?.[1];
    if (named !== undefined) repository = named;
    const answer = await direct({
      ...init,
      ...(init.body === undefined || repository === ""
        ? {}
        : { body: init.body.replaceAll(repository, served) }),
    });
    return repository === ""
      ? answer
      : { ...answer, body: answer.body.replaceAll(served, repository) };
  };
  return {
    endpoint,
    environmentId: Number(environment.Id),
    token: String(made.rawAPIKey),
    async serveRepository(bare, given) {
      server = gitServer(dirname(bare), given);
      const listening = server;
      await new Promise<void>((resolve) => listening.listen(0, gateway, resolve));
      const at = listening.address();
      if (at === null || typeof at === "string") throw new Error("The Git server has no port.");
      served = `http://${gateway}:${at.port}/${basename(bare)}`;
    },
    client: (to, token, deps) => portainerClient(to, token, { ...deps, request: swapped }),
    async webhook(id) {
      const { status } = await direct({
        method: "POST",
        path: `/api/stacks/webhooks/${id}`,
        headers: {},
        timeoutMs: 5 * 60_000,
      });
      if (status !== 204) throw new Error(`Portainer refused the webhook (HTTP ${status}).`);
    },
    remove() {
      server?.closeAllConnections();
      server?.close();
    },
  };
}

/** Serves the bare repositories below `root` over HTTP with Git's own server, to `password` only. */
function gitServer(root: string, password: string): http.Server {
  return http.createServer((req, res) => {
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64");
    if (given.toString("utf8").split(":").slice(1).join(":") !== password) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://git");
    const git = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "opscrew",
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      },
    });
    req.pipe(git.stdin);
    const parts: Buffer[] = [];
    git.stdout.on("data", (part: Buffer) => parts.push(part));
    git.on("close", () => {
      const answer = Buffer.concat(parts);
      const split = answer.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(
        answer
          .subarray(0, split)
          .toString("latin1")
          .split("\r\n")
          .map((line) => [
            line.slice(0, line.indexOf(":")),
            line.slice(line.indexOf(":") + 1).trim(),
          ]),
      );
      const { Status: status = "200", ...rest } = headers;
      res.writeHead(Number.parseInt(status, 10), rest).end(answer.subarray(split + 4));
    });
  });
}
