// @ts-nocheck: this fixture runs on Bun, whose types OpsCrew does not install.
import { Hono } from "hono";
import { drainOnStop, slow, whoami } from "./routes";

const app = new Hono();
app.get("/healthz", (c) => c.text("ok"));
app.get("/whoami", (c) => c.json(whoami((name) => c.req.header(name))));
app.get("/slow", async (c) => c.text(await slow(c.req.query("s"))));

drainOnStop(Bun.serve({ port: Number(process.env.PORT), fetch: app.fetch, idleTimeout: 60 }));
