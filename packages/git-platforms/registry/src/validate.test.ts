import type { GitPlatformDefinition } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { forgejoDefinition, giteaDefinition } from "@opscrew/git-forgejo-gitea";
import { definition as github } from "@opscrew/git-github";
import { definition as gitlab } from "@opscrew/git-gitlab";
import { describe, expect, it } from "vitest";
import { validateGitPlatform } from "./validate";

describe("validateGitPlatform", () => {
  it("accepts every built-in git platform definition", () => {
    expect(validateGitPlatform(github)).toBe(github);
    expect(validateGitPlatform(gitlab)).toBe(gitlab);
    expect(validateGitPlatform(forgejoDefinition)).toBe(forgejoDefinition);
    expect(validateGitPlatform(giteaDefinition)).toBe(giteaDefinition);
  });

  it("refuses a wrong contract version", () => {
    expect(() =>
      validateGitPlatform({
        ...github,
        contractVersion: 99 as unknown as GitPlatformDefinition["contractVersion"],
      }),
    ).toThrow(OpsCrewError);
  });

  it("refuses a bad platform id, cicdProvider, or registryId", () => {
    for (const badId of ["", "GitHub", "1github", "git_hub"]) {
      expect(() => validateGitPlatform({ ...github, id: badId })).toThrow(OpsCrewError);
      expect(() => validateGitPlatform({ ...github, cicdProvider: badId })).toThrow(OpsCrewError);
      expect(() => validateGitPlatform({ ...github, registryId: badId })).toThrow(OpsCrewError);
    }
  });

  it("refuses an empty displayName or blank texts", () => {
    expect(() => validateGitPlatform({ ...github, displayName: "" })).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({ ...github, texts: { ...github.texts, remoteFixHint: "" } }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({ ...github, texts: { ...github.texts, tokenFixHint: "" } }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({ ...github, texts: { ...github.texts, changeRequestNoun: "" } }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({ ...github, texts: { ...github.texts, pipelineNoun: "" } }),
    ).toThrow(OpsCrewError);
  });

  it("refuses a change request text without a usable limit, or hidden in an unknown way", () => {
    for (const wrong of [
      { maxLength: 0 },
      { maxLength: 100 },
      { undocumented: "" },
      { comments: "none" },
      { folds: undefined },
    ]) {
      const changeRequestText = { ...github.changeRequestText, ...wrong };
      expect(
        () => validateGitPlatform({ ...github, changeRequestText } as typeof github),
        JSON.stringify(wrong),
      ).toThrow(OpsCrewError);
    }
  });

  it("refuses empty credentials.envVars or blank env var names", () => {
    expect(() =>
      validateGitPlatform({
        ...github,
        credentials: { ...github.credentials, envVars: [] },
      }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({
        ...github,
        credentials: { ...github.credentials, envVars: [""] },
      }),
    ).toThrow(OpsCrewError);
  });

  it("refuses a token rule without the /g flag", () => {
    expect(() =>
      validateGitPlatform({
        ...github,
        credentials: {
          ...github.credentials,
          tokenRules: [
            {
              id: "bad-token",
              title: "Bad token",
              severity: "critical",
              pattern: /ghp_[A-Za-z0-9]{36}/,
              description: "Missing global flag.",
              sample: "ghp_{{alnum:36}}",
            },
          ],
        },
      }),
    ).toThrow(/must use the \/g flag/);
  });

  it("refuses non-function hooks", () => {
    expect(() =>
      validateGitPlatform({
        ...github,
        parseRemote: "bad" as unknown as GitPlatformDefinition["parseRemote"],
      }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({
        ...github,
        containerImage: "bad" as unknown as GitPlatformDefinition["containerImage"],
      }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({
        ...github,
        resolveToken: "bad" as unknown as GitPlatformDefinition["resolveToken"],
      }),
    ).toThrow(OpsCrewError);
    expect(() =>
      validateGitPlatform({
        ...github,
        createConnector: "bad" as unknown as GitPlatformDefinition["createConnector"],
      }),
    ).toThrow(OpsCrewError);
  });

  it("refuses a wrong wording, planning, run list or machines", () => {
    const wrong: Record<string, unknown>[] = [
      { wording: { remoteDetail: "text" } },
      { wording: { sharedSecrets: { environment: "", consent: () => "", limit: "x" } } },
      { planning: { hostVariable: "gitlab host" } },
      { planning: { externalRegistry: "maybe" } },
      { planning: { ownPool: false } },
      { runs: { wholeRepository: true } },
      { runs: { ownId: 7 } },
      { machines: "" },
    ];
    for (const fields of wrong) {
      expect(
        () => validateGitPlatform({ ...github, ...fields } as GitPlatformDefinition),
        JSON.stringify(fields),
      ).toThrow(OpsCrewError);
    }
  });
});
