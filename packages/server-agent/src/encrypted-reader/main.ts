/**
 * OpsCrew's reader of encrypted repository files, as the program the deploy starts on the runner
 * (feature 127, D1, D2). All of it is in `@opscrew/core`, where `provision` uses it too.
 */
import { runEncryptedReader } from "@opscrew/core/encrypted-reader";

process.exitCode = await runEncryptedReader(process.argv.slice(2), process);
