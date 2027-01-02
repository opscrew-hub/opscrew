import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  classifyCopy,
  contentDigest,
  IMAGES,
  markerLine,
  parseMarker,
  sameVersion,
  stampMarker,
  TEMPLATE_REVISIONS,
  type TemplateId,
} from "../index";

const sha = (c: string) => c.repeat(40);
const digest = (c: string) => `sha256:${c.repeat(64)}`;

const workflow = [
  "name: deploy",
  "jobs:",
  "  build:",
  "    steps:",
  `      - uses: ${ACTIONS.checkout}`,
  `      - uses: ${ACTIONS.login}`,
  `    container: ${IMAGES.caddy.ref}`,
  "      - run: echo hi",
  "",
].join("\n");

const template = { id: "gha-deploy", revision: 1 };
const file = (content: string, path = ".github/workflows/opscrew-deploy.yml") => ({
  path,
  content,
  kind: "workflow" as const,
  template,
});

describe("markerLine and parseMarker", () => {
  it("writes one line and reads it back", () => {
    const marker = {
      generator: "0.2.14",
      template: "gha-deploy",
      revision: 7,
      digest: digest("a"),
    };
    const line = markerLine(marker, "#");
    expect(line).toBe(
      `# opscrew: generator=0.2.14 template=gha-deploy@7 digest=sha256:${"a".repeat(64)}`,
    );
    expect(parseMarker(`${line}\nname: deploy\n`)).toEqual(marker);
    expect(parseMarker(`#!/bin/sh\n${markerLine(marker, "//")}\n`)).toEqual(marker);
  });

  it("finds no marker in a file without one, or one further down", () => {
    expect(parseMarker(workflow)).toBeUndefined();
    const line = markerLine(
      { generator: "0.2.14", template: "gha-deploy", revision: 1, digest: digest("a") },
      "#",
    );
    expect(parseMarker(`name: deploy\n${line}\n`)).toBeUndefined();
  });

  it("reads a marker from a CRLF file", () => {
    const stamped = stampMarker(file(workflow), "0.2.14").content.replace(/\n/g, "\r\n");
    expect(parseMarker(stamped)?.template).toBe("gha-deploy");
  });
});

