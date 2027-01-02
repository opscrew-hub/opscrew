import type { Command } from "commander";
import type { CliContext } from "../context";
import * as adapt from "./adapt";
import * as addon from "./addon";
import * as advise from "./advise";
import * as analyze from "./analyze";
import * as app from "./app";
import * as appControl from "./app-control";
import * as benchmark from "./benchmark";
import * as bugReport from "./bug-report";
import * as canary from "./canary";
import * as cloudflare from "./cloudflare";
import * as credentials from "./credentials";
import * as db from "./db";
import * as design from "./design";
import * as destroy from "./destroy";
import * as dns from "./dns";
import * as domain from "./domain";
import * as drift from "./drift";
import * as env from "./env";
import * as game from "./game";
import * as init from "./init";
import * as interview from "./interview";
import * as k8s from "./k8s";
import * as localhost from "./localhost";
import * as logs from "./logs";
import * as mail from "./mail";
import * as maintenance from "./maintenance";
import * as mcp from "./mcp";
import * as plugin from "./plugin";
import * as portainer from "./portainer";
import * as preview from "./preview";
import * as promote from "./promote";
import * as providers from "./providers";
import * as provision from "./provision";
import * as publish from "./publish";
import * as reboot from "./reboot";
import * as release from "./release";
import * as restore from "./restore";
import * as retarget from "./retarget";
import * as rollback from "./rollback";
import * as rotate from "./rotate";
import * as runner from "./runner";
import * as scan from "./scan";
import * as secrets from "./secrets";
import * as secure from "./secure";
import * as shares from "./shares";
import * as snapshot from "./snapshot";
import * as status from "./status";
import * as unlock from "./unlock";
import * as values from "./values";
import * as verify from "./verify";
import * as vpn from "./vpn";
import * as wordpress from "./wordpress";
import * as workflows from "./workflows";

/** A command module: adds one subcommand to the program. */
export interface CommandModule {
  register(program: Command, ctx: CliContext): void;
}

/** Every `opscrew` subcommand, in the order shown by `--help` (pipeline order, then tools). */
export const ALL_COMMANDS: readonly CommandModule[] = [
  init,
  publish,
  scan,
  app,
  analyze,
  interview,
  design,
  env,
  values,
  adapt,
  provision,
  release,
  promote,
  canary,
  rollback,
  snapshot,
  restore,
  db,
  dns,
  mail,
  domain,
  secure,
  reboot,
  benchmark,
  unlock,
  appControl,
  maintenance,
  verify,
  drift,
  workflows,
  wordpress,
  game,
  portainer,
  addon,
  vpn,
  retarget,
  shares,
  cloudflare,
  destroy,
  status,
  advise,
  logs,
  k8s,
  preview,
  localhost,
  runner,
  rotate,
  secrets,
  credentials,
  plugin,
  providers,
  mcp,
  bugReport,
];
