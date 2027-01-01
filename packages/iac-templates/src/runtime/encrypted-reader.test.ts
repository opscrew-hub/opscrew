import { describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import {
  ENCRYPTED_READER_FILE,
  encryptedReaderCommand,
  renderEncryptedReader,
} from "./encrypted-reader";

describe("encryptedReaderCommand (T12702)", () => {
  const command = encryptedReaderCommand({
    tool: "git-crypt",
    file: "config/it's $(here).env",
    script: "/srv/o'ps/read-encrypted.mjs",
    keyFile: "/srv/keys/git-crypt key",
  });

  it("gives the container no network, no disk, no rights and no log", () => {
    for (const option of [
      "--rm",
      "--network none",
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--log-driver none",
    ]) {
      expect(command).toContain(option);
    }
    expect(command).toContain(IMAGES.nodeAlpine.ref);
  });

  it("passes each path as one word that the shell takes as it is", () => {
    expect(command).toContain("'config/it'\\''s $(here).env'");
    expect(command).toContain(
      `'type=bind,source=/srv/o'\\''ps/read-encrypted.mjs,target=/${ENCRYPTED_READER_FILE},readonly'`,
    );
    expect(command).toContain("'type=bind,source=/srv/keys/git-crypt key,target=/key,readonly'");
  });
});

it("is one program that needs nothing but Node", () => {
  const script = renderEncryptedReader();
  const imports = [...script.matchAll(/^import .* from "([^"]+)";$/gm)].map(([, from]) => from);
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.every((from) => from?.startsWith("node:"))).toBe(true);
});
