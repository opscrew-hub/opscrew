import { type DeployPlan, type GameServerAgent, gameServerRuntimeOf } from "@opscrew/plan-schema";

/**
 * `source` as a move to bare metal compares it (#666): `rcon.commands` works only in Docker, so a
 * native `destination` can't carry it, nor an `rcon` that served nothing else, nor that one's
 * generated password variable, which design leaves out with it. `rcon.zeroId` is for Docker too: a
 * bare-metal game's own entry says it. Any other difference in them stays a difference. `source`
 * itself for every other move and plan.
 */
export function withoutDockerRconCommands(source: DeployPlan, destination: DeployPlan): DeployPlan {
  const agent = source.gameServer?.agent;
  if (
    agent?.rcon === undefined ||
    (agent.rcon.commands !== true && agent.rcon.zeroId !== true) ||
    gameServerRuntimeOf(source) !== "docker" ||
    gameServerRuntimeOf(destination) !== "linuxgsm"
  ) {
    return source;
  }
  const { rcon, ...rest } = agent;
  const { commands, zeroId: _zeroId, ...others } = rcon;
  if (
    commands !== true ||
    rcon.dialect !== undefined ||
    destination.gameServer?.agent?.rcon !== undefined
  ) {
    return {
      ...source,
      gameServer: { ...source.gameServer, agent: { ...rest, rcon: others } },
    };
  }
  const kept = destination.app.env.some((variable) => variable.name === rcon.passwordVar);
  return {
    ...source,
    app: {
      ...source.app,
      env: kept
        ? source.app.env
        : source.app.env.filter((variable) => variable.name !== rcon.passwordVar),
    },
    gameServer: { ...source.gameServer, agent: rest },
  };
}

/**
 * `app` with the generated password variable of a recorded Docker `agent` with `rcon.commands`, as
 * design adds it, when the native plan no longer has it: the plan that `--abort` and an automatic
 * rollback put back needs it.
 */
export function withRconVariable(
  app: DeployPlan["app"],
  agent: GameServerAgent | undefined,
): DeployPlan["app"] {
  const rcon = agent?.rcon;
  if (rcon?.commands !== true || app.env.some((variable) => variable.name === rcon.passwordVar)) {
    return app;
  }
  const variable = { name: rcon.passwordVar, secret: true, source: "generated" as const };
  return { ...app, env: [...app.env, variable] };
}
