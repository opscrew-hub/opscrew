import { describe, expect, it } from "vitest";
import { CANCEL, ScriptedPrompts } from "./__fixtures__/harness";
import { createEnvBatchPrompt, createEnvPrompt } from "./env-prompt";

/** prod's own local file. */
const PROD = { environment: "prod", localFile: ".env" };

const question = (localValueAvailable: boolean, secret = true) => ({
  name: "STRIPE_SECRET_KEY",
  secret,
  ...PROD,
  localValueAvailable,
});

describe("createEnvPrompt", () => {
  it("offers to keep the value OpsCrew has from an earlier run first (048)", async () => {
    const prompts = new ScriptedPrompts(["keep", "keep"]);
    const ask = createEnvPrompt(prompts, "");
    expect(await ask({ ...question(false), keptValueAvailable: true })).toEqual({ keep: true });
    expect(prompts.calls[0]?.options?.map((o) => o.label)).toEqual([
      "Keep the value OpsCrew stored at an earlier run",
      "Type a different value for production",
      "Leave it unset",
    ]);
    expect(prompts.calls[0]?.initial).toBe("keep");
    expect(await ask({ ...question(true), keptValueAvailable: true })).toEqual({ keep: true });
    expect(prompts.calls[1]?.options?.map((o) => o.value)).toEqual([
      "keep",
      "use-local",
      "type",
      "skip",
    ]);
  });

  it("offers the local .env value and returns the choice", async () => {
    const prompts = new ScriptedPrompts(["use-local", "skip"]);
    const ask = createEnvPrompt(prompts, "");
    expect(await ask(question(true))).toEqual({ useLocal: true });
    expect(await ask(question(true))).toEqual({ skip: true });
    expect(prompts.calls[0]?.options?.map((o) => o.value)).toEqual(["use-local", "type", "skip"]);
    expect(prompts.calls[0]?.message).toBe("Production value for STRIPE_SECRET_KEY");
    expect(prompts.calls[0]?.options?.map((o) => o.label)).toEqual([
      "Use the value from your local .env",
      "Type a different value for production",
      "Leave it unset",
    ]);
  });

  it("names another environment and its own file, never production or .env", async () => {
    const prompts = new ScriptedPrompts(["type", "typed-secret", ""]);
    const ask = createEnvPrompt(prompts, "");
    const staging = { environment: "staging", localFile: ".env.staging" };
    expect(await ask({ ...question(true), ...staging })).toEqual({ value: "typed-secret" });
    expect(prompts.calls[0]?.message).toBe(
      "Value for STRIPE_SECRET_KEY in the staging environment",
    );
    expect(prompts.calls[0]?.options?.map((o) => o.label)).toEqual([
      "Use the value from your local .env.staging",
      "Type a different value for the staging environment",
      "Leave it unset",
    ]);
    expect(prompts.calls[1]?.message).toBe(
      "Value for STRIPE_SECRET_KEY in the staging environment (leave empty to skip)",
    );
    expect(await ask({ ...question(false), ...staging })).toEqual({ skip: true });
    expect(JSON.stringify(prompts.calls)).not.toMatch(/Production|local \.env"/);
  });

  it("asks secrets with the masked prompt and plain values with text; empty skips", async () => {
    const prompts = new ScriptedPrompts(["type", "typed-secret", "plain-value", ""]);
    const ask = createEnvPrompt(prompts, "");
    expect(await ask(question(true))).toEqual({ value: "typed-secret" });
    expect(prompts.calls[1]).toEqual({
      kind: "password",
      message: "Production value for STRIPE_SECRET_KEY (leave empty to skip)",
    });
    expect(await ask(question(false, false))).toEqual({ value: "plain-value" });
    expect(await ask(question(false, false))).toEqual({ skip: true });
    expect(prompts.calls.map((call) => call.kind)).toEqual(["select", "password", "text", "text"]);
  });

  it("says a variable with a default in the code is optional and keeps the default on empty", async () => {
    const prompts = new ScriptedPrompts(["", "skip"]);
    const ask = createEnvPrompt(prompts, "");
    const debug = { name: "DJANGO_DEBUG", secret: false, optional: true, ...PROD };
    expect(await ask({ ...debug, localValueAvailable: false })).toEqual({ skip: true });
    expect(prompts.calls[0]?.message).toBe(
      "Production value for DJANGO_DEBUG (optional: leave empty to keep the app's default)",
    );
    expect(await ask({ ...debug, localValueAvailable: true })).toEqual({ skip: true });
    expect(prompts.calls[1]?.message).toBe("Production value for DJANGO_DEBUG (optional)");
    expect(prompts.calls[1]?.options?.[2]?.label).toBe("Leave it unset and keep the app's default");
  });

  it("stops with a refusal when the user cancels", async () => {
    const ask = createEnvPrompt(new ScriptedPrompts([CANCEL]), " --app docs --env staging");
    await expect(ask(question(false))).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringContaining("`opscrew provision --app docs --env staging` again"),
    });
  });
});

