#!/usr/bin/env node
/**
 * Azure's command line for a test of the deploy's steps: Container Apps and jobs in the JSON file
 * that FAKE_AZURE names. `fails` has each `<app> <image>` that never starts, and `twice` gets the
 * name of a worker that may run only once and would have run beside its other version.
 */
import { readFileSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_AZURE;
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(`--${name}`) + 1];
const query = args.includes("--query") ? flag("query") : "";
const say = (text) => process.stdout.write(`${text}\n`);

/** What the infrastructure made: the sample runs. */
const made = (name) => {
  state.apps[name] ??= {
    mode: name === "worker-beat" ? "Multiple" : "Single",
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
const starts = (name, image) => !state.fails.includes(`${name} ${image}`);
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
const revisionOf = (app, wanted) => app.revisions.find((one) => one.name === wanted);
const command = args.filter((arg, at) => at < 3 && !arg.startsWith("--")).join(" ");

if (command === "containerapp show" && query.includes("ingress")) say("shop.example.azure");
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
  if (query.startsWith("sum")) say("0");
  else if (revision.active) say("1");
  else {
    say(String(revision.leaving > 0 ? 1 : 0));
    revision.leaving = Math.max(0, revision.leaving - 1);
  }
} else if (args[0] === "rest") {
  const isJob = flag("uri").includes("/jobs/");
  const now = isJob ? job(name) : made(name);
  if (flag("method") === "get") {
    if (query !== "") say(now.properties.provisioningState);
    else if (isJob) say(JSON.stringify(now));
    else say(JSON.stringify({ properties: { configuration: { secrets: now.secrets } } }));
  } else {
    const { properties } = JSON.parse(readFileSync(flag("body").slice(1), "utf8"));
    if (isJob) {
      const { image } = properties.template.containers[0];
      Object.assign(now.properties, {
        provisioningState: starts(name, image) ? "Succeeded" : "Failed",
        template: properties.template,
        configuration: { ...now.properties.configuration, ...properties.configuration },
      });
    } else {
      now.secrets = properties.configuration.secrets;
      release(name, now, properties.template);
    }
  }
} else {
  process.stderr.write(`the test's az doesn't know: ${args.join(" ")}\n`);
  process.exitCode = 1;
}
writeFileSync(file, JSON.stringify(state));
