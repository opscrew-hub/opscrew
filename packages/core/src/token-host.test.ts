import { describe, expect, it } from "vitest";
import { fakeSecret } from "./testing";
import { envTokenFor, webHostOf } from "./token-host";

const TOKEN = fakeSecret("generic-password", "token-host");
const RULE = { displayName: "GitLab", defaultHost: "gitlab.com", hostVariable: "GITLAB_HOST" };
const get = (env: Record<string, string>, host?: string) =>
  envTokenFor(env, ["GITLAB_TOKEN", "GL_TOKEN"], RULE, host);

describe("webHostOf", () => {
  it("gives an SSH host the https port of the user's setting for the same host alone", () => {
    expect(webHostOf("git.example.com", "https://Git.Example.com:8443/")).toBe(
      "git.example.com:8443",
    );
    expect(webHostOf("git.example.com", "git.example.com")).toBe("git.example.com");
    for (const setting of [undefined, " ", "example.com:8443", "git.example.com.org:8443"]) {
      expect(webHostOf("git.example.com", setting)).toBe("git.example.com");
    }
  });
});

describe("envTokenFor", () => {
  it("gives the token for the default host and the one the user set", () => {
    expect(get({ GITLAB_TOKEN: ` ${TOKEN} ` })).toBe(TOKEN);
    expect(get({ GITLAB_TOKEN: " ", GL_TOKEN: TOKEN }, "gitlab.com")).toBe(TOKEN);
    const own = { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "https://Git.Example.com/" };
    expect(get(own, "git.example.com")).toBe(TOKEN);
    expect(get(own, "git.example.com:8443")).toBe(TOKEN);
    expect(get({}, "gitlab.example.com")).toBeUndefined();
  });

  it("stops for any other host, naming the setting and never the token", () => {
    for (const [env, host] of [
      [{ GL_TOKEN: TOKEN }, "gitlab.example.com"],
      [{ GL_TOKEN: TOKEN, GITLAB_HOST: "git.example.com" }, "gitlab.example.com"],
      [{ GL_TOKEN: TOKEN, GITLAB_HOST: "git.example.com:8443" }, "git.example.com:9443"],
      [{ GL_TOKEN: TOKEN }, "gitlab.com.example.com"],
    ] as const) {
      let error: unknown;
      try {
        get(env, host);
      } catch (caught) {
        error = caught;
      }
      expect(error, host).toMatchObject({
        code: "CREDENTIALS_MISSING",
        message: expect.stringContaining(
          `GL_TOKEN is set, but nothing says that it is for ${host}`,
        ),
        hint: expect.stringContaining(`set GITLAB_HOST=${host}`),
      });
      expect(JSON.stringify(error)).not.toContain(TOKEN);
    }
  });
});
