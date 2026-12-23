export const dynamic = "force-dynamic";

export async function GET(request) {
  const seconds = Number(new URL(request.url).searchParams.get("s"));
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  return new Response("done");
}
