import { getHeapStatistics } from "node:v8";

export const dynamic = "force-dynamic";

export const GET = (request) =>
  Response.json({
    proto: request.headers.get("x-forwarded-proto"),
    nodeEnv: process.env.NODE_ENV,
    heapMb: Math.round(getHeapStatistics().heap_size_limit / 1024 / 1024),
  });
