import type { DeployPlan } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { previewWorkflowPath, renderPreviewWorkflow } from "../workflow/preview";
import {
  DIGEST,
  gitlabPlan,
  JOB_TOKEN,
  type Project,
  runJob,
  serverOf,
} from "./__fixtures__/gitlab";
import { envFor, previewPlan } from "./__fixtures__/plans";
import { commit, PreviewServer, shWorks, TOKEN } from "./__fixtures__/server";
import { previewRecipeDir, previewTemplatePlan, renderPreviewRecipe } from "./index";

describe.skipIf(!shWorks())("a merge request's preview on GitLab (#800)", () => {
  let server: PreviewServer | undefined;
  afterEach(() => {
    server?.remove();
    server = undefined;
  });

  it.each<[string, Project, string]>([
    [
      "a project of a group",
      {
        path: "acme/shop",
        host: "gitlab.com",
        registry: "registry.gitlab.com",
        plan: gitlabPlan(),
      },
      "registry.gitlab.com/acme/shop",
    ],
    [
      "a project in a subgroup, with capitals and the other characters a path may have",
      {
        path: "Acme_Inc/web.team/Shop-App",
        host: "gitlab.com",
        registry: "registry.gitlab.com",
        plan: gitlabPlan(),
      },
      "registry.gitlab.com/acme_inc/web.team/shop-app",
    ],
    [
      "a further app",
      {
        path: "acme/shop",
        host: "gitlab.com",
        registry: "registry.gitlab.com",
        plan: gitlabPlan({ key: "admin" }),
      },
      "registry.gitlab.com/acme/shop/admin",
    ],
    [
      "a self-managed GitLab whose registry has a port",
      {
        path: "acme/web/shop",
        host: "gitlab.example.com",
        registry: "gitlab.example.com:5050",
        plan: gitlabPlan({ registryHost: "gitlab.example.com:5050" }),
      },
      "gitlab.example.com:5050/acme/web/shop",
    ],
    [
      "a self-managed GitLab whose registry has its own name",
      {
        path: "acme/shop",
        host: "gitlab.example.com",
        registry: "registry.example.com",
        plan: gitlabPlan({ registryHost: "registry.example.com" }),
      },
      "registry.example.com/acme/shop",
    ],
  ])("starts and goes for %s", (_what, project, image) => {
    server = serverOf(project);
    const up = runJob(server, project, "preview_up");
    const log = server.read(`${server.preview(42)}/up.log`);
    expect(up.status, `${up.stdout}\n${up.stderr}\n${log}`).toBe(0);
    const { random } = server.previewFields(42);
    const address = `pr-42-${random}.example.net`;
    expect(up.stdout).toContain(`opscrew-preview: running ${address}\n`);
    expect(up.log).toContain(`ssh up 42 ${image}@sha256:${DIGEST} ${commit("c")}\n`);

    // The server logs in to the image's own registry, as a job token does, and pulls that image.
    const host = image.slice(0, image.indexOf("/"));
    const calls = server.state("docker.log").split("\n");
    expect(calls.filter((line) => line.startsWith("docker login"))).toEqual([
      `docker login ${host} -u gitlab-ci-token --password-stdin`,
    ]);
    expect(server.previewFields(42)).toMatchObject({
      state: "running",
      digest: `sha256:${DIGEST}`,
      commit: commit("c"),
    });
    expect(server.read(`${server.preview(42)}/.docker/config.json`)).toBeUndefined();

    // What others read: the address in the job's artifact and its dotenv report.
    expect(JSON.parse(server.read(`${up.job}/opscrew-preview.json`) ?? "")).toEqual({
      url: `https://${address}`,
      state: "running",
      mr: 42,
      commit: commit("c"),
      app: project.plan.app.name,
    });
    expect(server.read(`${up.job}/preview.env`)).toBe(
      `PREVIEW_URL=https://${address}\nPREVIEW_STATE=running\n`,
    );

    const down = runJob(server, project, "preview_down");
    expect(down.status, `${down.stdout}\n${down.stderr}`).toBe(0);
    expect(down.stdout).toBe("opscrew-preview: removed 42\n");
    expect(server.read(`${server.preview(42)}/.preview`)).toBeUndefined();
    for (const text of [up.stdout, up.stderr, up.log, log ?? "", down.stdout]) {
      expect(text).not.toContain(JOB_TOKEN);
    }
  });

  it("refuses every image but the recipe's own, and changes nothing", () => {
    const plan = gitlabPlan({ registryHost: "gitlab.example.com:5050" });
    const image = "gitlab.example.com:5050/acme/web/shop";
    server = new PreviewServer(plan, { repository: "acme/web/shop", imageName: image });
    const digest = `sha256:${DIGEST}`;
    const before = server.tree();
    for (const [name, rule] of [
      // Another project whose name starts the same, or one inside or above it.
      [`${image}-evil@${digest}`, "image"],
      [`${image}2@${digest}`, "image"],
      [`${image}/evil@${digest}`, "image"],
      [`gitlab.example.com:5050/acme/web@${digest}`, "image"],
      [`gitlab.example.com:5050/acme/web/../evil@${digest}`, "image"],
      [`gitlab.example.com:5050/acme/web/shop/../evil@${digest}`, "image"],
      // Another registry, or the same host's other port.
      [`gitlab.example.com/acme/web/shop@${digest}`, "image"],
      [`gitlab.example.com:5051/acme/web/shop@${digest}`, "image"],
      [`ghcr.io/acme/web/shop@${digest}`, "image"],
      [`evil.example.com/${image}@${digest}`, "image"],
      // No digest, a short one, two, or a tag beside it.
      [image, "image"],
      [`${image}:mr-42`, "image"],
      [`${image}:mr-42@${digest}`, "image"],
      [`${image}@sha256:${"d".repeat(63)}`, "image"],
      [`${image}@${digest}@${digest}`, "image"],
      // What a shell or another line could make of it.
      [`${image}@${digest}\nup`, "request"],
      [`${image}@${digest};id`, "request"],
      [`$(id)@${digest}`, "request"],
    ] as const) {
      expect(
        server.run({ key: `up 42 ${name} ${commit("c")}`, stdin: TOKEN }),
        JSON.stringify(name),
      ).toMatchObject({ status: 2, stdout: `opscrew-preview: refused ${rule}\n` });
    }
    expect(server.tree()).toEqual(before);
  });
});

