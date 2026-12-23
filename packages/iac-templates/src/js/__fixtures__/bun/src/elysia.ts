// @ts-nocheck: this fixture runs on Bun, whose types OpsCrew does not install.
import { Elysia } from "elysia";
import { drainOnStop, slow, whoami } from "./routes";

const app = new Elysia()
  .get("/healthz", () => "ok")
  .get("/whoami", ({ headers }) => whoami((name) => headers[name]))
  .get("/slow", ({ query }) => slow(query.s))
  .listen({ port: Number(process.env.PORT), hostname: "0.0.0.0", idleTimeout: 60 });

drainOnStop(app.server);
