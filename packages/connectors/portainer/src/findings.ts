/**
 * Blocking findings: what OpsCrew found, in plain English, and what to do. Never a secret or
 * Portainer's address.
 */
import { plural } from "@opscrew/core";
import { PORTAINER_TOKEN_STEPS } from "./client";
import { MIN_COMPOSE_VERSION, MIN_PORTAINER_VERSION, type PortainerFinding } from "./facts";

export const findings = {
  tokenRejected: (): PortainerFinding => ({
    code: "token-rejected",
    message: "Portainer rejected the access token (HTTP 401).",
    hint: `${PORTAINER_TOKEN_STEPS}, set PORTAINER_API_KEY to it, then run the command again.`,
  }),
  accessDenied: (what: string): PortainerFinding => ({
    code: "access-denied",
    message: `Portainer refused (HTTP 403): the token's user may not ${what}.`,
    hint: "In Portainer, give the token's user access to the environment (Environments → the environment → Manage access), or use an administrator's token, then run the command again.",
  }),
  portainerVersion: (version: string): PortainerFinding => ({
    code: "portainer-version",
    message: `Portainer ${version} is older than ${MIN_PORTAINER_VERSION}, the oldest version OpsCrew supports.`,
    hint: "Update Portainer to the current LTS release (2.45 or newer), then run the command again.",
  }),
  composeVersion: (version: string): PortainerFinding => ({
    code: "compose-version",
    message: `Portainer deploys stacks with Docker Compose ${version}; OpsCrew needs ${MIN_COMPOSE_VERSION} or newer (for inline configuration).`,
    hint: "Update Portainer (newer releases bundle a newer Compose), then run the command again.",
  }),
  composeVersionUnknown: (): PortainerFinding => ({
    code: "compose-version",
    message: `OpsCrew could not read the Compose version Portainer deploys stacks with, so it cannot check that it is ${MIN_COMPOSE_VERSION} or newer.`,
    hint: "Update Portainer to the current LTS release (it reports its Compose version), then run the command again.",
  }),
  environmentMissing: (id: number): PortainerFinding => ({
    code: "environment-missing",
    message: `The token's user cannot see environment ${id} in Portainer.`,
    hint: "Pick an environment the user may use, or in Portainer give the user access to it (Environments → the environment → Manage access); then run `opscrew interview` again.",
  }),
  environmentType: (name: string, kind: string): PortainerFinding => ({
    code: "environment-type",
    message: `Environment "${name}" is ${kind}; OpsCrew deploys only to a single Docker host for now.`,
    hint: "Pick a single Docker host environment (Docker Standalone, directly or through the Portainer agent), then run `opscrew interview` again.",
  }),
  swarmWorkerNode: (name: string): PortainerFinding => ({
    code: "swarm-worker-node",
    message: `Environment "${name}" points to a Docker Swarm worker node, which cannot deploy Swarm stacks.`,
    hint: "Point Portainer at a Swarm manager node (or the Portainer agent running on a manager), then run the command again.",
  }),
  swarmManagers: (name: string, managers: number): PortainerFinding => ({
    code: "swarm-managers",
    message: `The Docker Swarm of environment "${name}" has ${managers} managers; OpsCrew deploys only to a Swarm with one manager for now.`,
    hint: "Demote the other managers to workers (docker node demote <node>; workers may stay), or pick a standalone Docker environment, then run the command again.",
  }),
  swarmNodeIdMissing: (name: string): PortainerFinding => ({
    code: "swarm-node-id-missing",
    message: `Docker did not report the Swarm node id of environment "${name}", so OpsCrew cannot keep the app's data on that node.`,
    hint: "Check `docker info` on the Swarm manager the environment points to, then run the command again.",
  }),
  environmentDown: (name: string): PortainerFinding => ({
    code: "environment-down",
    message: `Portainer reports environment "${name}" as down.`,
    hint: "Check that Docker and (if used) the Portainer agent run on that host, then run the command again.",
  }),
  architecture: (name: string, arch: string): PortainerFinding => ({
    code: "architecture",
    message: `Environment "${name}" runs on ${arch}; OpsCrew builds images for amd64 and arm64 only.`,
    hint: "Pick an environment on a 64-bit Intel/AMD or ARM host.",
  }),
  stackNameTaken: (name: string, id: number): PortainerFinding => ({
    code: "stack-name-taken",
    message: `Portainer already has a stack named "${name}" (id ${id}) that OpsCrew did not create.`,
    hint: "OpsCrew never changes a stack it did not create. Choose another app name in `opscrew interview`, or remove or rename that stack in Portainer yourself, then run the command again.",
  }),
  projectNameTaken: (name: string, containers: number): PortainerFinding => ({
    code: "project-name-taken",
    message: `${plural(containers, "container")} on the environment belong${containers === 1 ? "s" : ""} to a Compose project named "${name}" that was started outside Portainer; a new stack with that name would take ${containers === 1 ? "it" : "them"} over.`,
    hint: `Choose another app name in \`opscrew interview\`, or stop that project yourself (docker compose -p ${name} down), then run the command again.`,
  }),
  swarmStackNameTaken: (name: string, services: number): PortainerFinding => ({
    code: "swarm-stack-name-taken",
    message: `${plural(services, "Swarm service")} on the environment belong${services === 1 ? "s" : ""} to a stack named "${name}" that was deployed outside Portainer (docker stack deploy); a new stack with that name would take ${services === 1 ? "it" : "them"} over.`,
    hint: `Choose another app name in \`opscrew interview\`, or remove that stack yourself (docker stack rm ${name}), then run the command again.`,
  }),
  swarmConfigTaken: (name: string): PortainerFinding => ({
    code: "swarm-config-taken",
    message: `The Swarm already has a config named "${name}" with other content than the app stack's; OpsCrew never changes a config it did not create.`,
    hint: `Remove or rename that config yourself (docker config rm ${name}), then run the command again.`,
  }),
  registryNameTaken: (name: string, id: number): PortainerFinding => ({
    code: "registry-name-taken",
    message: `Portainer already has a registry entry named "${name}" (id ${id}) that OpsCrew did not add.`,
    hint: "OpsCrew never changes a registry entry it did not add. Rename or remove that entry in Portainer (Registries), or choose another app name, then run the command again.",
  }),
  /** `user` and `env`: the token's user and the environment, as Portainer names them. */
  registryMissing: (user: string, env: string): PortainerFinding => ({
    code: "registry-missing",
    message: `The app's image is private, and Portainer has no ghcr.io registry entry that ${user} may use on environment "${env}"; only an administrator can add one.`,
    hint: [
      "Do one of these once, then run `opscrew provision` again:",
      `1) As a Portainer administrator: Registries → Add registry → Custom registry; name it (for example ghcr), Registry URL ghcr.io, turn on Authentication, user name: your GitHub user name, password: a GitHub classic token with only the read:packages scope (https://github.com/settings/tokens/new?scopes=read:packages). Then open environment "${env}" → Registries, choose Manage access next to the entry and add ${user}.`,
      "2) Or make the image public: on GitHub open the package (your profile or organisation → Packages → the package) → Package settings → Change visibility → Public.",
    ].join(" "),
  }),
  portsTaken: (
    envName: string,
    taken: { port: number; protocol?: "tcp" | "udp"; project?: string }[],
  ): PortainerFinding => {
    const labels = [
      ...new Set(
        taken.map((item) =>
          item.protocol === undefined ? String(item.port) : `${item.port}/${item.protocol}`,
        ),
      ),
    ].sort((a, b) => {
      const [ap = "0", aproto = ""] = a.split("/");
      const [bp = "0", bproto = ""] = b.split("/");
      return Number(ap) - Number(bp) || aproto.localeCompare(bproto);
    });
    const owners = [...new Set(taken.map((item) => item.project ?? "a container outside Compose"))];
    const hasCustomPort = taken.some((item) => item.port !== 80 && item.port !== 443);
    return {
      code: "ports-taken",
      message: `Host port${labels.length === 1 ? "" : "s"} ${labels.join(", ")} ${labels.length === 1 ? "is" : "are"} already in use on environment "${envName}" (by ${owners.join(", ")}), and the app stack needs ${labels.length === 1 ? "it" : "them"}.`,
      hint: hasCustomPort
        ? "Free the conflicting ports, or change the port numbers in app.publicPorts / companions[].publicPorts (or choose a different proxy port in `opscrew interview`), then run the command again."
        : "Free the ports, or choose the Cloudflare Tunnel or your own reverse proxy (with another port) in `opscrew interview`, then run the command again.",
    };
  },
} as const;
