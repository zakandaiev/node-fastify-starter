import { TEST_ENV } from '#root/tests/helper/config.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { parseLogLines } from '#root/tests/helper/log.js';
import {
  createWorkDir,
  runNode,
  startNode,
  waitForOutput,
} from '#root/tests/helper/process.js';
import { createSilentServer, REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { describe, test } from 'node:test';

const WORKER = 'src/worker.js';
const LOOPBACK = '127.0.0.1';
const LIVE_PATH = '/health/live';

// Port 0: the health server takes any free port and says which in its start line.
const ANY_PORT = '--port=0';

const HEALTH_MESSAGE = 'Health server is listening';
const HEALTH_OFF_MESSAGE = 'Health server is off: no port is set (APP_HEALTH_PORT or --port)';
const FAILED_MESSAGE = 'Worker failed to start';
const STOPPING_MESSAGE = 'Worker is stopping';
const STARTED_MESSAGE = 'Worker started';
const HEALTH_LISTENING = new RegExp(`"msg":"${HEALTH_MESSAGE}"`);

const ALIVE = Object.freeze({ status: 'success', data: { isAlive: true } });

function findLine(lines, message) {
  return lines.find((line) => line.msg === message);
}

function readMessages(lines) {
  return lines.map((line) => line.msg);
}

async function takePort(t) {
  const server = net.createServer();

  t.after(() => server.close());
  server.listen(0, LOOPBACK);
  await once(server, 'listening');

  return server.address().port;
}

describe('worker', () => {
  test('does not start without .env and lists the variables', async (t) => {
    const cwd = await createWorkDir(t);
    const { code, stderr } = await runNode(WORKER, { args: [ANY_PORT], cwd });

    assert.equal(code, 1);
    assert.match(stderr, /Invalid environment variables:/);
    assert.match(stderr, /APP_HOST is required/);
  });

  test('does not start with an invalid argument', async (t) => {
    const cwd = await createWorkDir(t, TEST_ENV);
    const [port, host] = await Promise.all([
      runNode(WORKER, { args: ['--port=abc'], cwd }),
      runNode(WORKER, { args: [ANY_PORT, '--host='], cwd }),
    ]);

    assert.equal(port.code, 1);
    assert.match(port.stderr, /--port must be a non-negative integer/);
    assert.equal(host.code, 1);
    assert.match(host.stderr, /--host must not be empty/);
  });

  test('does not start with a part of the key that signs the client secret of Apple: it signs the revocation of a grant', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_OAUTH_APPLE_TEAM_ID: 'TEAM000001' });
    const { code, stderr } = await runNode(WORKER, { args: [ANY_PORT], cwd });

    assert.equal(code, 1);
    assert.match(stderr, /has part of the key that signs its client secret/);
  });

  test('does not start when the database is unreachable: a fatal line with the error of the database, and its health server is gone with it', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, ...(await createDownEnv()), ...REDIS_DOWN_ENV });
    const { code, stdout } = await runNode(WORKER, { args: [ANY_PORT], cwd });
    const lines = parseLogLines(stdout);
    const health = findLine(lines, HEALTH_MESSAGE);
    const failed = findLine(lines, FAILED_MESSAGE);
    const messages = readMessages(lines);

    assert.equal(code, 1);
    assert.equal(health.health.host, LOOPBACK);
    assert.equal(failed.level, 60);
    assert.equal(failed.err.type, 'DbError');
    assert.equal(failed.err.code, 'ECONNREFUSED');
    assert.ok(messages.indexOf(FAILED_MESSAGE) < messages.indexOf(STOPPING_MESSAGE));
    assert.equal(findLine(lines, STOPPING_MESSAGE).reason, 'failed start');
    assert.equal(messages.includes(STARTED_MESSAGE), false);
    await assert.rejects(fetch(`http://${LOOPBACK}:${health.health.port}${LIVE_PATH}`));
  });

  test('says at its start that the health server is off without a port, and which alert channels are on', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, ...(await createDownEnv()), ...REDIS_DOWN_ENV });
    const { code, stdout } = await runNode(WORKER, { cwd });
    const lines = parseLogLines(stdout);

    assert.equal(code, 1);
    assert.deepEqual(findLine(lines, HEALTH_OFF_MESSAGE).health, { port: null });
    assert.deepEqual(findLine(lines, 'Alerts are off: no channel has its settings (APP_ALERT_*)').alert, { channels: [] });
    assert.equal(findLine(lines, HEALTH_MESSAGE), undefined);
  });

  test('answers on its health server while it waits for a database that never greets, then gives up', async (t) => {
    const silent = await createSilentServer(t);
    const cwd = await createWorkDir(t, {
      ...TEST_ENV,
      APP_DATABASE_HOST: LOOPBACK,
      APP_DATABASE_PORT: String(silent.port),
      ...REDIS_DOWN_ENV,
    });
    const worker = startNode(WORKER, { args: [ANY_PORT], cwd });
    const { port } = findLine(parseLogLines(await waitForOutput(worker, HEALTH_LISTENING)), HEALTH_MESSAGE).health;

    await waitFor(() => silent.countAccepted() > 0, 'the connection of the worker to the database');

    const response = await fetch(`http://${LOOPBACK}:${port}${LIVE_PATH}`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), ALIVE);

    const { code, stdout } = await worker.exit;
    const lines = parseLogLines(stdout);

    assert.equal(code, 1);
    assert.equal(findLine(lines, FAILED_MESSAGE).err.type, 'DbError');
    assert.equal(readMessages(lines).includes(STARTED_MESSAGE), false);
  });

  test('does not start when the port of its health server is taken', async (t) => {
    const port = await takePort(t);
    const cwd = await createWorkDir(t, { ...TEST_ENV, ...(await createDownEnv()), ...REDIS_DOWN_ENV });
    const { code, stdout } = await runNode(WORKER, { args: [`--port=${port}`], cwd });
    const lines = parseLogLines(stdout);

    assert.equal(code, 1);
    assert.equal(findLine(lines, FAILED_MESSAGE).err.code, 'EADDRINUSE');
    assert.equal(readMessages(lines).includes(STARTED_MESSAGE), false);
  });
});
