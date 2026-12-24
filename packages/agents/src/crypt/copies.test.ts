import { type CryptMoveItem, planCryptMoveIn, planCryptMoveOut } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { requireOneCopy, wayBack } from "./copies";

const uploads: CryptMoveItem = {
  kind: "volume",
  name: "uploads",
  sourcePath: "/var/lib/docker/volumes/shop_uploads/_data",
  destPath: "/srv/crypt/shop/volumes/uploads",
  dockerVolume: "shop_uploads",
  bytes: 2048,
};
const inside: CryptMoveItem = {
  ...uploads,
  sourcePath: uploads.destPath,
  destPath: uploads.sourcePath,
  dockerVolume: "shop_crypt_uploads",
};
const holding = (item: CryptMoveItem) => ({
  items: [item],
  snapshotsBytes: 0,
  filled: [item.sourcePath],
});

function hintOf(turningOff: boolean): string {
  try {
    requireOneCopy({
      app: "shop",
      command: "opscrew provision",
      plain: holding(uploads),
      inside: holding(inside),
      turningOff,
    });
  } catch (error) {
    if (error instanceof OpsCrewError) return error.hint ?? "";
  }
  return "";
}

describe("data in two places (#536)", () => {
  it("removes the stopped containers that still use a volume before the volume", () => {
    const hint = hintOf(false);
    const containers = hint.indexOf("--filter volume=shop_uploads | xargs -r docker rm");
    expect(containers).toBeGreaterThan(-1);
    expect(hint.indexOf("docker volume rm shop_uploads")).toBeGreaterThan(containers);
  });

  it("copies a volume aside before it empties it when encryption is being turned off", () => {
    expect(hintOf(true)).toContain(
      "d=/d/shop.before-move-$(date +%s)-shop_uploads; mkdir $d && cp -a /v/. $d/ && find /v -mindepth 1 -delete",
    );
  });

  it("says how to go back to the older copy when a finished move's app doesn't start", () => {
    const plan = {
      app: "shop",
      backing: "file" as const,
      composeYaml: "services: {}\n",
      snapshotScript: "",
    };
    const back = wayBack(
      planCryptMoveIn({ ...plan, items: [{ ...uploads, finish: true }] }).plan,
      "opscrew provision",
    );
    expect(back).toContain("mv /e/data $d/ && mv /e/volumes $d/");
    const out = wayBack(
      planCryptMoveOut({ ...plan, items: [{ ...inside, finish: true }] }).plan,
      "opscrew provision",
    );
    expect(out).toContain("-v shop_uploads:/v");
    expect(wayBack(planCryptMoveIn({ ...plan, items: [uploads] }).plan, "x")).toBeUndefined();
  });
});
