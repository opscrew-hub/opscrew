/**
 * `@opscrew/agents/testing`: the fakes the agents, CLI and MCP server tests share (phase deps,
 * projects, IaC engines, servers, Cloudflare, GitHub, registrars, Portainer, runners). Tests only:
 * nothing here reaches the network, a real server or a real cloud.
 */
export * from "../shared/__fixtures__/app-hold";
export * from "./addons";
export * from "./benchmark";
export * from "./bucket-move";
export * from "./catalog";
export * from "./cloudflare-move";
export * from "./connect";
export * from "./created-servers";
export * from "./database-restore";
export * from "./deploy";
export * from "./deps";
export * from "./destroy";
export * from "./domain";
export * from "./figures";
export * from "./firewalls";
export * from "./first-boot";
export * from "./kubernetes";
export * from "./logs";
export * from "./mail-server";
export * from "./managed-cloud";
export * from "./move";
export * from "./move-edge";
export * from "./network";
export * from "./other-apps";
export * from "./own";
export * from "./pages";
export * from "./platform-runners";
export * from "./portainer";
export * from "./previews";
export * from "./provider-backups";
export * from "./registrars";
export * from "./registry";
export * from "./release";
export * from "./runner-github";
export * from "./runner-machine";
export * from "./server-secrets";
export * from "./serverless";
export * from "./signed-release";
export * from "./site-move";
export * from "./sops";
export * from "./state";
export * from "./storage";
export * from "./swarm";
export * from "./tuning";
