import { describe, expect, it } from "vitest";
import { isRepositoryAddress, repositoryAddress } from "./repository-address";

/** Every single-byte escape but the space's, `%00` to `%7F`. */
const ASCII_ESCAPES = Array.from({ length: 128 }, (_, code) => code)
  .filter((code) => code !== 0x20)
  .map((code) => `%${code.toString(16).toUpperCase().padStart(2, "0")}`);

describe("repositoryAddress", () => {
  it("leaves names of letters, digits, dots, dashes and underscores as they are", () => {
    expect(repositoryAddress("git.example.com:8443", "Acme/games_2/shop.v2-x")).toBe(
      "https://git.example.com:8443/Acme/games_2/shop.v2-x",
    );
  });

  it("escapes a space and letters outside ASCII once, in upper-case hex", () => {
    const address = repositoryAddress("dev.azure.com", "acme/My Project/Caf\u00e9 \u0160op");
    expect(address).toBe("https://dev.azure.com/acme/My%20Project/Caf%C3%A9%20%C5%A0op");
    expect(isRepositoryAddress(address)).toBe(true);
  });
});

describe("isRepositoryAddress", () => {
  it.each([
    "https://gitlab.com/acme/shop",
    "https://git.example.com:8443/Acme/games/shop_2.v1",
    "https://dev.azure.com/acme/My%20Project/My%20Repo",
    "https://dev.azure.com/acme/%D0%9F%D1%80%D0%BE%D1%98%D0%B5%D0%BA%D0%B0%D1%82/%E5%BA%97",
    "https://dev.azure.com/acme/e%CC%81t%C3%A9/shop",
  ])("takes %s", (address) => {
    expect(isRepositoryAddress(address)).toBe(true);
  });

  it("refuses every other escape of an ASCII character, in both letter cases", () => {
    const taken = ASCII_ESCAPES.flatMap((code) => [code, code.toLowerCase()]).filter(
      (code) =>
        isRepositoryAddress(`https://dev.azure.com/acme/a${code}b/shop`) ||
        isRepositoryAddress(`https://dev.azure.com/acme/web/${code}`),
    );
    expect(taken).toEqual([]);
  });

  it.each([
    ["an escape in lower-case hex", "caf%c3%a9"],
    ["an escaped escape", "My%2520Project"],
    ["half an escape", "My%2"],
    ["a lone percent sign", "100%"],
    ["an escape that is no hex", "My%zzProject"],
    ["bytes that are not UTF-8", "caf%E9"],
    ["an overlong slash", "a%C0%AFb"],
    ["half a surrogate pair", "a%ED%A0%80b"],
    ["a space that is not escaped", "My Project"],
    ["a letter that is not escaped", "caf\u00e9"],
    ["a space at its start", "%20Project"],
    ["a space at its end", "Project%20"],
    ["only a space", "%20"],
    ["a no-break space", "My%C2%A0Project"],
    ["a line separator", "My%E2%80%A8Project"],
    ["a mark that turns the text's direction", "My%E2%80%AEProject"],
    ["a zero-width space", "My%E2%80%8BProject"],
    ["a wide slash", "My%EF%BC%8FProject"],
    ["a picture", "My%F0%9F%9A%80Project"],
    ["a plus sign for a space", "My+Project"],
    ["a name of dots", ".."],
  ])("refuses %s", (_, name) => {
    expect(isRepositoryAddress(`https://dev.azure.com/acme/${name}/shop`)).toBe(false);
    expect(isRepositoryAddress(`https://dev.azure.com/acme/web/${name}`)).toBe(false);
  });

  it.each([
    ["http", "http://dev.azure.com/acme/My%20Project/shop"],
    ["a user", "https://ana@dev.azure.com/acme/My%20Project/shop"],
    ["a query", "https://dev.azure.com/acme/My%20Project/shop?a=b"],
    ["a fragment", "https://dev.azure.com/acme/My%20Project/shop#a"],
    ["an escape in the host", "https://dev%20azure.com/acme/shop"],
    ["one name for a path", "https://dev.azure.com/My%20Project"],
    ["a slash at its end", "https://dev.azure.com/acme/My%20Project/"],
    ["a line break at its end", "https://dev.azure.com/acme/My%20Project/shop\n"],
    ["more than 2048 characters", `https://dev.azure.com/${"/a%20b".repeat(400).slice(1)}`],
  ])("refuses %s", (_, address) => {
    expect(isRepositoryAddress(address)).toBe(false);
  });
});
