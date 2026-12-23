/**
 * Feature 103's release gate: whether this release takes a plan with `mailServer`. It is open since
 * OpsCrew can set up, restore and remove a whole mail server (T10304 to T10307). Closed, the plan's
 * schema refuses such a plan for every command, and the interview and design say so before they ask
 * or price anything. Closing it is only a change to this value.
 */
let enabled = true;

/** True when this release can set up a mail server (`plan.mailServer`). */
export function mailServerEnabled(): boolean {
  return enabled;
}

/**
 * For tests only: opens or closes the gate, and returns a function that puts it back as it was.
 * Never call it from production code: the gate is the release's.
 */
export function setMailServerEnabledForTests(value: boolean): () => void {
  const before = enabled;
  enabled = value;
  return () => {
    enabled = before;
  };
}
