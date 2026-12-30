import type { CommandResult, RemoteExec } from "@opscrew/contracts";

/** What Docker answers on a fake server; change it between runs, as a deploy would. */
export interface DockerState {
  /** Each running container's `docker ps` line: `db|10.200.4.2:5432->5432/tcp`. */
  containers: string[];
  /** The device logins in the services' environment, one `OPSCREW_ACL_USERS` line each. */
  logins: string[];
  /** The server doesn't answer. */
  down?: boolean;
}

/** A shell on the server `host` that answers the two reads of `vpn grant`, and nothing else. */
export function dockerShellOf(host: string, state: DockerState): RemoteExec {
  const answer = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
  return {
    host,
    async run(command, options) {
      if (state.down === true) return { exitCode: 255, stdout: "", stderr: "timed out" };
      if (command.includes("docker inspect")) {
        const line = options?.input?.trim() ?? "";
        return answer(state.logins.includes(line) ? "yes\n" : "no\n");
      }
      if (command.includes("docker ps")) return answer(`${state.containers.join("\n")}\n`);
      throw new Error("the fake host adapter does the work");
    },
  };
}
