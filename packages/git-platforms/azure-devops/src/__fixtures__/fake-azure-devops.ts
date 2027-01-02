import type { FetchLike } from "@opscrew/contracts";

/** One request the fake saw, its body parsed when it is JSON. */
export interface FakeAzureCall {
  method: string;
  url: string;
  /** Path after the organisation (or collection) base, without the query. */
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

/** A reply that replaces the fake's own for one matching request. */
export interface FakeAzureReply {
  status?: number;
  body?: unknown;
  text?: string;
}

interface Variable {
  value?: string | null;
  isSecret?: boolean;
}

interface Group {
  id: number;
  name: string;
  description?: string;
  type: string;
  variables: Record<string, Variable>;
  variableGroupProjectReferences?: unknown;
}

interface Permission {
  allPipelines?: { authorized: boolean };
  pipelines: { id: number; authorized: boolean }[];
}

interface Build {
  id: number;
  status: string;
  result?: string;
  sourceBranch: string;
  sourceVersion: string;
  queueTime: string;
  definition: { id: number };
  templateParameters?: Record<string, string>;
  /** What ran; one job that succeeded when left out. */
  records?: { type: string; result?: string }[];
}

interface Repo {
  id: string;
  name: string;
  defaultBranch?: string;
  webUrl: string;
  project: { id: string; name: string; visibility?: string };
}

/** What the fake holds; tests read and seed it directly. */
export interface FakeAzureState {
  user: { providerDisplayName: string; id: string };
  repo: Repo;
  /** The project's other repositories, beside `repo`. */
  otherRepos: Repo[];
  settings: { enforceSettableVar: boolean };
  /** Secret values as stored, which a GET never returns. */
  groups: Group[];
  secureFiles: { id: string; name: string; properties?: Record<string, string>; content: string }[];
  environments: { id: number; name: string; description?: string }[];
  pipelines: {
    id: number;
    name: string;
    folder: string;
    configuration: unknown;
    /** Saved on the pipeline itself, beside its file. */
    variables?: Record<string, { value: string }>;
    variableGroups?: { id: number; name: string }[];
  }[];
  /** The project's queues, one per agent pool it may use. */
  queues: { id: number; name: string }[];
  permissions: Map<string, Permission>;
  checks: {
    id: number;
    type: unknown;
    settings: unknown;
    isDisabled?: boolean;
    resource: { type: string; id: string };
  }[];
  builds: Build[];
  pullRequests: {
    pullRequestId: number;
    title: string;
    description?: string;
    sourceRefName: string;
    targetRefName: string;
    status: string;
  }[];
}

/**
 * An in-memory Azure DevOps REST API for one organisation (or collection) and project, keyed by
 * method and path. It hides secret values on reads and, as plan D16 assumes, keeps a secret whose
 * value an update leaves out.
 */
export function fakeAzureDevOps(options: { base: string; project: string }) {
  const calls: FakeAzureCall[] = [];
  const overrides = new Map<string, FakeAzureReply[]>();
  let nextId = 100;
  const state: FakeAzureState = {
    user: { providerDisplayName: "Ada Lovelace", id: "user-1" },
    repo: {
      id: "repo-guid",
      name: "web",
      defaultBranch: "refs/heads/main",
      webUrl: `${options.base}/${encodeURIComponent(options.project)}/_git/web`,
      project: { id: "project-guid", name: options.project, visibility: "private" },
    },
    otherRepos: [],
    settings: { enforceSettableVar: false },
    groups: [],
    secureFiles: [],
    environments: [],
    pipelines: [],
    queues: [],
    permissions: new Map(),
    checks: [],
    builds: [],
    pullRequests: [],
  };

  const list = (value: unknown[]) => ({ count: value.length, value });
  /** A pipeline's process as the Build API gives it: 1 is a classic pipeline, 2 one with a file. */
  const processOf = (x: { configuration: unknown }) => {
    const { type, path } = x.configuration as { type?: string; path?: string };
    return type === "designerJson" ? { type: 1 } : { type: 2, yamlFilename: path ?? "" };
  };
  const hide = (group: Group) => ({
    ...group,
    variables: Object.fromEntries(
      Object.entries(group.variables).map(([name, v]) => [
        name,
        v.isSecret ? { isSecret: true, value: null } : v,
      ]),
    ),
  });
  const web = (b: Build) => ({
    ...b,
    _links: { web: { href: `${options.base}/_build/results?buildId=${b.id}` } },
  });

  function route(method: string, path: string, q: URLSearchParams, body: unknown): FakeAzureReply {
    const project = `/${encodeURIComponent(options.project)}/_apis`;
    const org = "/_apis";
    const p = path.startsWith(project) ? path.slice(project.length) : undefined;
    const o = p === undefined && path.startsWith(org) ? path.slice(org.length) : undefined;
    const b = body as Record<string, unknown>;
    let m: RegExpExecArray | null;

    if (o === "/connectionData" && method === "GET") {
      return { body: { authenticatedUser: state.user, authorizedUser: state.user } };
    }
    // Azure DevOps refuses a variable group without variables.
    const noVariables =
      Object.keys((b?.variables ?? {}) as object).length === 0
        ? { status: 400, body: { message: "A variable group needs at least one variable." } }
        : undefined;
    if (o === "/distributedtask/variablegroups" && method === "POST") {
      if (noVariables) return noVariables;
      const group = { ...(b as unknown as Group), id: nextId++ };
      state.groups.push(structuredClone(group));
      return { body: hide(group) };
    }
    if (o !== undefined && (m = /^\/distributedtask\/variablegroups\/(\d+)$/.exec(o))) {
      const group = state.groups.find((g) => g.id === Number(m?.[1]));
      if (!group) return { status: 404, body: { message: "Variable group not found." } };
      if (method === "PUT") {
        if (noVariables) return noVariables;
        const sent = (b.variables ?? {}) as Record<string, Variable>;
        const variables: Record<string, Variable> = {};
        for (const [name, v] of Object.entries(sent)) {
          const old = group.variables[name];
          const empty = v.value === undefined || v.value === null || v.value === "";
          variables[name] = v.isSecret && empty && old?.isSecret ? { ...old } : { ...v };
        }
        Object.assign(group, b, { id: group.id, variables });
        return { body: hide(group) };
      }
    }
    if (p === undefined) return { status: 404, body: { message: `No route ${method} ${path}` } };

    if ((m = /^\/git\/repositories\/([^/]+)$/.exec(p)) && method === "GET") {
      const name = decodeURIComponent(m[1] as string);
      // By name or by id, as Azure DevOps reads either.
      const repo = [state.repo, ...state.otherRepos].find((r) => r.name === name || r.id === name);
      return repo ? { body: repo } : { status: 404 };
    }
    if ((m = /^\/git\/repositories\/([^/]+)\/pullrequests$/.exec(p))) {
      if (method === "GET") {
        const found = state.pullRequests.filter(
          (pr) =>
            pr.status === q.get("searchCriteria.status") &&
            pr.sourceRefName === q.get("searchCriteria.sourceRefName") &&
            (q.get("searchCriteria.targetRefName") === null ||
              pr.targetRefName === q.get("searchCriteria.targetRefName")),
        );
        // A list has only the start of a description.
        const shown = ({ description, ...pr }: (typeof found)[number]) => ({
          ...pr,
          ...(description ? { description: description.slice(0, 400) } : {}),
          repository: state.repo,
        });
        return { body: list(found.map(shown)) };
      }
      if (method === "POST") {
        const pr = {
          pullRequestId: nextId++,
          title: String(b.title),
          description: String(b.description),
          sourceRefName: String(b.sourceRefName),
          targetRefName: String(b.targetRefName),
          status: "active",
        };
        state.pullRequests.push(pr);
        return { status: 201, body: { ...pr, repository: state.repo } };
      }
    }
    if ((m = /^\/git\/repositories\/([^/]+)\/pullrequests\/(\d+)$/.exec(p))) {
      const pr = state.pullRequests.find((x) => x.pullRequestId === Number(m?.[2]));
      if (!pr) return { status: 404 };
      if (method === "GET") return { body: { ...pr, repository: state.repo } };
      Object.assign(pr, { title: b.title, description: b.description });
      return { body: { ...pr, repository: state.repo } };
    }
    if (p === "/build/generalsettings") {
      if (method === "PATCH") Object.assign(state.settings, b);
      return { body: { ...state.settings } };
    }
    if (p === "/distributedtask/variablegroups" && method === "GET") {
      const name = q.get("groupName");
      return { body: list(state.groups.filter((g) => g.name === name).map(hide)) };
    }
    if (p === "/distributedtask/securefiles") {
      if (method === "GET") {
        const pattern = q.get("namePattern");
        const files = state.secureFiles.filter((f) => pattern === null || f.name === pattern);
        return { body: list(files.map(({ content: _, ...f }) => f)) };
      }
      if (method === "POST") {
        const file = { id: `file-${nextId++}`, name: q.get("name") ?? "", content: String(body) };
        state.secureFiles.push(file);
        return { body: { id: file.id, name: file.name } };
      }
    }
    if ((m = /^\/distributedtask\/securefiles\/([^/]+)$/.exec(p))) {
      const at = state.secureFiles.findIndex((f) => f.id === m?.[1]);
      if (at < 0) return { status: 404 };
      const file = state.secureFiles[at] as FakeAzureState["secureFiles"][number];
      if (method === "DELETE") {
        state.secureFiles.splice(at, 1);
        state.checks = state.checks.filter(
          ({ resource }) => resource.type !== "securefile" || resource.id !== String(file.id),
        );
        return { status: 204 };
      }
      if (method === "PATCH") {
        file.properties = { ...(b.properties as Record<string, string>) };
        file.name = String(b.name);
        const { content: _, ...shown } = file;
        return { body: shown };
      }
    }
    if (p === "/pipelines/environments") {
      if (method === "GET") {
        const name = q.get("name");
        return { body: list(state.environments.filter((e) => name === null || e.name === name)) };
      }
      if (method === "POST") {
        const env = { id: nextId++, name: String(b.name), description: String(b.description) };
        state.environments.push(env);
        return { body: env };
      }
    }
    if ((m = /^\/pipelines\/environments\/(\d+)$/.exec(p)) && method === "DELETE") {
      state.environments = state.environments.filter((e) => e.id !== Number(m?.[1]));
      return { status: 204 };
    }
    if (p === "/build/definitions" && method === "GET") {
      const repoOf = (x: { configuration: unknown }) =>
        (x.configuration as { repository?: { id?: string } }).repository?.id;
      const repositoryId = q.get("repositoryId");
      // Azure Repos Git is "TfsGit" in the Build API; another type matches none of these.
      const type = q.get("repositoryType");
      const found = state.pipelines.filter(
        (x) =>
          x.name.toLowerCase() === q.get("name")?.toLowerCase() &&
          x.folder === q.get("path") &&
          (repositoryId === null || repoOf(x) === repositoryId) &&
          (type === null || type === "TfsGit"),
      );
      // References only: what a pipeline runs is read by its id.
      return { body: list(found.map((x) => ({ id: x.id, name: x.name, path: x.folder }))) };
    }
    if ((m = /^\/build\/definitions\/(\d+)$/.exec(p)) && method === "GET") {
      const found = state.pipelines.find((x) => x.id === Number(m?.[1]));
      if (!found) return { status: 404, body: { message: "Definition not found." } };
      const { repository } = found.configuration as { repository?: { id?: string } };
      return {
        body: {
          id: found.id,
          name: found.name,
          path: found.folder,
          repository: { id: repository?.id ?? "", type: "TfsGit" },
          process: processOf(found),
          // Left out when there are none.
          ...(found.variables === undefined ? {} : { variables: found.variables }),
          ...(found.variableGroups === undefined ? {} : { variableGroups: found.variableGroups }),
        },
      };
    }
    if (p === "/distributedtask/queues" && method === "GET") {
      const names = (q.get("queueNames") ?? "").split(",");
      return { body: list(state.queues.filter((x) => names.includes(x.name))) };
    }
    if (p === "/pipelines" && method === "POST") {
      // A pipeline's name is unique within its folder.
      if (state.pipelines.some((x) => x.name === b.name && x.folder === b.folder)) {
        return { status: 409, body: { message: "A pipeline with this name already exists." } };
      }
      const pipeline = {
        id: nextId++,
        name: String(b.name),
        folder: String(b.folder),
        configuration: b.configuration,
      };
      state.pipelines.push(pipeline);
      return { body: pipeline };
    }
    if ((m = /^\/pipelines\/(\d+)\/runs$/.exec(p)) && method === "POST") {
      const resources = b.resources as { repositories: { self: { refName: string } } };
      const build: Build = {
        id: nextId++,
        status: "notStarted",
        sourceBranch: resources.repositories.self.refName,
        sourceVersion: "abc123",
        queueTime: "2026-12-02T10:00:00Z",
        definition: { id: Number(m[1]) },
        templateParameters: b.templateParameters as Record<string, string>,
      };
      state.builds.push(build);
      return {
        body: {
          id: build.id,
          state: "inProgress",
          createdDate: build.queueTime,
          templateParameters: build.templateParameters,
          resources: b.resources,
          _links: { web: { href: `${options.base}/_build/results?buildId=${build.id}` } },
        },
      };
    }
    if ((m = /^\/pipelines\/pipelinepermissions\/([a-z]+)\/([^/]+)$/.exec(p))) {
      const key = `${m[1]}/${m[2]}`;
      const current = state.permissions.get(key) ?? { pipelines: [] };
      if (method === "PATCH") {
        const sent = b as unknown as Permission;
        const pipelines = [...current.pipelines];
        for (const s of sent.pipelines ?? []) {
          const at = pipelines.findIndex((x) => x.id === s.id);
          if (at >= 0) pipelines[at] = { id: s.id, authorized: s.authorized };
          else pipelines.push({ id: s.id, authorized: s.authorized });
        }
        const next: Permission = {
          allPipelines: sent.allPipelines ?? current.allPipelines ?? { authorized: false },
          pipelines,
        };
        state.permissions.set(key, next);
        return { body: { resource: { type: m[1], id: m[2] }, ...next } };
      }
      return { body: { resource: { type: m[1], id: m[2] }, ...current } };
    }
    if (p === "/pipelines/checks/configurations") {
      if (method === "GET") {
        const found = state.checks.filter(
          (c) => c.resource.type === q.get("resourceType") && c.resource.id === q.get("resourceId"),
        );
        return { body: list(found) };
      }
      if (method === "POST") {
        const check = { ...(b as unknown as FakeAzureState["checks"][number]), id: nextId++ };
        state.checks.push(check);
        return { body: check };
      }
    }
    if ((m = /^\/pipelines\/checks\/configurations\/(\d+)$/.exec(p)) && method === "DELETE") {
      const at = state.checks.findIndex((c) => c.id === Number(m?.[1]));
      if (at < 0) return { status: 404 };
      state.checks.splice(at, 1);
      return { status: 204 };
    }
    if (p === "/build/builds" && method === "GET") {
      const definitions = q.get("definitions");
      const branch = q.get("branchName");
      const top = Number(q.get("$top") ?? "1000");
      const found = state.builds
        .filter((x) => definitions === null || String(x.definition.id) === definitions)
        .filter((x) => branch === null || x.sourceBranch === branch)
        .slice(0, top);
      return { body: list(found.map(web)) };
    }
    if ((m = /^\/build\/builds\/(\d+)\/timeline$/.exec(p)) && method === "GET") {
      const build = state.builds.find((x) => x.id === Number(m?.[1]));
      if (!build) return { status: 404, body: { message: "Build not found." } };
      return { body: { records: build.records ?? [{ type: "Job", result: "succeeded" }] } };
    }
    if ((m = /^\/build\/builds\/(\d+)$/.exec(p)) && method === "GET") {
      const build = state.builds.find((x) => x.id === Number(m?.[1]));
      return build ? { body: web(build) } : { status: 404, body: { message: "Build not found." } };
    }
    return { status: 404, body: { message: `No route ${method} ${path}` } };
  }

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const full = `${url.origin}${url.pathname}`;
    const path = full.startsWith(options.base) ? full.slice(options.base.length) : url.pathname;
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const headers = { ...(init?.headers as Record<string, string> | undefined) };
    let body: unknown = raw;
    if (raw !== undefined && headers["Content-Type"] === "application/json") body = JSON.parse(raw);
    calls.push({ method, url: String(input), path, query: url.searchParams, headers, body });
    const key = [...overrides.keys()].find((k) => `${method} ${path}`.startsWith(k));
    const queued = key === undefined ? undefined : overrides.get(key);
    const reply = queued?.shift() ?? route(method, path, url.searchParams, body);
    if (queued?.length === 0 && key !== undefined) overrides.delete(key);
    const status = reply.status ?? 200;
    const text = reply.text ?? (reply.body === undefined ? null : JSON.stringify(reply.body));
    return new Response(status === 204 ? null : text, {
      status,
      headers: { "content-type": reply.text === undefined ? "application/json" : "text/html" },
    });
  };

  return {
    fetch,
    calls,
    state,
    /** Answers the next requests starting with `"<METHOD> <path>"` with `replies`, in order. */
    reply(key: string, ...replies: FakeAzureReply[]) {
      overrides.set(key, [...(overrides.get(key) ?? []), ...replies]);
    },
  };
}
