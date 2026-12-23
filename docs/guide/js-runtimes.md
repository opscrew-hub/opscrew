# JavaScript runtimes: Node.js, Bun and Deno

**No runtime on this page is available yet.** OpsCrew takes a runtime only once its tests have
passed on amd64 and arm64, and that is still to come for all three. Until then design refuses
`jsRuntime`, proposes nothing, and builds your app as
[How OpsCrew builds your app's image](builders.md) describes. The rest of this page says what each
runtime does once a release takes it.

A plan without `jsRuntime` is built and served exactly as before, also after that.

## The runtimes

`app.build.jsRuntime` in `opscrew/plan.yaml` names the program that runs the app.

| `jsRuntime` | What runs the app | Apps |
|---|---|---|
| left out | what OpsCrew uses today: Node.js in OpsCrew's image, or Bun in Railpack's for a Bun project | any |
| `node` | [Node.js](https://nodejs.org/), in a hardened image | Express, Fastify, Hono, Koa, NestJS, Elysia with its Node.js adapter, Next.js, Nuxt, Astro, SvelteKit, Remix, React Router, RedwoodJS, or a server of your own |
| `bun` | [Bun](https://bun.sh/) | Elysia, Express, Fastify, Hono, Koa, NestJS, or a server of your own (`Bun.serve`) |
| `deno` | [Deno](https://deno.com/) | Fresh, Oak, Express, Fastify, Hono, Koa, NestJS, or a server of your own (`Deno.serve`) |

A static site has no server of its own, so none of these fits it. Next.js and the other frameworks
that render pages run on Node.js, also when Bun installs their packages.

This page is about server targets. A design for a managed cloud does not read these settings yet.

## Choosing a runtime

OpsCrew never switches the runtime by itself. Once a release takes the runtime your app is written
for, `npx opscrew design` proposes it, with the command and the lines `opscrew/plan.yaml` would
change. It proposes none when you chose another builder yourself or the repository has its own
Dockerfile.

```bash
npx opscrew design --set build.jsRuntime=bun
npx opscrew adapt       # writes the Dockerfile and .dockerignore in its pull request
npx opscrew provision   # updates the deploy
```

Design changes the builder to OpsCrew's Dockerfile when it has to, and lists what changed in the
plan. It refuses, and writes nothing, when:

- the runtime doesn't fit the app's framework, or the app is a static site;
- the code is written for another runtime (`Bun.serve` with `node`, say);
- you chose Railpack or Buildpacks yourself;
- it finds no file that starts the server. Name it in the start command, such as
  `bun src/index.ts` or `deno run main.ts`.

`jsRuntime` can come from `--set`, from `app.build` in [`opscrew/declared.yaml`](declared-app.md), or
from `app.build` in `opscrew/plan.yaml`; the first that sets it wins. With your own Dockerfile,
OpsCrew leaves both settings of this page out of the plan and says so: make the change in your
Dockerfile.

## What the three images have in common

- **A non-root user.** The app runs as user 10001, under [tini](https://github.com/krallin/tini),
  with no Linux capabilities. On a server with Docker Compose the container's root is read-only.
- **Your files belong to root.** The app writes only to `/tmp`, which is in memory, and to the
  folders a volume keeps.
- **`NODE_ENV=production`**, and `PORT` with the app's port. Listen on that port, on `0.0.0.0`.
- **Locked packages.** The build installs what the lockfile names, and stops when it is out of date.
- **Workers, cron jobs and the release command** run from the same image with their own command
  (see [Workers and cron jobs](workers-and-cron.md)). Design warns about a command whose program
  the image doesn't have, such as `npm` in the Bun image. It reads the command itself, not a script
  the command runs: what `migrate.sh` or a script of package.json starts is yours to check.

### Finishing requests on a deploy

OpsCrew's proxy stops sending requests to the old version and waits for those in flight. Then the
app gets SIGTERM, and Docker waits for the drain time (`deploy.drainSeconds`) and 10 seconds more
before it stops the app (see [Deploys without downtime](zero-downtime.md)). Long requests and
WebSockets end well only when the app closes its server itself:

```ts
// Bun: server is what Bun.serve returns, or app.server in Elysia.
process.on("SIGTERM", async () => {
  await server.stop();
  process.exit(0);
});

// Deno: server is what Deno.serve returns.
Deno.addSignalListener("SIGTERM", async () => {
  await server.shutdown();
  Deno.exit(0);
});
```

On Deno, don't stop the server with an abort signal: that cuts the requests in flight. Oak's own
`listen` knows only that signal, so pass `app.handle` to `Deno.serve` instead. An app started with
`deno serve`, as Fresh is, has no server object to shut down, and relies on the proxy's wait.

### The visitor's address and HTTPS

HTTPS ends at OpsCrew's proxy, which passes `X-Forwarded-For` and `X-Forwarded-Proto` on. Express and
Fastify read them only when you name the proxies to trust. Name the private addresses OpsCrew's
proxy has:

```js
app.set("trust proxy", ["loopback", "uniquelocal"]);              // Express
const app = Fastify({ trustProxy: ["loopback", "uniquelocal"] }); // Fastify
```

Never trust every address (`true`): a visitor could then pose as another one. See
[Trusting OpsCrew's reverse proxy in your app](reverse-proxy.md#trusting-opscrews-reverse-proxy-in-your-app).

## Node.js

- **Memory.** When the container starts, OpsCrew sets the size of Node.js's heap to 75% of the
  container's memory, so Node.js frees memory before the system stops the app. A
  `--max-old-space-size` in the app's own `NODE_OPTIONS` stays as it is.
- **Next.js** keeps its image and fetch cache in `/tmp`, so it is empty after each deploy.
- **Pages Next.js makes again** (`revalidate`) stay in memory, since the app can't write its own
  files. Each container makes its own, and starts again from the build's pages after a restart.
  Next.js logs `Failed to update prerender cache` each time. To stop that, set
  `experimental: { isrFlushToDisk: false }` in `next.config.js`.

## Bun

- **The lockfile.** Commit `bun.lock`. The build stops when the app has packages and no lockfile.
- **Other package managers.** An app with npm's, pnpm's or Yarn's lockfile is refused: run
  `bun install`, commit `bun.lock` and remove the other one.
- **No downloads at run time.** Bun can install missing packages while the app runs. OpsCrew turns
  that off.
- **Development packages** stay out of the image, unless the release command runs one of the
  packages' tools (`bunx --no-install prisma migrate deploy`): then they stay in it.
- **The `prepare` script** of your package.json runs in the build, and not a second time for the
  production packages.
- **Commands.** Write `bun run <script>` and `bunx --no-install <tool>`: without `--no-install`,
  `bunx` downloads a tool the image lacks when the command starts, and design warns. The image has
  no npm, npx, pnpm or Yarn.

## Deno

- **The lockfile.** Commit `deno.lock`. The build downloads every module it names into the image,
  and the app starts from those alone (`--cached-only --frozen`).
- **A module only a worker or cron job imports** is in the image when `deno.json` lists it under
  `imports`. Give such a command `--cached-only` too; design warns when it is missing.
- **The start command** decides the entry file, and `deno run` or `deno serve`. Its flags are not
  used. Put `unstable` features and the import map in `deno.json`. Design names the flags it leaves
  out.
- **npm packages with install scripts.** Deno doesn't run those scripts, and OpsCrew doesn't turn
  them on.
- **Fastify's logger and pino don't work.** pino reads the machine's name when it is loaded, which
  Deno allows only with `--allow-sys`, and OpsCrew never gives that. With `Fastify({ logger: true })`
  the app stops when it starts. Leave `logger` out and log with `console`, or run the app on Node.js
  or Bun. Design warns when the app uses either package.

### Permissions

Deno lets an app do only what it is told to. With OpsCrew that is what `app.build.denoPermissions`
lists, and nothing else: an `-A` in your start command has no effect. Design fills it in for a plan
that has none:

```yaml
app:
  build:
    jsRuntime: deno
    denoPermissions: [net, env, "read=/app"]
```

That is the network, every environment variable, and reading the app's own files. Name less when you
can:

```yaml
    denoPermissions:
      - net=0.0.0.0:3000,db:5432
      - env=PORT,DATABASE_URL
      - read=/app
      - write=/app/data
```

- **What it takes:** `net`, `env`, `read` and `write`, each once, alone or with a list.
- **What it never takes:** `run`, `ffi`, `sys` and `all`. A program or native library the app starts
  would have none of Deno's limits. Design also refuses a worker, cron job or release command that
  asks for them, or for every permission.
- **A folder that a volume keeps** needs `write=<folder>`. Design warns with the line to add.
- **Your workers, cron jobs and release command** name their own permissions, in a form OpsCrew can
  read: see [Commands that run Deno](#commands-that-run-deno).
- **An empty list** allows nothing, which is enough for an app started with `deno serve` that reads
  no files or environment variables.

The plan's hash covers the list, so a wider permission always shows up in a plan you approve.

### Commands that run Deno

A worker, cron job or release command that runs Deno names its permissions itself, so design reads
it in full and refuses one it can't. So it does with the health check's command, the previews' seed,
the migrations' `status` and `down`, and a worker or cron job that is turned off. Write it as one of
these:

```bash
deno run --cached-only --frozen --allow-net --allow-env=DATABASE_URL worker.ts
deno task worker        # a task of the app's folder, itself written as on this list
cd jobs && MODE=nightly deno run --cached-only --allow-read=/app clean.ts
```

- **Before `deno`:** only `cd <folder> &&` and `NAME=value`. Put a time limit or a condition in the
  script instead of `timeout` or `if`. Variables that change which program runs (`PATH`,
  `NODE_OPTIONS`, `LD_…`) and most `DENO_…` ones are refused.
- **After `deno`:** `run`, `serve` or `task`. `deno x`, `dx`, `deno eval`, `deno repl` and `deno test`
  are refused.
- **Permissions:** `--allow-net`, `--allow-env`, `--allow-read` and `--allow-write`, or `-N`, `-E`,
  `-R` and `-W`, with a list after `=` or without one. `-A`, `--allow-all`, `-P` and
  `--permission-set` are refused.
- **Other flags:** the common ones that give Deno nothing, such as `--config`, `--import-map`,
  `--env-file`, `--no-prompt`, `--unstable-kv` and the `--deny-` ones. `--host`, `--port` and
  `--parallel` are for `deno serve` alone, as in Deno. Design names a flag it doesn't take.
- **The file** needs its extension, so it can't be mistaken for a task. Arguments may follow it.

OpsCrew doesn't open the file: what `worker.ts` does stays within the permissions of its command.

Write a program's name in the command. Design can't tell what `$RUN worker.ts` or `den? worker.ts`
starts, and warns, also when it comes after `timeout`, `xargs` or `exec`, or in `sh -c "…"`.

## Private npm packages

For all three, OpsCrew's Dockerfile gives the install steps a registry's token from a build secret
named `NPM_TOKEN`, when the plan has one. In `.npmrc`:

```ini
@acme:registry=https://npm.example.com/
//npm.example.com/:_authToken=${NPM_TOKEN}
```

With Yarn 2 or later, write `npmAuthToken: "${NPM_TOKEN-}"` in `.yarnrc.yml`: without the `-`, Yarn
stops wherever the variable is not set. Then add the variable to `app.env` in `opscrew/plan.yaml`:

```yaml
app:
  env:
    - name: NPM_TOKEN
      secret: true
      source: user
      buildSecret: true
```

In Bun's own `bunfig.toml`, write `token = "$NPM_TOKEN"`. The token is in no layer of the image, no build argument, and not in the running app's environment.
The packages' own install scripts run in that step and can read it, as on your computer. It is the
only build secret these Dockerfiles take: an app that needs another one builds with your own
Dockerfile, and design proposes no runtime for it.

A settings file with a token or password written in it stays out of the image, and design says so.
That goes for every `.npmrc`, `.yarnrc.yml`, `.yarnrc`, `bunfig.toml` and `.bunfig.toml` in the
repository, not only the app's own folder. Revoke that token and give the new one as above.

## What the security scan checks

`npx opscrew scan` reads every Dockerfile in the repository, your own too, and reports:

| Rule | What it finds |
|---|---|
| `js-runtime/deno-allow-all` | Deno started with every permission |
| `js-runtime/deno-sandbox-escape` | `--allow-run`, `--allow-ffi` or `--allow-sys` |
| `js-runtime/uncached-imports` | a server that may download code while it runs, `bunx` without `--no-install` included |
| `js-runtime/unfrozen-install` | an install that may take other versions than the lockfile's |
| `js-runtime/node-env` | `NODE_ENV` missing, or not `production`; not asked of an image for development, such as `Dockerfile.dev` |

This works today, whether or not a runtime is available. It reads the Dockerfile only: the flags of
a task that `deno task` runs are in `deno.json`, where the scan doesn't look.

## Changing a setting later

`npx opscrew adapt` leaves a Dockerfile that exists as it is. So design compares the Dockerfile in
the repository with the plan's settings and warns, naming each that differs. To make it match,
delete the Dockerfile, then run `npx opscrew analyze`, `npx opscrew design` and
`npx opscrew adapt`.

To go back, remove `jsRuntime` and `denoPermissions` from `app.build` in `opscrew/plan.yaml`, delete
the Dockerfile OpsCrew wrote, and run the same three commands.
