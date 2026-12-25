import { resolvePath } from '#config/path.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig, PROCESS_KEY_PREFIX, REDIS_TEST_PREFIX } from '#root/tests/helper/config.js';
import {
  createFakeRedis,
  createKeyPrefix,
  createTcpProxy,
  REDIS_DOWN_ENV,
  toRespArray,
  toRespBulk,
  toScanPattern,
} from '#root/tests/helper/redis.js';
import { uuidVersion } from '#utils/id.js';
import { Redis } from 'ioredis';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import net from 'node:net';
import nodePath from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const UUID_VERSION = 7;
const PREFIX_REGEXP = /^nfs-test:([0-9a-f-]{36}):$/;

const FLUSH_REGEXP = new RegExp(`\\b${'FLU'}SH(ALL|DB)\\b`, 'i');
const SOURCE_DIRECTORIES = ['src', 'scripts', 'tests'];

const QUIET_MS = 100;
const HELD_PART_BYTES = 6;

async function listSources(directory) {
  const entries = await readdir(resolvePath(directory), { recursive: true, withFileTypes: true });

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => nodePath.join(entry.parentPath, entry.name));
}

function connectTo(port) {
  return new Redis({
    host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null,
  });
}

function answerWithKey(args) {
  return args[0] === 'get'
    ? toRespBulk(args[1])
    : null;
}