describe("createEnvBatchPrompt (#202)", () => {
  const q = (
    name: string,
    opts: {
      secret?: boolean;
      optional?: boolean;
      keptValueAvailable?: true;
      localValueAvailable?: boolean;
    } = {},
  ) => ({
    name,
    secret: opts.secret ?? false,
    ...PROD,
    localValueAvailable: opts.localValueAvailable ?? false,
    ...(opts.keptValueAvailable ? { keptValueAvailable: true as const } : {}),
    ...(opts.optional !== undefined ? { optional: opts.optional } : {}),
  });

  it("re-provision defaults to keeping stored values and optional defaults in one step", async () => {
    const out: string[] = [];
    const prompts = new ScriptedPrompts(["keep-all"]);
    const askBatch = createEnvBatchPrompt(prompts, "", (text) => out.push(text));
    const result = await askBatch(
      [
        q("STRIPE_SECRET_KEY", {
          secret: true,
          keptValueAvailable: true,
          localValueAvailable: true,
        }),
        q("OPT_FEATURE_FLAG", { optional: true }),
        q("OPT_TIMEOUT", { optional: true }),
      ],
      { hasRecordedValues: true },
    );
    expect(result).toEqual({
      STRIPE_SECRET_KEY: { keep: true },
      OPT_FEATURE_FLAG: { skip: true },
      OPT_TIMEOUT: { skip: true },
    });
    expect(prompts.calls).toHaveLength(1);
    expect(prompts.calls[0]?.initial).toBe("keep-all");
    expect(out.join("")).toContain("opscrew values set <NAME>");
    expect(out.join("")).toContain("opscrew vars");
  });

  it("re-provision keep-all only asks brand-new required variables then shows summary", async () => {
    const out: string[] = [];
    const prompts = new ScriptedPrompts(["keep-all", "new-secret-val", "confirm"]);
    const askBatch = createEnvBatchPrompt(prompts, "", (text) => out.push(text));
    const result = await askBatch(
      [
        q("STRIPE_SECRET_KEY", { secret: true, keptValueAvailable: true }),
        q("NEW_REQUIRED_TOKEN", { secret: true }),
        q("OPT_DEBUG", { optional: true }),
      ],
      { hasRecordedValues: true },
    );
    expect(result).toEqual({
      STRIPE_SECRET_KEY: { keep: true },
      NEW_REQUIRED_TOKEN: { value: "new-secret-val" },
      OPT_DEBUG: { skip: true },
    });
    expect(prompts.calls.map((c) => c.kind)).toEqual(["select", "password", "select"]);
    // Secret value must NEVER appear in printed summary or prompt messages.
    expect(out.join("")).not.toContain("new-secret-val");
    expect(out.join("")).toContain("NEW_REQUIRED_TOKEN: set (secret, masked)");
  });

  it("re-provision edit-some lets the user pick specific variables via multiselect", async () => {
    const prompts = new ScriptedPrompts(["edit-some", ["OPT_TIMEOUT"], "30", "confirm"]);
    const askBatch = createEnvBatchPrompt(prompts, "");
    const result = await askBatch(
      [
        q("STRIPE_SECRET_KEY", { secret: true, keptValueAvailable: true }),
        q("OPT_TIMEOUT", { optional: true }),
      ],
      { hasRecordedValues: true },
    );
    expect(result).toEqual({
      STRIPE_SECRET_KEY: { keep: true },
      OPT_TIMEOUT: { value: "30" },
    });
    expect(prompts.calls.map((c) => c.kind)).toEqual(["select", "multiselect", "text", "select"]);
  });

  it("supports going back to the previous variable and editing/unsetting from the summary", async () => {
    const out: string[] = [];
    const prompts = new ScriptedPrompts([
      // review-all
      "review-all",
      // Var 1 (API_KEY): type "wrong-first"
      "wrong-first",
      // Var 2 (WEBHOOK_SECRET): go back!
      "back",
      // Var 1 again (API_KEY, index 0): direct password prompt -> "fixed-first"
      "fixed-first",
      // Var 2 (WEBHOOK_SECRET): type -> "hook-secret"
      "type",
      "hook-secret",
      // Summary: edit API_KEY -> type "edited-secret"
      "edit",
      "API_KEY",
      "edited-secret",
      // Summary: unset WEBHOOK_SECRET
      "unset",
      "WEBHOOK_SECRET",
      // Summary: confirm
      "confirm",
    ]);
    const askBatch = createEnvBatchPrompt(prompts, "", (text) => out.push(text));
    const result = await askBatch(
      [q("API_KEY", { secret: true }), q("WEBHOOK_SECRET", { secret: true })],
      { hasRecordedValues: true },
    );
    expect(result).toEqual({
      API_KEY: { value: "edited-secret" },
      WEBHOOK_SECRET: { skip: true },
    });
    const combinedOutput = `${out.join("")}${JSON.stringify(prompts.calls)}`;
    for (const secret of ["wrong-first", "fixed-first", "hook-secret", "edited-secret"]) {
      expect(combinedOutput).not.toContain(secret);
    }
  });

  it("first-time provision with optional variables defaults to required-only", async () => {
    const prompts = new ScriptedPrompts(["required-only", "my-api-key", "confirm"]);
    const askBatch = createEnvBatchPrompt(prompts, "");
    const result = await askBatch(
      [
        q("API_KEY", { secret: true }),
        q("OPT_A", { optional: true }),
        q("OPT_B", { optional: true }),
      ],
      { hasRecordedValues: false },
    );
    expect(result).toEqual({
      API_KEY: { value: "my-api-key" },
      OPT_A: { skip: true },
      OPT_B: { skip: true },
    });
    expect(prompts.calls[0]?.initial).toBe("required-only");
    expect(prompts.calls).toHaveLength(3);
  });

  it("first-time provision with a single required variable asks directly without summary friction", async () => {
    const prompts = new ScriptedPrompts(["single-secret"]);
    const askBatch = createEnvBatchPrompt(prompts, "");
    const result = await askBatch([q("STRIPE_SECRET_KEY", { secret: true })], {
      hasRecordedValues: false,
    });
    expect(result).toEqual({ STRIPE_SECRET_KEY: { value: "single-secret" } });
    expect(prompts.calls).toEqual([
      {
        kind: "password",
        message: "Production value for STRIPE_SECRET_KEY (leave empty to skip)",
      },
    ]);
  });

  it("throws APPROVAL_REFUSED when cancelled at mode select or summary", async () => {
    const askBatch = createEnvBatchPrompt(new ScriptedPrompts([CANCEL]), " --env staging");
    await expect(
      askBatch([q("API_KEY", { secret: true })], { hasRecordedValues: true }),
    ).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringContaining("`opscrew provision --env staging` again"),
    });
  });

  it("masks APP_KEYS and APP_PREVIOUS_KEYS in interactive prompts and summaries while prompting DB_FOREIGN_KEYS as plain text (#487)", async () => {
    const appKeysMarker = "synthetic-app-keys-marker-01";
    const previousKeysMarker = "synthetic-prev-keys-marker-02";
    const out: string[] = [];
    const prompts = new ScriptedPrompts([
      appKeysMarker,
      "type",
      previousKeysMarker,
      "type",
      "true",
      "confirm",
    ]);
    const askBatch = createEnvBatchPrompt(prompts, "", (text) => out.push(text));
    const result = await askBatch(
      [
        q("APP_KEYS", { secret: true }),
        q("APP_PREVIOUS_KEYS", { secret: true }),
        q("DB_FOREIGN_KEYS", { secret: false }),
      ],
      { hasRecordedValues: false },
    );
    expect(result).toEqual({
      APP_KEYS: { value: appKeysMarker },
      APP_PREVIOUS_KEYS: { value: previousKeysMarker },
      DB_FOREIGN_KEYS: { value: "true" },
    });
    expect(prompts.calls.map((c) => c.kind)).toEqual([
      "password",
      "select",
      "password",
      "select",
      "text",
      "select",
    ]);
    const summary = out.join("");
    expect(summary).toContain("APP_KEYS: set (secret, masked)");
    expect(summary).toContain("APP_PREVIOUS_KEYS: set (secret, masked)");
    expect(summary).toContain("DB_FOREIGN_KEYS: set");
    const combined = `${summary}${JSON.stringify(prompts.calls)}`;
    expect(combined).not.toContain(appKeysMarker);
    expect(combined).not.toContain(previousKeysMarker);
  });
});
