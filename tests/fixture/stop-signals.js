import { handleStopSignals } from '#core/process/index.js';
import { emulateSignal } from '#root/tests/helper/signal.js';
import { argv, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';

// node tests/fixture/stop-signals.js <echo window>
// Up while its input is open. A line of input is "SIGINT" or "SIGTERM", that signal, or "count", which prints how many
// handlers each of the two has.
const [, , echoWindow] = argv;

const SIGNALS = Object.freeze(['SIGINT', 'SIGTERM']);
const COUNT_COMMAND = 'count';

function print(line) {
  stdout.write(`${line}\n`);

  return true;
}

function runCommand(line) {
  if (line === COUNT_COMMAND) {
    return print(`handlers ${SIGNALS.map((name) => process.listenerCount(name)).join(' ')}`);
  }

  return SIGNALS.includes(line) && emulateSignal(line);
}

handleStopSignals({ stop: (name) => print(`stopped by ${name}`), echoWindow });
createInterface({ input: stdin }).on('line', runCommand);
print('ready');
