// Windows cannot deliver a signal to a handler: a process that has one is given the event instead.
export function emulateSignal(name) {
  if (process.listenerCount(name) === 0) {
    return process.kill(process.pid, name);
  }

  return process.emit(name, name);
}
