// @ts-nocheck: this fixture runs on Deno, whose types OpsCrew does not install.
import { Application, Router } from "@oak/oak";

/** `allowed` or `denied`, for what `attempt` tries. */
async function outcome(attempt: () => unknown): Promise<string> {
  try {
    await attempt();
    return "allowed";
  } catch (error) {
    return error instanceof Deno.errors.NotCapable ? "denied" : String(error);
  }
}

const router = new Router();
router.get("/healthz", (ctx) => {
  ctx.response.body = "ok";
});
router.get("/whoami", (ctx) => {
  ctx.response.body = {
    proto: ctx.request.headers.get("x-forwarded-proto"),
    deno: Deno.version.deno,
  };
});
router.get("/permissions", async (ctx) => {
  ctx.response.body = {
    port: await outcome(() => Deno.env.get("PORT")),
    otherEnv: await outcome(() => Deno.env.get("SESSION_SECRET")),
    read: await outcome(() => Deno.readTextFile("/etc/passwd")),
    run: await outcome(() => new Deno.Command("/bin/sh", { args: ["-c", "true"] }).output()),
    connect: await outcome(() => Deno.connect({ hostname: "127.0.0.1", port: 1 })),
  };
});
router.get("/slow", async (ctx) => {
  await new Promise((resolve) =>
    setTimeout(resolve, Number(ctx.request.url.searchParams.get("s") ?? "1") * 1000)
  );
  ctx.response.body = "done";
});

const app = new Application();
app.use(router.routes());
// Oak's own `listen` takes only an abort signal, which cuts the requests in flight off:
// `Deno.serve` has `shutdown`, which finishes them.
const server = Deno.serve(
  { port: Number(Deno.env.get("PORT")) },
  async (request, info) =>
    (await app.handle(request, info.remoteAddr)) ?? new Response("Not found", { status: 404 }),
);
Deno.addSignalListener("SIGTERM", async () => {
  console.log("stopping");
  await server.shutdown();
  Deno.exit(0);
});
