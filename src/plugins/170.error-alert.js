import { reportFailure } from '#core/alert/failure.js';
import { assertAlertConfig, logAlertChannels } from '#core/alert/index.js';
import fp from 'fastify-plugin';

// The hook runs before the error handler and sees the error as it was thrown. A callback hook that gives nothing on:
// a value would replace the error for the hooks after it, and while an async one is pending, a handler that forgot to
// return its answer sends again, which Fastify refuses with a rejection nobody holds.
async function useErrorAlert(fastify) {
  assertAlertConfig(fastify.config.alert);
  logAlertChannels(fastify.config.alert, fastify.log);

  fastify.addHook('onError', (request, reply, error, done) => {
    reportFailure(request, error);
    done();
  });
}

export default fp(useErrorAlert, { name: 'error-alert' });
