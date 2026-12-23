// @ts-nocheck: this fixture runs on Deno, whose types OpsCrew does not install.
import { App, staticFiles } from "fresh";

/** Requests still running: `deno serve` gives the app no server to close. */
let running = 0;

export const app = new App()
  .use(async (ctx) => {
    running++;
    try {
      return await ctx.next();
    } finally {
      running--;
    }
  })
  .use(staticFiles())
  .get("/healthz", () => new Response("ok"))
  .get("/whoami", (ctx) =>
    Response.json({
      proto: ctx.req.headers.get("x-forwarded-proto"),
      deno: Deno.version.deno,
    }))
  .get("/slow", async (ctx) => {
    const seconds = Number(ctx.url.searchParams.get("s") ?? "1");
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    return new Response("done");
  })
  .fsRoutes();

Deno.addSignalListener("SIGTERM", () => {
  console.log("stopping");
  setInterval(() => {
    if (running === 0) Deno.exit(0);
  }, 500);
});
