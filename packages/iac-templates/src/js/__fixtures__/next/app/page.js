// Made in the build, and again at most every second while the app runs.
export const revalidate = 1;

export default function Page() {
  return <p>{`made at ${Date.now()}`}</p>;
}
