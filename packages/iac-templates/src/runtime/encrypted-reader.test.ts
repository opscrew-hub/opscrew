// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import {
  ENCRYPTED_READER_FILE,
  encryptedReaderFunction,
  renderEncryptedReader,
} from "./encrypted-reader";

describe("encryptedReaderFunction (T12702, T12704)", () => {
  const lines = encryptedReaderFunction("$PWD/opscrew/read-encrypted.mjs").join("\n");

  it("gives the container no network, no disk, no rights and no log", () => {
    for (const option of [
      "--rm",
      "--network none",
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--log-driver none",
    ]) {
      expect(lines).toContain(option);
    }
    expect(lines).toContain(IMAGES.nodeAlpine.ref);
  });

  it("mounts the program and the key for reading, each path as one word", () => {
    expect(lines).toContain(
      `--mount "type=bind,source=$PWD/opscrew/read-encrypted.mjs,target=/${ENCRYPTED_READER_FILE},readonly"`,
    );
    expect(lines).toContain(
      '${_opscrew_mount:+--mount "type=bind,source=$_opscrew_mount,target=/key,readonly"}',
    );
    expect(lines.match(/--mount/g)).toHaveLength(2);
  });
});

it("is one program that needs nothing but Node", () => {
  const script = renderEncryptedReader();
  const imports = [...script.matchAll(/^import .* from "([^"]+)";$/gm)].map(([, from]) => from);
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.every((from) => from?.startsWith("node:"))).toBe(true);
});
