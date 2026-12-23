const { createServer } = require("node:http");
const { getHeapStatistics } = require("node:v8");

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/slow") {
    await new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("s")) * 1000));
    response.end("done");
  } else if (url.pathname === "/whoami") {
    response.end(
      JSON.stringify({
        proto: request.headers["x-forwarded-proto"],
        nodeEnv: process.env.NODE_ENV,
        heapMb: Math.round(getHeapStatistics().heap_size_limit / 1024 / 1024),
      }),
    );
  } else {
    response.end("ok");
  }
});
server.listen(Number(process.env.PORT), "0.0.0.0");
process.on("SIGTERM", () => {
  console.log("stopping");
  server.close(() => process.exit(0));
});
