/**
 * Feature 103's release gate: whether this release takes a plan with `mailServer`. It is closed
 * until the host steps and provision can set up a whole mail server (T10304, T10305): the plan's
 * schema then refuses such a plan for every command, and design says so before it prices anything.
 * Opening it is only a change to this value.
 */
let enabled = false;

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
