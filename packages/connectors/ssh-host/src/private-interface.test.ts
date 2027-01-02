import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyHostPlan } from "./apply";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planPrivateInterface, privateInterfaceCheck } from "./plan";
import {
  PRIVATE_INTERFACE_FILE,
  privateInterfaceFile,
  readPrivateInterface,
} from "./private-interface";

const COMMAND = "opscrew provision";
const MAC = "fa:16:3e:00:00:01";
const ADDRESS = "10.126.1.10/24";

async function planned(fake: FakeHost, edit: { mac?: string; address?: string } = {}) {
  const facts = await inspectHost(fake);
  const input = { app: "shop", mac: MAC, address: ADDRESS, ...edit };
  return planPrivateInterface(facts, input, COMMAND);
}

describe("privateInterfaceFile", () => {
  it("is matched by the MAC address and sets the address only: no route, no DNS server", () => {
    const file = privateInterfaceFile({ mac: MAC, address: ADDRESS });
    expect(file).toContain(`macaddress: "${MAC}"`);
    expect(file).toContain(`- "${ADDRESS}"`);
    expect(file).toContain("dhcp4: false");
    expect(file).toContain("accept-ra: false");
    expect(file).not.toMatch(/^\s*(?:routes|gateway4|gateway6|nameservers|set-name):/m);
  });
});

describe("planPrivateInterface", () => {
  it("sets the interface up under the automatic undo, only with the approved hash, and once", async () => {
    const fake = new FakeHost({ login: "root" });
    fake.privateInterfaces.set(MAC, null);
    const plan = await planned(fake, { mac: MAC.toUpperCase() });
    expect(plan.findings).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]).toMatchObject({ id: "private-interface", state: "change" });
    expect(await readPrivateInterface(fake, "root", privateInterfaceCheck(plan))).toBe(false);

    const options = { command: COMMAND, verifyLogin: async () => true };
    await expect(
      applyHostPlan(fake, plan, { ...options, approvedHash: "0".repeat(64) }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(fake.files.has(PRIVATE_INTERFACE_FILE)).toBe(false);

    const approvedHash = hostPlanHash(plan);
    const applied = await applyHostPlan(fake, plan, { ...options, approvedHash });
    expect(applied.applied).toEqual(["private-interface"]);
    expect(fake.files.get(PRIVATE_INTERFACE_FILE)).toBe(
      privateInterfaceFile({ mac: MAC, address: ADDRESS }),
    );
    const names = fake.calls.map(({ name }) => name);
    expect(names.indexOf("deadman.arm.private-interface")).toBeLessThan(
      names.indexOf("private-interface.apply"),
    );
    expect(names).toContain("deadman.cancel.private-interface");
    // Within two minutes the server puts its network back on its own, whatever the default is.
    expect(fake.armedSeconds).toEqual([120]);
    expect(await readPrivateInterface(fake, "root", privateInterfaceCheck(plan))).toBe(true);

    const again = await applyHostPlan(fake, plan, { ...options, approvedHash });
    expect(again.skipped).toEqual(["private-interface"]);
  });

  it("undoes itself when the server can't be reached again over its public address", async () => {
    const fake = new FakeHost({ login: "root" });
    fake.privateInterfaces.set(MAC, null);
    const plan = await planned(fake);
    await expect(
      applyHostPlan(fake, plan, {
        approvedHash: hostPlanHash(plan),
        command: COMMAND,
        verifyLogin: async () => false,
      }),
    ).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("put the previous network settings back"),
    });
    expect(fake.files.has(PRIVATE_INTERFACE_FILE)).toBe(false);
    expect(fake.privateInterfaces.get(MAC)).toBeNull();
  });

  it("refuses an address or a MAC address that isn't one before there is a plan", async () => {
    const fake = new FakeHost({ login: "root" });
    for (const edit of [
      { mac: "fa:16:3e:00:00" },
      { mac: 'fa:16:3e:00:00:01"' },
      { address: "10.126.1.10" },
      { address: "0.0.0.0/0" },
      { address: "10.126.1.10/24\nroutes:" },
    ]) {
      await expect(planned(fake, edit), JSON.stringify(edit)).rejects.toThrow(/not valid/);
    }
  });
});
