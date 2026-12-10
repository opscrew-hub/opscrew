import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { dotenvLine } from "../shared";
import { moveWorld } from "./__fixtures__/world";
import { switchedEnv } from "./app-env";

type World = Awaited<ReturnType<typeof moveWorld>>;

/** `w`'s plan with the app reading `names` (derived, not secret), and `variables` on `service`. */
function reading(
  w: World,
  names: string[],
  service?: { name: string; variables: Record<string, string> },
): DeployPlan {
  return DeployPlanSchema.parse({
    ...w.plan,
    app: {
      ...w.plan.app,
      env: [
        ...w.plan.app.env,
        ...names.map((name) => ({ name, secret: false, source: "derived" })),
      ],
    },
    services: w.plan.services.map((s) =>
      s.name === service?.name ? { ...s, variables: service.variables } : s,
    ),
  });
}

/** The settings of `w`'s app server before and after the switch of `plan`'s move. */
function switched(w: World, plan: DeployPlan) {
  if (plan.move === undefined) throw new Error("The plan has no move.");
  return switchedEnv(w.deps, { name: "app", remote: w.servers.app, port: 22 }, plan, plan.move);
}

/** `app.env`'s text from its lines, as the deploy writes it. */
function settings(lines: [string, string][]): string {
  return `${lines.map(([name, value]) => dotenvLine(name, value)).join("\n")}\n`;
}

describe("switchedEnv", () => {
  it("switches the moving database's split host lines with its address: DB_HOST and a mapped host", async () => {
    const w = await moveWorld({ step: "deployed" });
    const plan = reading(w, ["DB_HOST", "DB_PORT"], {
      name: "db",
      variables: { host: "WORDPRESS_DB_HOST", port: "WORDPRESS_DB_PORT" },
    });
    const url = (host: string) => `postgresql://app:${w.passwords.db}@${host}:5432/app`;
    const lines = (host: string): [string, string][] => [
      ["DATABASE_URL", url(host)],
      ["DB_HOST", host],
      ["DB_PORT", "5432"],
      ["WORDPRESS_DB_HOST", host],
      ["WORDPRESS_DB_PORT", "5432"],
      // A line OpsCrew never fills keeps its value, even when it equals the host.
      ["LEGACY_HOST", "db"],
    ];
    const before = settings(lines("db"));
    w.servers.app.env = before;
    const env = await switched(w, plan);
    const after = settings(lines(w.dataAddress)).replace(
      dotenvLine("LEGACY_HOST", w.dataAddress),
      dotenvLine("LEGACY_HOST", "db"),
    );
    expect(env.before).toBe(before);
    expect(env.after).toBe(after);
    expect(env.switched).toBe(false);

    // Once switched, the server's settings say so, and going back restores every line.
    w.servers.app.env = after;
    const again = await switched(w, plan);
    expect(again).toMatchObject({ before, after, switched: true });
  });

  it("switches REDIS_HOST with a moving Valkey, its port unchanged", async () => {
    const w = await moveWorld({ service: "cache", step: "deployed" });
    const plan = reading(w, ["REDIS_HOST", "REDIS_PORT"]);
    const lines = (host: string): [string, string][] => [
      ["DATABASE_URL", `postgresql://app:${w.passwords.db}@db:5432/app`],
      ["REDIS_URL", `redis://:${w.passwords.cache}@${host}:6379`],
      ["REDIS_HOST", host],
      ["REDIS_PORT", "6379"],
    ];
    w.servers.app.env = settings(lines("cache"));
    const env = await switched(w, plan);
    expect(env.before).toBe(settings(lines("cache")));
    expect(env.after).toBe(settings(lines(w.dataAddress)));
  });

  it("switches DB_HOST from the private address to the Compose name on a move back to the app's server", async () => {
    const w = await moveWorld({ back: true, step: "deployed" });
    const plan = reading(w, ["DB_HOST", "DB_PORT"]);
    const lines = (host: string): [string, string][] => [
      ["DATABASE_URL", `postgresql://app:${w.passwords.db}@${host}:5432/app`],
      ["DB_HOST", host],
      ["DB_PORT", "5432"],
    ];
    const [before, after] = [settings(lines(w.dataAddress)), settings(lines("db"))];
    // The fixture's own settings move the same way.
    expect(w.env).toEqual({
      before: `${dotenvLine("DATABASE_URL", `postgresql://app:${w.passwords.db}@${w.dataAddress}:5432/app`)}\n${dotenvLine("SESSION_SECRET", "kept-as-it-is")}\n`,
      after: `${dotenvLine("DATABASE_URL", `postgresql://app:${w.passwords.db}@db:5432/app`)}\n${dotenvLine("SESSION_SECRET", "kept-as-it-is")}\n`,
    });
    w.servers.app.env = before;
    expect(await switched(w, plan)).toMatchObject({ before, after, switched: false });
    // From the switched settings, `before` puts the private address back.
    w.servers.app.env = after;
    expect(await switched(w, plan)).toMatchObject({ before, after, switched: true });
  });
});