describe("contentDigest", () => {
  const base = contentDigest(workflow);

  it("is a sha256 digest", () => {
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("is unchanged by an action's new commit and tag", () => {
    const bumped = workflow.replace(ACTIONS.login, `docker/login-action@${sha("b")} # v4.8.0`);
    expect(bumped).not.toBe(workflow);
    expect(contentDigest(bumped)).toBe(base);
  });

  it("is unchanged by an action pinned by commit without a tag comment", () => {
    const a = `      - uses: aws-actions/configure-aws-credentials@${sha("a")}\n`;
    const b = `      - uses: aws-actions/configure-aws-credentials@${sha("b")} # v5.0.0\n`;
    expect(contentDigest(a)).toBe(contentDigest(b));
  });

  it("is unchanged by a pin bump on an action named by its full address (Forgejo, Gitea)", () => {
    const at = (c: string, tag: string) =>
      `      - uses: https://github.com/actions/checkout@${sha(c)} # ${tag}\n`;
    expect(contentDigest(at("a", "v7.0.1"))).toBe(contentDigest(at("b", "v7.1.0")));
    const otherHost = `      - uses: https://code.forgejo.org/actions/checkout@${sha("a")} # v7.0.1\n`;
    expect(contentDigest(otherHost)).not.toBe(contentDigest(at("a", "v7.0.1")));
  });

  it("is unchanged by an image's new tag and digest", () => {
    const bumped = workflow.replace(IMAGES.caddy.ref, `caddy:2.12.0-alpine@${digest("c")}`);
    expect(bumped).not.toBe(workflow);
    expect(contentDigest(bumped)).toBe(base);
  });

  it("is unchanged by CRLF line endings and by the marker line", () => {
    expect(contentDigest(workflow.replace(/\n/g, "\r\n"))).toBe(base);
    expect(contentDigest(stampMarker(file(workflow), "0.2.14").content)).toBe(base);
  });

  it("changes on any other edit", () => {
    expect(contentDigest(workflow.replace("echo hi", "echo bye"))).not.toBe(base);
    expect(contentDigest(workflow.replace("docker/login-action", "evil/login-action"))).not.toBe(
      base,
    );
    expect(contentDigest(`${workflow}# a comment\n`)).not.toBe(base);
  });
});

describe("stampMarker", () => {
  it("puts a # marker on the first line of a YAML file", () => {
    const stamped = stampMarker(file(workflow), "0.2.14");
    const [first, ...rest] = stamped.content.split("\n");
    expect(first).toBe(
      markerLine(
        {
          generator: "0.2.14",
          template: "gha-deploy",
          revision: 1,
          digest: contentDigest(workflow),
        },
        "#",
      ),
    );
    expect(rest.join("\n")).toBe(workflow);
    expect(stamped.path).toBe(".github/workflows/opscrew-deploy.yml");
    expect(stamped.kind).toBe("workflow");
  });

  it("replaces an existing marker instead of adding a second", () => {
    const once = stampMarker(file(workflow), "0.2.13").content;
    const twice = stampMarker(file(once), "0.2.14").content;
    expect(twice).toBe(stampMarker(file(workflow), "0.2.14").content);
    expect(twice.match(/opscrew: generator=/g)).toHaveLength(1);
  });

  it("keeps a shebang first and puts the marker second", () => {
    const script = "#!/usr/bin/env bash\nset -eu\necho deploy\n";
    const stamped = stampMarker(file(script, "opscrew/deploy/steps.sh"), "0.2.14").content;
    const lines = stamped.split("\n");
    expect(lines[0]).toBe("#!/usr/bin/env bash");
    expect(lines[1]).toMatch(/^# opscrew: generator=0\.2\.14 template=gha-deploy@1 /);
    expect(lines.slice(2).join("\n")).toBe("set -eu\necho deploy\n");
    const again = stampMarker(file(stamped, "opscrew/deploy/steps.sh"), "0.2.14").content;
    expect(again).toBe(stamped);
  });

  it("uses // for .mjs and .js files", () => {
    const code = "#!/usr/bin/env node\nconsole.log(1);\n";
    const mjs = stampMarker(file(code, "opscrew/check/check.mjs"), "0.2.14").content.split("\n");
    expect(mjs[0]).toBe("#!/usr/bin/env node");
    expect(mjs[1]).toMatch(/^\/\/ opscrew: generator=0\.2\.14 /);
    const js = stampMarker(file("console.log(1);\n", "x/check.js"), "0.2.14").content;
    expect(js).toMatch(/^\/\/ opscrew: /);
  });
});

describe("classifyCopy", () => {
  const rendered = stampMarker(file(workflow), "0.2.14").content;

  it("recognizes an untouched stamped copy, at any version not above the running one", () => {
    expect(classifyCopy(rendered, rendered)).toBe("recognized");
    const older = stampMarker(file(workflow.replace("echo hi", "echo old")), "0.2.13").content;
    expect(classifyCopy(older, rendered)).toBe("recognized");
    const dev = stampMarker(file(workflow), "0.2.14-dev.abc1234").content;
    expect(classifyCopy(dev, rendered)).toBe("recognized");
  });

  it("recognizes a stamped copy whose pins Dependabot bumped", () => {
    const bumped = rendered.replace(ACTIONS.login, `docker/login-action@${sha("b")} # v4.8.0`);
    expect(classifyCopy(bumped, rendered)).toBe("recognized");
  });

  it("calls a stamped copy with another body edited", () => {
    expect(classifyCopy(rendered.replace("echo hi", "echo mine"), rendered)).toBe("edited");
  });

  it("calls a copy whose marker digest was edited by hand edited", () => {
    const handEdited = rendered.replace(/digest=sha256:[0-9a-f]{64}/, `digest=${digest("f")}`);
    expect(classifyCopy(handEdited, rendered)).toBe("edited");
  });

  it("calls a copy from a newer generator newer", () => {
    const newer = stampMarker(file(workflow), "0.3.0").content;
    expect(classifyCopy(newer, rendered)).toBe("newer");
    const devRendered = stampMarker(file(workflow), "0.2.14-dev").content;
    expect(classifyCopy(stampMarker(file(workflow), "0.2.15").content, devRendered)).toBe("newer");
    expect(classifyCopy(stampMarker(file(workflow), "0.2.14").content, devRendered)).toBe(
      "recognized",
    );
  });

  it("recognizes an unmarked copy equal to the render after pins, else unknown", () => {
    expect(classifyCopy(workflow, rendered)).toBe("recognized");
    const bumped = workflow.replace(ACTIONS.login, `docker/login-action@${sha("b")} # v4.8.0`);
    expect(classifyCopy(bumped, rendered)).toBe("recognized");
    expect(classifyCopy(workflow.replace("echo hi", "echo mine"), rendered)).toBe("unknown");
  });

  it("treats a mangled marker as no marker", () => {
    const mangled = rendered.replace("template=gha-deploy@1", "template=gha-deploy");
    expect(classifyCopy(mangled, rendered)).toBe("recognized");
    expect(classifyCopy(mangled.replace("echo hi", "echo mine"), rendered)).toBe("unknown");
  });
});

describe("TEMPLATE_REVISIONS", () => {
  it("lists every template at its current revision", () => {
    expect(TEMPLATE_REVISIONS).toEqual({
      "gha-deploy": 30,
      "gha-preview": 4,
      "gha-check": 3,
      "gha-outside-check": 1,
      "gha-portainer": 8,
      "gha-own-swarm": 2,
      "gha-cloudflare-workers": 3,
      "gha-pages": 2,
      "gha-hosting": 2,
      "gha-sftp": 4,
      "gitlab-deploy": 29,
      "gitlab-root": 1,
      "forgejo-gitea-deploy": 36,
      "azure-pipelines-deploy": 30,
      "bitbucket-deploy": 29,
      "deploy-steps": 36,
      "encrypted-reader": 1,
      "check-script": 14,
      "linuxgsm-ports": 3,
      "gha-kubernetes": 2,
      "gitlab-kubernetes": 2,
    });
  });
});

describe("sameVersion", () => {
  const marker = (generator: string, template: string, revision: number) => ({
    generator,
    template,
    revision,
    digest: `sha256:${"0".repeat(64)}`,
  });
  const NOW = "0.2.18";
  const now = (template: TemplateId, generator = NOW) =>
    marker(generator, template, TEMPLATE_REVISIONS[template]);

  it("takes files of one template for one version when their revision is the same", () => {
    const step = marker("0.2.15", "deploy-steps", 14);
    expect(sameVersion(step, marker("0.2.17", "deploy-steps", 14), NOW)).toBe(true);
    expect(sameVersion(step, marker("0.2.14", "deploy-steps", 2), NOW)).toBe(false);
  });

  it("tells a workflow of one release from the scripts of another", () => {
    const old = marker("0.2.14", "gha-deploy", 2);
    expect(sameVersion(old, marker("0.2.14", "deploy-steps", 2), NOW)).toBe(true);
    expect(sameVersion(old, now("deploy-steps"), NOW)).toBe(false);
    expect(sameVersion(now("gha-deploy"), marker("0.2.14", "deploy-steps", 2), NOW)).toBe(false);
    expect(sameVersion(now("gha-deploy"), now("deploy-steps"), NOW)).toBe(true);
  });

  it("doesn't take a file whose content a later release left as it was for a mix", () => {
    expect(
      sameVersion(marker("0.2.15", "gha-deploy", 10), marker("0.2.17", "deploy-steps", 14), NOW),
    ).toBe(true);
  });

  it("says nothing against versions it doesn't know", () => {
    expect(
      sameVersion(marker("0.1.9", "gha-deploy", 1), marker("0.1.8", "deploy-steps", 1), NOW),
    ).toBe(true);
  });
});