describe("the preview recipe of a project on GitLab (#800)", () => {
  const settingsOf = (plan: DeployPlan, repository: string, imageName: string) =>
    renderPreviewRecipe(plan, { repository, imageName, env: envFor(previewTemplatePlan(plan)) })
      .find((file) => file.path === `${previewRecipeDir(plan)}/settings.env`)
      ?.content.split("\n");

  it("names the project, its merge requests and the image in its own registry", () => {
    const plan = gitlabPlan();
    const image = "gitlab.example.com:5050/acme/web/shop";
    const settings = settingsOf(plan, "Acme/web/shop", image);
    expect(settings?.[0]).toBe(
      "# The bounds of the previews of Acme/web/shop's merge requests, from opscrew/environments/preview/plan.yaml:",
    );
    expect(settings).toContain(`IMAGE_NAME=${image}`);
    const deep = Array.from({ length: 20 }, (_, i) => `g${i}`).join("/");
    expect(
      settingsOf(plan, `acme/${deep}/shop`, `registry.gitlab.com/acme/${deep}/shop/docs`),
    ).toContain(`IMAGE_NAME=registry.gitlab.com/acme/${deep}/shop/docs`);
  });

  it("refuses a name GitLab's registry can't have, and a path GitLab can't", () => {
    const plan = gitlabPlan();
    const image = "registry.gitlab.com/acme/shop";
    for (const name of [
      "registry.gitlab.com/shop",
      "registry.gitlab.com/Acme/shop",
      "registry.gitlab.com/acme/../shop",
      "registry.gitlab.com/acme/./shop",
      "registry.gitlab.com//acme/shop",
      "registry.gitlab.com/acme/shop/",
      "registry.gitlab.com/acme/.shop",
      "registry.gitlab.com/acme/shop-",
      "registry.gitlab.com/acme/shop:mr-1",
      `registry.gitlab.com/acme/shop@sha256:${DIGEST}`,
      // Docker reads a first part without a dot or a port as a name on Docker Hub.
      "registry/acme/shop",
      "-registry.gitlab.com/acme/shop",
      "registry.gitlab.com:/acme/shop",
      "registry.gitlab.com:port/acme/shop",
      "https://registry.gitlab.com/acme/shop",
      "registry.gitlab.com/acme/shop\n",
      "registry.gitlab.com/acme/shop\nCAP=20",
      "registry.gitlab.com/acme/shop;id",
      "registry.gitlab.com/acme/$(id)",
      "registry.gitlab.com/acme/shop evil",
    ]) {
      expect(() => settingsOf(plan, "acme/shop", name), JSON.stringify(name)).toThrow(
        "is not one in a GitLab container registry",
      );
    }
    for (const path of [
      "shop",
      "acme/shop/",
      "acme//shop",
      "acme/../shop",
      "acme/.shop",
      "acme/shop\nCAP=20",
      "acme/shop's",
    ]) {
      expect(() => settingsOf(plan, path, image), JSON.stringify(path)).toThrow(
        "is not a GitLab project's path",
      );
    }
    // GitHub's recipe takes GHCR's names alone, as before.
    expect(() => settingsOf(previewPlan(), "example-org/example-app", image)).toThrow(
      "is not a GHCR image's",
    );
  });
});

describe("the preview pipeline of a project on GitLab (#800)", () => {
  it("is the environment's own file with the previews' jobs alone", () => {
    for (const [key, suffix] of [
      [undefined, "preview"],
      ["admin", "admin-preview"],
    ] as const) {
      const plan = gitlabPlan(key === undefined ? {} : { key });
      const file = renderPreviewWorkflow(plan, testContext());
      expect(file.path).toBe(`.gitlab/opscrew-deploy-${suffix}.yml`);
      expect(previewWorkflowPath(plan)).toBe(file.path);
      const jobs = parse(file.content) as Record<string, Record<string, unknown>>;
      // No job of the environment itself: it runs no app, and only a merge request's jobs get its
      // variables, so each push to the branch would fail.
      expect(Object.keys(jobs)).toEqual([`preview_up-${suffix}`, `preview_down-${suffix}`]);
      const down = jobs[`preview_down-${suffix}`];
      // GitLab starts it when the merge request ends: until then it holds up neither the pipeline
      // nor the merge, and it can run after a preview that failed to start.
      expect(down?.needs).toEqual([]);
      expect((down?.rules as unknown[]).at(-1)).toEqual({
        if: "$CI_MERGE_REQUEST_IID && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID",
        when: "manual",
        allow_failure: true,
      });
    }
  });
});
