import { stdin } from 'node:process';

const SIGNAL = 'SIGTERM';

// What a signal does to a process without a handler of it: its end. Windows cannot deliver a signal to a handler, so
// a process that has one is given the event instead.
function signal() {
  if (process.listenerCount(SIGNAL) === 0) {
    return process.kill(process.pid, SIGNAL);
  }

  return process.emit(SIGNAL, SIGNAL);
}

// Preloaded with --import: what the test writes to stdin is SIGTERM to the process, also on Windows. Unref'd: stdin
// holds the process up no longer than it would be up by itself.
stdin.once('data', signal);
stdin.unref();
