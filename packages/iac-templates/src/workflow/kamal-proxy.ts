/**
 * kamal-proxy's request timeout, in a module that imports nothing, for the deploy steps
 * (`switch.ts`), which pass it to kamal-proxy, and a Ruby runtime's Thruster (`ruby/puma.ts`,
 * feature 085), which waits as long. `switch.ts` reaches `ruby/puma.ts` through its imports, so
 * `ruby/puma.ts` importing `switch.ts` would run it before its own imports are ready.
 */

/**
 * How long kamal-proxy waits for the app to answer one request. Its default of 30 seconds would cut
 * long requests and uploads, which Caddy alone never did.
 */
export const TARGET_TIMEOUT_SECONDS = 300;
