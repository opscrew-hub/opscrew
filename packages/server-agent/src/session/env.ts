/**
 * The agent's environment (data-model 8): `agent.env`'s URL and token, and what Compose sets. A
 * missing or malformed variable stops the agent with a message naming it, never its value.
 */
import * as z from "zod/mini";

/** What the agent runs with. */
export interface AgentConfig {
  /** `OPSCREW_AGENT_URL`: the dashboard's `wss://` address. */
  url: string;
  /** `OPSCREW_AGENT_TOKEN`: the bearer token, registered with the redactor. */
  token: string;
  /** `OPSCREW_APP`, `OPSCREW_ENVIRONMENT`, `OPSCREW_VERSION`: for `hello`. */
  app: string;
  environment: string;
  opscrew: string;
  /** `OPSCREW_PROJECT`: the Compose project, the label filter and the containers' names. */
  project: string;
  /** `OPSCREW_SERVICES`: the offered services. */
  services: string[];
  /** `OPSCREW_SCALED_SERVICES`: those of them that autoscale; absent for an app without scaling. */
  scaled?: string[];
  /** `OPSCREW_GAME_SERVICE`: the service that runs the game; absent for an app without one. */
  game?: string;
  /** The proxy's socket, from `DOCKER_HOST` (`unix:///…`). */
  dockerSocket: string;
}

export type AgentEnvResult = { ok: true; config: AgentConfig } | { ok: false; message: string };

const FROM_AGENT_ENV = "The deploy writes it into the app's agent.env; deploy the app again.";
const FROM_COMPOSE =
  "Compose sets it from the app's compose.yaml; run opscrew provision again, then deploy.";

const wssUrl = z.string().check(
  z.refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "wss:" && url.hostname !== "" && !url.username && !url.password;
  }),
);
const text = z.string().check(z.regex(/\S/));
const name = "[a-zA-Z0-9][a-zA-Z0-9_.-]*";
const serviceName = z.string().check(z.regex(new RegExp(`^${name}$`)));
const names = z.string().check(z.regex(new RegExp(`^${name}(,${name})*$`)));

/** Each variable: its check, what it must hold, and where it comes from. */
const VARIABLES = {
  OPSCREW_AGENT_URL: {
    schema: wssUrl,
    must: "must be a wss:// address with a host, and no user name or password",
    from: FROM_AGENT_ENV,
  },
  OPSCREW_AGENT_TOKEN: {
    schema: z.string().check(z.regex(/^[\x21-\x7e]+$/)),
    must: "must be one word of visible characters, as the dashboard minted it",
    from: FROM_AGENT_ENV,
  },
  OPSCREW_APP: { schema: text, must: "must name the app", from: FROM_COMPOSE },
  OPSCREW_ENVIRONMENT: { schema: text, must: "must name the environment", from: FROM_COMPOSE },
  OPSCREW_VERSION: { schema: text, must: "must name OpsCrew's version", from: FROM_COMPOSE },
  OPSCREW_PROJECT: {
    schema: z.string().check(z.regex(/^[a-z0-9][a-z0-9_-]*$/)),
    must: "must be a Compose project name (lower-case letters, digits, - and _)",
    from: FROM_COMPOSE,
  },
  OPSCREW_SERVICES: {
    schema: names,
    must: "must list the app's services, separated by commas",
    from: FROM_COMPOSE,
  },
  DOCKER_HOST: {
    schema: z.string().check(z.regex(/^unix:\/\/\/\S+$/)),
    must: "must be the proxy's socket, as unix:///path",
    from: FROM_COMPOSE,
  },
} as const;

type Variable = keyof typeof VARIABLES;

/** The variables the agent needs, in the order they are checked. */
export const AGENT_VARIABLES = Object.keys(VARIABLES) as Variable[];

/** Reads and checks the agent's variables; the first missing or malformed one is the message. */
export function readAgentEnv(env: Record<string, string | undefined>): AgentEnvResult {
  const values = {} as Record<Variable, string>;
  for (const variable of AGENT_VARIABLES) {
    const { schema, must, from } = VARIABLES[variable];
    const value = env[variable];
    if (value === undefined || value === "") {
      return { ok: false, message: `OpsCrew's agent can't start: ${variable} is not set. ${from}` };
    }
    if (!schema.safeParse(value).success) {
      return { ok: false, message: `OpsCrew's agent can't start: ${variable} ${must}. ${from}` };
    }
    values[variable] = value;
  }
  const scaled = env.OPSCREW_SCALED_SERVICES;
  if (scaled !== undefined && !names.safeParse(scaled).success) {
    return {
      ok: false,
      message: `OpsCrew's agent can't start: OPSCREW_SCALED_SERVICES ${VARIABLES.OPSCREW_SERVICES.must}. ${FROM_COMPOSE}`,
    };
  }
  const game = env.OPSCREW_GAME_SERVICE;
  if (game !== undefined && !serviceName.safeParse(game).success) {
    return {
      ok: false,
      message: `OpsCrew's agent can't start: OPSCREW_GAME_SERVICE must name the game's service. ${FROM_COMPOSE}`,
    };
  }
  return {
    ok: true,
    config: {
      url: values.OPSCREW_AGENT_URL,
      token: values.OPSCREW_AGENT_TOKEN,
      app: values.OPSCREW_APP,
      environment: values.OPSCREW_ENVIRONMENT,
      opscrew: values.OPSCREW_VERSION,
      project: values.OPSCREW_PROJECT,
      services: values.OPSCREW_SERVICES.split(","),
      ...(scaled !== undefined && { scaled: scaled.split(",") }),
      ...(game !== undefined && { game }),
      dockerSocket: values.DOCKER_HOST.slice("unix://".length),
    },
  };
}