describe('Redis helper', () => {
  test('gives every config of the tests the key prefix of its process: the prefix of the tests and a UUIDv7', () => {
    const [, id] = PREFIX_REGEXP.exec(PROCESS_KEY_PREFIX);

    assert.equal(uuidVersion(id), UUID_VERSION);
    assert.ok(PROCESS_KEY_PREFIX.startsWith(REDIS_TEST_PREFIX));
    assert.equal(createTestConfig().redis.keyPrefix, PROCESS_KEY_PREFIX);
    assert.match(createKeyPrefix(), PREFIX_REGEXP);
    assert.notEqual(createKeyPrefix(), PROCESS_KEY_PREFIX);
  });

  test('escapes what SCAN reads as a pattern', () => {
    assert.equal(toScanPattern('a*b?c[d]e\\f:'), 'a\\*b\\?c\\[d\\]e\\\\f:*');
  });

  test('takes for a Redis that is down a port nothing listens on', async () => {
    const socket = net.connect({ host: REDIS_DOWN_ENV.APP_REDIS_HOST, port: Number(REDIS_DOWN_ENV.APP_REDIS_PORT) });
    const [error] = await new Promise((resolve) => {
      socket.once('error', (err) => resolve([err]));
      socket.once('connect', () => resolve([null]));
    });

    socket.destroy();
    assert.equal(error?.code, 'ECONNREFUSED');
  });

  test('nothing in the repository flushes a Redis: tests remove their own keys', async () => {
    const files = (await Promise.all(SOURCE_DIRECTORIES.map((directory) => listSources(directory)))).flat();
    const texts = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const flushing = files.filter((file, index) => FLUSH_REGEXP.test(texts[index]));

    assert.ok(files.length > 0);
    assert.deepEqual(flushing, []);
  });

  test('a fake Redis gets a client ready, answers what it is told and records what it received', async (t) => {
    const fake = await createFakeRedis(t, (args) => (args[0] === 'get'
      ? '$5\r\nvalue\r\n'
      : null));
    const client = connectTo(fake.port);

    t.after(() => client.disconnect());
    await client.connect();

    assert.equal(await client.get('key'), 'value');
    await assert.rejects(client.lpush('list', 'x'), /unknown command/);
    assert.ok(fake.commands.some((args) => args[0] === 'info'));
  });

  test('a frozen proxy holds the bytes and passes them on in order once thawed; kill() drops its connections', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const client = connectTo(proxy.port);

    t.after(() => client.disconnect());
    await client.connect();
    proxy.freeze();

    let isAnswered = false;

    async function ask() {
      const value = await client.get('first');

      isAnswered = true;

      return value;
    }

    const answer = ask();

    await sleep(QUIET_MS);
    assert.equal(isAnswered, false);

    proxy.thaw();
    assert.equal(await answer, 'first');
    assert.equal(await client.get('second'), 'second');
    assert.equal(proxy.countConnections(), 1);
    assert.equal(proxy.kill(), 2);
  });

  test('an armed proxy passes on the next chunk its predicate picks and cuts that connection before a byte of the answer comes back, once', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const [cut, kept] = [connectTo(proxy.port), connectTo(proxy.port)];

    t.after(() => [cut, kept].forEach((client) => client.disconnect()));
    await Promise.all([cut.connect(), kept.connect()]);
    proxy.cutAnswerTo((bytes) => bytes.includes('lost'));

    assert.equal(await cut.get('passed'), 'passed');
    await assert.rejects(cut.get('lost'), /Connection is closed/);
    assert.deepEqual(fake.commands.at(-1), ['get', 'lost']);
    assert.equal(await kept.get('lost'), 'lost');
  });

  test('holds the answers on the connections open at the moment, what they send goes on, and answers those made after it, until it is thawed', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const [held, later] = [connectTo(proxy.port), connectTo(proxy.port)];

    t.after(() => [held, later].forEach((client) => client.disconnect()));
    await held.connect();
    proxy.holdAnswers();

    const answer = held.get('held');

    await later.connect();
    assert.equal(await later.get('later'), 'later');
    assert.equal(await Promise.race([answer, sleep(QUIET_MS)]), undefined);
    assert.ok(fake.commands.some(([, key]) => key === 'held'));

    proxy.thaw();
    assert.equal(await answer, 'held');
  });

  test('passes on as many bytes of the answers it holds as it is told to, and says whether it had them', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const socket = net.connect(proxy.port, '127.0.0.1');
    const received = [];

    t.after(() => socket.destroy());
    socket.on('data', (bytes) => received.push(bytes));
    await once(socket, 'connect');
    await waitFor(() => proxy.countConnections() === 1, 'the proxy to take the connection');
    proxy.holdAnswers();
    socket.write(toRespArray(['get', 'parts']));

    const answer = toRespBulk('parts');

    await waitFor(() => proxy.passHeld(HELD_PART_BYTES), 'the answer to reach the proxy');
    await sleep(QUIET_MS);
    assert.equal(Buffer.concat(received).toString(), answer.slice(0, HELD_PART_BYTES));
    assert.equal(proxy.passHeld(answer.length), false);

    proxy.thaw();
    await waitFor(() => Buffer.concat(received).toString() === answer, 'the rest of the answer');
  });

  test('loses the next answer its predicate picks, once, and keeps the connection', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const client = connectTo(proxy.port);

    t.after(() => client.disconnect());
    await client.connect();
    proxy.loseAnswer((bytes) => bytes.includes('lost'));

    assert.equal(await client.get('passed'), 'passed');

    const answer = client.get('lost');

    assert.equal(await Promise.race([answer, sleep(QUIET_MS)]), undefined);
    assert.equal(await Promise.race([answer, client.get('lost')]), 'lost');
  });

  test('holds what one connection sends from the chunk its predicate picks on, until it is thawed', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const [held, kept] = [connectTo(proxy.port), connectTo(proxy.port)];

    t.after(() => [held, kept].forEach((client) => client.disconnect()));
    await Promise.all([held.connect(), kept.connect()]);
    proxy.holdFrom((bytes) => bytes.includes('picked'));

    assert.equal(await held.get('passed'), 'passed');

    const answer = held.get('picked');

    await sleep(QUIET_MS);

    const next = held.get('next');

    await sleep(QUIET_MS);
    assert.equal(await kept.get('picked'), 'picked');
    assert.deepEqual(fake.commands.slice(-2), [['get', 'passed'], ['get', 'picked']]);

    proxy.thaw();
    assert.deepEqual(await Promise.all([answer, next]), ['picked', 'next']);
  });

  test('counts the chunks its clients sent that a predicate picks, on every connection, the one it cut among them', async (t) => {
    const fake = await createFakeRedis(t, answerWithKey);
    const proxy = await createTcpProxy(t, { host: '127.0.0.1', port: fake.port });
    const [cut, kept] = [connectTo(proxy.port), connectTo(proxy.port)];

    function isPicked(bytes) {
      return bytes.includes('picked');
    }

    t.after(() => [cut, kept].forEach((client) => client.disconnect()));
    await Promise.all([cut.connect(), kept.connect()]);
    proxy.cutAnswerTo(isPicked);

    await assert.rejects(cut.get('picked'), /Connection is closed/);
    await kept.get('picked');
    await kept.get('passed');

    assert.equal(proxy.countSent(isPicked), 2);
  });
});
