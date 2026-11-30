import { emulateSignal } from '#root/tests/helper/signal.js';
import { stdin } from 'node:process';

const SIGNAL = 'SIGTERM';

// Preloaded with --import: what the test writes to stdin is SIGTERM to the process, also on Windows. Unref'd: stdin
// holds the process up no longer than it would be up by itself.
stdin.once('data', () => emulateSignal(SIGNAL));
stdin.unref();
