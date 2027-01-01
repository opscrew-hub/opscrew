import { describe, expect, it } from "vitest";
import {
  ageArmor,
  dotenvxFile,
  dotenvxValue,
  gitCryptBlob,
  openPgpMessage,
  sopsDotenv,
  sopsValue,
} from "./fixtures";
import { encryptedFile } from "./recognise";
import { ENCRYPTION_TOOLS, type EncryptionTool } from "./tools";

/** A dotenv file of each tool, as Git has it, read as UTF-8. */
const FILES: Readonly<Record<EncryptionTool, { path: string; text: string }>> = {
  SOPS: { path: ".env.production", text: sopsDotenv({ API_KEY: sopsValue("one") }) },
  dotenvx: { path: ".env.production", text: dotenvxFile([`API_KEY=${dotenvxValue("one")}`]) },
  "git-crypt": { path: "config/prod.env", text: gitCryptBlob().toString("utf8") },
  "git-secret": { path: ".env.production.secret", text: openPgpMessage().toString("utf8") },
  age: { path: "prod.env.age", text: ageArmor("file") },
};

describe.each(Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[])("the row of %s", (tool) => {
  const row = ENCRYPTION_TOOLS[tool];
  const { path, text } = FILES[tool];

  it("recognises its file, and says whether the names in it can be read", () => {
    const file = encryptedFile(path, text);
    expect(file).toMatchObject({ tool, plain: [] });
    expect(file?.damage).toBeUndefined();
    // Either the whole file is encrypted, or each value.
    expect(row.whole === undefined).toBe(row.readable !== undefined);
    expect(file?.names).toEqual(row.readable === undefined ? [] : ["API_KEY"]);
  });

  it("says that a cut-off file is damaged, where that shows", () => {
    const cut = { age: text.slice(0, -40), "git-crypt": text.slice(0, 10) }[tool as string];
    if (cut !== undefined) expect(encryptedFile(path, cut)?.damage).toContain("cut off");
  });

  it("names the file in what the user runs, and never a key", () => {
    for (const step of [row.encrypt(path), row.replaceKey(path)]) expect(step).toContain(path);
    for (const step of [row.encrypt(path), row.addKey(path), row.replaceKey(path)]) {
      expect(step).toMatch(/^[\w].*[^.]$/s);
    }
  });
});

describe("the table", () => {
  it("has SOPS, age and git-secret with a key for each reader, and one shared key for the others", () => {
    const shared = Object.entries(ENCRYPTION_TOOLS).filter(([, row]) => row.key === "shared");
    expect(shared.map(([tool]) => tool)).toEqual(["dotenvx", "git-crypt"]);
  });

  it("names the variables dotenvx itself reads a file's key from", () => {
    const names = ENCRYPTION_TOOLS.dotenvx.keyVariables;
    expect(names?.('#!x\nDOTENV_PUBLIC_KEY_PRODUCTION="02ab"\nA=1\n')).toEqual([
      "DOTENV_PRIVATE_KEY_PRODUCTION",
      "DOTENV_PRIVATE_KEY",
    ]);
    expect(names?.("DOTENV_PUBLIC_KEY=02ab\n")).toEqual(["DOTENV_PRIVATE_KEY"]);
  });

  it("names a git-secret reader by the email in its key", () => {
    expect(ENCRYPTION_TOOLS["git-secret"].addKey("a.secret", "me@example.com")).toContain(
      "git secret tell me@example.com",
    );
  });

  it("asks for a package on the runner's machine only for what OpsCrew doesn't bring", () => {
    for (const { opensWith, packages } of Object.values(ENCRYPTION_TOOLS)) {
      expect(packages).toEqual(opensWith === "gpg" ? ["gnupg"] : undefined);
    }
  });
});
