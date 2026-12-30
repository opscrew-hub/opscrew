import { describe, expect, it } from "vitest";
import { MONGODB_REFUSED_KERNELS_TEXT, mongodbRefusesKernel } from "./index";

describe("mongodbRefusesKernel", () => {
  it("refuses Linux 6.19.0 to 7.0.13, and nothing it can't read", () => {
    expect(MONGODB_REFUSED_KERNELS_TEXT).toBe("Linux 6.19.0 to 7.0.13");
    const refused = ["6.19.0", "6.19.0-1004-aws", "6.20.3", "7.0.0", "7.0.13-generic"];
    const fine = ["5.15.0-91", "6.8.0-1015-aws", "6.18.99", "7.0.14", "7.1.0", "8.0.0", "", "x"];
    expect(refused.filter((one) => !mongodbRefusesKernel(one))).toEqual([]);
    expect(fine.filter(mongodbRefusesKernel)).toEqual([]);
  });
});
