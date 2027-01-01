import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { FakeRegistry } from "./__fixtures__/pipelines";
import { checkRegistryLogin } from "./registry-login";

const TOKEN = fakeSecret("generic-password", "registry-login");
const SESSION = fakeSecret("generic-password", "registry-session");

function world(image = "registry.example.com/acme/web") {
  const registry = new FakeRegistry();
  registry.login = `acme:${TOKEN}`;
  registry.session = SESSION;
  const redactor = new Redactor();
  const check = (token = TOKEN) =>
    checkRegistryLogin({ fetch: registry.fetch, redactor }, { image, user: "acme", token });
  return { registry, redactor, check };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  expect((error as Error).message).not.toContain(TOKEN);
  return error as OpsCrewError;
}

describe("checkRegistryLogin", () => {
  it("asks for a token, starts an upload, cancels it and looks for the image", async () => {
    const { registry, redactor, check } = world();
    await check();
    expect(registry.asked).toEqual([
      "GET registry.example.com/v2/",
      "GET auth.example.com/token?service=registry.example.com&scope=repository%3Aacme%2Fweb%3Apull%2Cpush",
      "POST registry.example.com/v2/acme/web/blobs/uploads/",
      "DELETE registry.example.com/v2/acme/web/blobs/uploads/upload-1?state=x",
      "HEAD registry.example.com/v2/acme/web/manifests/latest",
    ]);
    expect(redactor.redact(`got ${SESSION}`)).not.toContain(SESSION);
  });

  it("takes an image that isn't there yet, a Basic login, and Docker Hub's own API address", async () => {
    const first = world("docker.io/acme/web");
    first.registry.pull = 404;
    first.registry.challenge = 'Basic realm="registry"';
    await first.check();
    expect(first.registry.asked).toContain("POST registry-1.docker.io/v2/acme/web/blobs/uploads/");
    expect(first.registry.asked.join()).not.toContain("auth.example.com");
  });

  it.each<[string, (r: FakeRegistry) => void, string]>([
    ["the login", (r) => Object.assign(r, { login: "acme:other" }), "refused the new login"],
    ["a push", (r) => Object.assign(r, { push: 403 }), "doesn't let the new login push"],
    ["a push by 401", (r) => Object.assign(r, { push: 401 }), "doesn't let the new login push"],
    ["a pull", (r) => Object.assign(r, { pull: 403 }), "doesn't let the new login pull"],
  ])("says that the registry refuses %s", async (_what, change, said) => {
    const { registry, check } = world();
    change(registry);
    const error = await failure(check());
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.message).toContain(said);
  });

  it.each<[string, (r: FakeRegistry) => void, string]>([
    ["doesn't answer", (r) => Object.assign(r, { down: true }), "it didn't answer"],
    ["fails", (r) => Object.assign(r, { push: 500 }), "got 500"],
    ["redirects", (r) => Object.assign(r, { push: 307 }), "got 307"],
    [
      "sends the login over plain HTTP",
      (r) => Object.assign(r, { challenge: 'Bearer realm="http://auth.example.com/token"' }),
      "no https address",
    ],
  ])("can't tell when the registry %s", async (_what, change, said) => {
    const { registry, check } = world();
    change(registry);
    const error = await failure(check());
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain(said);
    expect(registry.asked.filter((ask) => ask.includes("auth.example.com")).length).toBeLessThan(2);
  });
});
