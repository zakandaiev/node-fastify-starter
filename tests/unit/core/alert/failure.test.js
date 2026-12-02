import { reportFailure } from '#core/alert/failure.js';
import { settleAlerts } from '#core/alert/index.js';
import { createOverloadError } from '#core/db/error.js';
import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { buildTestApp, readRequestId } from '#root/tests/helper/app.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const REPORT_URL = '/report';

const SERVER_ERROR_TITLE = 'Server error (5xx)';
const POOL_SATURATED_TITLE = 'Database pool saturated';
const REPORT_FAILED_MESSAGE = 'The alert of a failed request could not be built';

const HANDLER_FAILED_TEXT = 'A message handler failed';
const TRAP_TEXT = 'Every read of this value fails';

async function openApp(t, receiver) {
  const sink = createLogSink();
  const fastify = await buildTestApp({
    env: { ...REDIS_DOWN_ENV, ...receiver.env.webhook },
    alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE },
    logger: { level: 'info', stream: sink.stream },
  });

  t.after(() => fastify.close());

  return { fastify, sink };
}

// The route fails nothing, so no hook of an error runs: what it hands over is reported as a socket reports the failure
// of a message.
function declareReport(fastify, errors) {
  fastify.get(REPORT_URL, async (request) => {
    errors.forEach((error) => reportFailure(request, error));

    return { isReported: true };
  });
}

function findAlert(receiver, title) {
  return receiver.requests.find((request) => request.body.title === title).body;
}

describe('reportFailure', () => {
  test('alerts a server fault and the 503 of a full pool it is handed outside a hook of an error, each once and with the request, and nothing for a 4xx or a plain 503', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify } = await openApp(t, receiver);

    declareReport(fastify, [
      new AppError(ERROR_CODE.NOT_FOUND_ERROR),
      new AppError(ERROR_CODE.SERVICE_UNAVAILABLE_ERROR),
      createOverloadError(),
      new Error(HANDLER_FAILED_TEXT),
    ]);

    const response = await fastify.inject(REPORT_URL);

    await settleAlerts(fastify.redis);

    const fault = findAlert(receiver, SERVER_ERROR_TITLE);

    assert.equal(response.statusCode, 200);
    assert.deepEqual(readTitles(receiver).toSorted(), [POOL_SATURATED_TITLE, SERVER_ERROR_TITLE]);
    assert.equal(readBlock(fault, 'Url'), 'https://app.test/report');
    assert.equal(readBlock(fault, 'Request').requestId, readRequestId(response));
    assert.equal(readBlock(fault, 'Error').message, HANDLER_FAILED_TEXT);
    assert.equal(readBlock(findAlert(receiver, POOL_SATURATED_TITLE), 'Error').code, 'POOL_QUEUE_FULL');
  });

  test('never throws: an error that fails every read is a line of the log of its request, and the request goes on', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify, sink } = await openApp(t, receiver);
    const trap = new Proxy({}, {
      get() {
        throw new Error(TRAP_TEXT);
      },
    });

    declareReport(fastify, [trap]);

    const response = await fastify.inject(REPORT_URL);

    await settleAlerts(fastify.redis);

    assert.equal(response.statusCode, 200);
    assert.deepEqual(findLogLines(sink, REPORT_FAILED_MESSAGE).map((line) => [line.level, line.requestId, line.err.message]), [
      [LOG_LEVEL.ERROR, readRequestId(response), TRAP_TEXT],
    ]);
    assert.deepEqual(receiver.requests, []);
  });
});
