#!/usr/bin/env node
/**
 * Azure's command line for a test of the deploy's steps: Container Apps and jobs in the JSON file
 * that FAKE_AZURE names. `fails` has each `<app> <image>` that never starts, `cancels` each whose
 * change ends the run that asked for it while Azure goes on with it, and `modes` a worker's mode at
 * Azure. Nothing is known of the copies of those in `silent`, and those in `gone` aren't there. An
 * error is what `refuses` has the command of. `twice` gets the name of a worker that may run only
 * once and would have run beside its other version, and `changes` each change it was asked for.
 * Those in `held` are stopped or suspended, Azure doesn't say whether those in `mute` are, and with
 * `old` it doesn't have the version of its API yet that says so of a job.
 * `turns` has the mode that a provision gives a worker once somebody asked for its mode.
 */
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_AZURE;
// One question at a time: a step may ask several at once.
for (;;) {
  try {
    mkdirSync(`${file}.lock`);
    break;
  } catch {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
process.on("exit", () => rmdirSync(`${file}.lock`));
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(`--${name}`) + 1];
const query = args.includes("--query") ? flag("query") : "";
const say = (text) => process.stdout.write(`${text}\n`);

/** What the infrastructure made: the sample runs. */
const made = (name) => {
  state.apps[name] ??= {
    mode: state.modes?.[name] ?? (name === "worker-beat" ? "Multiple" : "Single"),
    ready: `${name}--1`,
    secrets: [],
    revisions: [
      {
        name: `${name}--1`,
        image: "mcr.microsoft.com/sample",
        active: true,
        leaving: 0,
        template: { containers: [{ name, image: "mcr.microsoft.com/sample", env: [] }] },
      },
    ],
  };
  return state.apps[name];
};
const job = (name) => {
  state.jobs[name] ??= {
    properties: {
      provisioningState: "Succeeded",
      template: { containers: [{ name, image: "mcr.microsoft.com/sample", env: [] }] },
      configuration: { replicaTimeout: 60, scheduleTriggerConfig: { cronExpression: "0 0 1 1 *" } },
    },
  };
  return state.jobs[name];
};
const starts = (name, image) => !state.fails?.includes(`${name} ${image}`);
const stop = (revision) => Object.assign(revision, { active: false, leaving: 2 });
/** A worker with this mode runs one version at a time. */
const alone = (name, app) => {
  if (app.mode !== "Multiple") return;
  if (app.revisions.some(({ active, leaving }) => active || leaving > 0)) state.twice.push(name);
};
const release = (name, app, template) => {
  alone(name, app);
  const { image } = template.containers[0];
  const revision = `${name}--${app.revisions.length + 1}`;
  app.revisions.push({ name: revision, image, active: true, leaving: 0, template });
  if (!starts(name, image)) return;
  app.ready = revision;
  if (app.mode === "Single") {
    for (const one of app.revisions) if (one.name !== revision && one.active) stop(one);
  }
};

const name = args[0] === "rest" ? flag("uri").split("?")[0].split("/").at(-1) : flag("name");
/** Azure takes a change at once and makes it a few questions later. */
const SLOW = 40;
const change = (kind, name, template, configuration) => {
  if (kind === "app") {
    if (configuration !== undefined) made(name).secrets = configuration.secrets;
    release(name, made(name), template);
    return;
  }
  const { image } = template.containers[0];
  const now = job(name);
  Object.assign(now.properties, {
    provisioningState: starts(name, image) ? "Succeeded" : "Failed",
    template,
    configuration: { ...now.properties.configuration, ...configuration },
  });
};
const underway = (name) => state.underway?.name === name;
/** The change of `name` that Azure was asked for; true when the run that asked ends with it. */
const asked = (kind, name, template, configuration) => {
  if (!state.cancels?.includes(`${name} ${template.containers[0].image}`)) {
    change(kind, name, template, configuration);
    return false;
  }
  state.underway = { kind, name, template, configuration, left: SLOW };
  return true;
};
if (state.underway !== undefined) {
  state.underway.left -= 1;
  if (state.underway.left === 0) {
    const { kind, name, template, configuration } = state.underway;
    delete state.underway;
    change(kind, name, template, configuration);
  }
}

const revisionOf = (app, wanted) => app.revisions.find((one) => one.name === wanted);
const command = args.filter((arg, at) => at < 3 && !arg.startsWith("--")).join(" ");
if (/ (copy|activate|deactivate)$/.test(command) || (args[0] === "rest" && flag("method") === "patch")) {
  state.changes = [...(state.changes ?? []), `${command.split(" ").at(-1)} ${name}`];
}

const end = (text) => {
  process.stderr.write(`${text}\n`);
  process.exitCode = 1;
};
if (state.gone?.includes(name)) end("(ResourceNotFound) The Resource was not found.");
else if (state.refuses?.includes(`${command} ${name}`)) end("(Conflict) Azure refused.");
else if (command === "containerapp show" && query.includes("ingress")) say("shop.example.azure");
else if (command === "containerapp show") {
  const app = made(name);
  say(`${app.revisions.at(-1).name}|${app.ready}`);
} else if (command === "containerapp revision list") {
  for (const { name: one, active } of made(name).revisions) if (active) say(one);
} else if (command === "containerapp revision show") {
  say(revisionOf(made(name), flag("revision")).image);
} else if (command === "containerapp revision deactivate") {
  stop(revisionOf(made(name), flag("revision")));
} else if (command === "containerapp revision activate") {
  const app = made(name);
  alone(name, app);
  revisionOf(app, flag("revision")).active = true;
} else if (command === "containerapp revision copy") {
  const app = made(name);
  release(name, app, revisionOf(app, flag("from-revision")).template);
} else if (command === "containerapp replica list") {
  const revision = revisionOf(made(name), flag("revision"));
  const { image } = revision;
  const crashes = !starts(name, image);
  if (state.silent?.includes(name)) say("");
  else if (query.startsWith("sum")) say("0");
  else if (query.startsWith("join")) say(revision.active ? `1|${crashes ? 0 : 1}|${crashes ? 2 : 0}` : "0|0|0");
  else if (revision.active) say("1");
  else {
    say(String(revision.leaving > 0 ? 1 : 0));
    revision.leaving = Math.max(0, revision.leaving - 1);
  }
} else if (args[0] === "rest") {
  const isJob = flag("uri").includes("/jobs/");
  const now = isJob ? job(name) : made(name);
  if (flag("method") === "get") {
    if (query.includes("running")) {
      const version = flag("uri").split("api-version=")[1];
      if (version !== (isJob ? "2026-07-01" : "2025-01-01")) end("The version doesn't say it.");
      else if (state.old === true && isJob) end("(NoRegisteredProviderFound) No such version.");
      else if (state.mute?.includes(name)) end("(ServiceUnavailable) Try again.");
      else if (!state.held?.includes(name)) say(isJob ? "Ready" : "Running");
      else say(isJob ? "Suspended" : "Stopped");
    } else if (query.includes("image")) say(now.properties.template.containers[0].image);
    else if (query.includes("activeRevisionsMode")) {
      say(now.mode ?? "Single");
      now.mode = state.turns?.[name] ?? now.mode;
    }
    else if (query !== "") {
      say(underway(name) ? "InProgress" : (now.properties?.provisioningState ?? "Succeeded"));
    } else if (isJob) say(JSON.stringify(now));
    else {
      const configuration = { activeRevisionsMode: now.mode, secrets: now.secrets };
      say(JSON.stringify({ properties: { configuration } }));
    }
  } else {
    const { properties } = JSON.parse(readFileSync(flag("body").slice(1), "utf8"));
    if (asked(isJob ? "job" : "app", name, properties.template, properties.configuration)) {
      end("Terminated");
    }
  }
} else {
  process.stderr.write(`the test's az doesn't know: ${args.join(" ")}\n`);
  process.exitCode = 1;
}
writeFileSync(file, JSON.stringify(state));
