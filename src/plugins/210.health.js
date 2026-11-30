import { AppError } from '#core/error/index.js';
import { createHealthRegistry, isHealthPassing, listServiceChecks } from '#core/health/index.js';
import { LIVE_PATH, READY_PATH } from '#core/health/server.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HEALTH_CHECK_STATUS, HEALTH_STATUS } from '#enums/health.js';
import { errorDataEnvelope, successEnvelope } from '#schemas/common/envelope.js';
import { freezeDeep } from '#utils/object.js';
import fp from 'fastify-plugin';

const PATH_SEPARATOR = '/';

const TAGS = Object.freeze(['Health']);

const CHECK_DATA = freezeDeep({
  type: 'object',
  properties: {
    status: { type: 'string', enum: Object.values(HEALTH_CHECK_STATUS) },
    latencyMs: { type: 'integer' },
  },
});

const getLiveSchema = {
  tags: TAGS,
  summary: 'Check that the process is alive, without asking any service',
  response: {
    200: successEnvelope({
      type: 'object',
      properties: {
        isAlive: { type: 'boolean' },
      },
    }),
  },
};

function toReadySchema(names) {
  const data = {
    type: 'object',
    properties: {
      status: { type: 'string', enum: Object.values(HEALTH_STATUS) },
      checks: {
        type: 'object',
        properties: Object.fromEntries(names.map((name) => [name, CHECK_DATA])),
      },
    },
  };

  return {
    tags: TAGS,
    summary: 'Run every check: 503 when a critical one is not ready',
    response: {
      200: { ...successEnvelope(data), description: 'Every critical check is ready: the status is healthy, or degraded when another one is not' },
      503: { ...errorDataEnvelope(data), description: 'A critical check is not ready: the status is unhealthy' },
    },
  };
}

function toCheckSchema(name) {
  return {
    tags: TAGS,
    summary: `Run the check "${name}" alone: 503 when it is not ready, whether it is critical or not`,
    response: {
      200: { ...successEnvelope(CHECK_DATA), description: 'The check is ready' },
      503: { ...errorDataEnvelope(CHECK_DATA), description: 'The check is down, or has not answered in time' },
    },
  };
}

async function getLive(request, reply) {
  return reply.ok({ isAlive: true });
}

// No cause on the error: the failure of a check is no fault of the request, and plugin 170 would alert on every probe.
function answerHealth(reply, data) {
  if (!isHealthPassing(data)) {
    return reply.fail(new AppError(ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, { data }));
  }

  reply.header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE);

  return reply.ok(data);
}

function createReadyHandler(registry) {
  return async function getReady(request, reply) {
    return answerHealth(reply, await registry.runAll());
  };
}

function createCheckHandler(registry, name) {
  return async function getCheck(request, reply) {
    return answerHealth(reply, await registry.runCheck(name));
  };
}

async function useHealth(fastify) {
  const { healthPrefix, healthCheckTimeout } = fastify.config.app;
  const registry = createHealthRegistry(listServiceChecks(fastify.context), { timeout: healthCheckTimeout, log: fastify.log });

  // Outside the limiter and the pressure check: an orchestrator that is refused would restart a process that only has to
  // catch its breath, and a probe of every few seconds would take the quota of the address it comes from.
  fastify.get(`${healthPrefix}${LIVE_PATH}`, {
    schema: getLiveSchema,
    security: { auth: false, rateLimit: false },
    config: { isPressureExempt: true },
  }, getLive);

  // Under both: a process under pressure is not ready, and a probe of the own network is outside the limiter anyway.
  fastify.get(`${healthPrefix}${READY_PATH}`, {
    schema: toReadySchema(registry.names),
    security: { auth: false },
  }, createReadyHandler(registry));

  registry.names.forEach((name) => {
    fastify.get(`${healthPrefix}${PATH_SEPARATOR}${name}`, {
      schema: toCheckSchema(name),
      security: { auth: false },
    }, createCheckHandler(registry, name));
  });
}

export default fp(useHealth, { name: 'health' });
