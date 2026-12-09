import diagnosticsChannel from 'node:diagnostics_channel';

const LISTENING_CHANNEL = 'tracing:net.server.listen:asyncEnd';

diagnosticsChannel.subscribe(LISTENING_CHANNEL, () => {
  setImmediate(() => {
    Promise.reject(new Error('A promise nothing awaits rejected'));
  });
});
