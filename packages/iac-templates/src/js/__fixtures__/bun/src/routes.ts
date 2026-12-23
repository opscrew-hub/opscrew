// @ts-nocheck: this fixture runs on Bun, whose types OpsCrew does not install.

/** What both servers say about a request and the process they run in. */
export const whoami = (header: (name: string) => string | undefined) => ({
  proto: header("x-forwarded-proto"),
  bun: Bun.version,
  nodeEnv: process.env.NODE_ENV,
  uid: process.getuid?.(),
});

/** A request that takes `seconds`, for the drain. */
export async function slow(seconds: string | undefined): Promise<string> {
  await Bun.sleep(Number(seconds ?? "1") * 1000);
  return "done";
}

/** Finishes the requests in flight, then exits. */
export function drainOnStop(server: { stop(): Promise<void> }): void {
  process.on("SIGTERM", async () => {
    console.log("stopping");
    await server.stop();
    process.exit(0);
  });
}
