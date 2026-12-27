import { LINUXGSM_WITHOUT_STEAM } from "@opscrew/connector-ssh-host";
import { LINUXGSM_STEAM_LOGIN_SCRIPTS } from "@opscrew/plan-schema";
import { expect, it } from "vitest";
import snapshot from "./__fixtures__/linuxgsm-steamuser.json";
import { LINUXGSM_RELEASE, TOOLS } from "./pins";

/**
 * The fixture is read from the pinned release's own files. After a bump of `TOOLS.linuxgsm`, write
 * it again: for each `lgsm/config-default/config-lgsm/<script>/_default.cfg` at the new commit,
 * the values of its `steamuser=` and `appid=` lines, each null without one. Read the
 * files, never run them.
 */
it("is read from the LinuxGSM release OpsCrew installs", () => {
  expect(snapshot.commit).toBe(LINUXGSM_RELEASE.commit);
  expect(TOOLS.linuxgsm.url).toBe(
    `https://raw.githubusercontent.com/${snapshot.repo}/${snapshot.commit}/linuxgsm.sh`,
  );
});

it("lists exactly the games whose LinuxGSM default is a login to fill in", () => {
  const games = Object.entries(snapshot.steamuser);
  expect(games.length).toBeGreaterThan(140);
  // "username" is what LinuxGSM's fn_check_steamcmd_user refuses; empty or missing is anonymous.
  expect(games.filter(([, user]) => user === "username").map(([script]) => script)).toEqual([
    ...LINUXGSM_STEAM_LOGIN_SCRIPTS,
  ]);
  expect(new Set(games.map(([, user]) => user))).toEqual(new Set(["username", "", null]));
});

it("lists exactly the games that LinuxGSM installs without Steam (#664)", () => {
  expect(Object.keys(snapshot.appid)).toEqual(Object.keys(snapshot.steamuser));
  const games = Object.entries(snapshot.appid).filter(([, appid]) => appid === null);
  expect(games.map(([script]) => script)).toEqual([...LINUXGSM_WITHOUT_STEAM].sort());
});
