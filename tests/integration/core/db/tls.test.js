import { DbError } from '#core/db/error.js';
import { createDb } from '#core/db/index.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator, createMigrationDir } from '#root/tests/helper/migration.js';
import { createWorkDir } from '#root/tests/helper/process.js';
import { getServiceAddress } from '#root/tests/helper/service.js';
import { createCertificate } from '#root/tests/helper/tls.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import nodePath from 'node:path';
import { describe, test } from 'node:test';
import tls from 'node:tls';

const LOOPBACK = '127.0.0.1';

// mysql2 gives TLS no name for an IP address: the proxy is reached by a name, as a server with a certificate must be.
const HOST_NAME = 'localhost';
const OTHER_HOST_NAME = 'db.example.test';

// The packet a client sends after the greeting to ask for TLS has a payload of 32 bytes; a login is longer.
const PACKET_HEADER_BYTES = 4;
const PACKET_LENGTH_BYTES = 3;
const SSL_REQUEST_BYTES = 32;

const TLS_FAILURE_CODE = 'HANDSHAKE_SSL_ERROR';
const SELF_SIGNED_REGEXP = /^self-signed certificate/;
const IP_HOST_REFUSAL_REGEXP = /^config\.db\.caFile requires config\.db\.host to be a host name, not an IP address/;

const NOTES_MIGRATION = Object.freeze({
  '0001_notes.up.sql': 'CREATE TABLE notes (id INT PRIMARY KEY);\n',
  '0001_notes.down.sql': 'DROP TABLE notes;\n',
});

const testDb = await createTestDb();

async function writeCaFile(t, text) {
  const path = nodePath.join(await createWorkDir(t), 'ca.pem');

  await writeFile(path, text);

  return path;
}

// The first "length" bytes a socket receives, or what came before it closed; the rest stays in it for the next reader.
function readBytes(socket, length) {
  return new Promise((resolve, reject) => {
    function stop() {
      socket.off('readable', read);
      socket.off('close', fail);
    }

    function read() {
      const bytes = socket.read(length);

      if (bytes === null) {
        return false;
      }

      stop();
      resolve(bytes);

      return true;
    }

    function fail() {
      stop();
      reject(new Error('The client left before it said a word'));
    }

    socket.on('readable', read);
    socket.once('close', fail);
    read();
  });
}

function isSslRequest(packet) {
  return packet.length === PACKET_HEADER_BYTES + SSL_REQUEST_BYTES
    && packet.readUIntLE(0, PACKET_LENGTH_BYTES) === SSL_REQUEST_BYTES;
}

// Every socket of one connection of the proxy goes once one of them closes, and so does the wait for its TLS.
function openConnection(proxy) {
  const sockets = new Set();
  const closing = new AbortController();

  function close() {
    closing.abort();
    sockets.forEach((socket) => socket.destroy());
    proxy.connections.delete(close);

    return true;
  }

  function add(socket) {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', close);

    return socket;
  }

  proxy.connections.add(close);

  return { add, close, signal: closing.signal };
}

// The greeting of the server passes as it is. The request of a client for TLS goes on to the server, and both sides are
// spoken TLS to; a client that sends its login in plain text is counted and dropped. Then the bytes pass both ways.
async function relay(proxy, connection, client) {
  const upstream = connection.add(net.connect(proxy.target));

  function passGreeting(bytes) {
    client.write(bytes);
  }

  connection.add(client);
  upstream.on('data', passGreeting);

  const request = await readBytes(client, PACKET_HEADER_BYTES + SSL_REQUEST_BYTES);

  if (!isSslRequest(request)) {
    proxy.plainLoginCount += 1;
    connection.close();

    return false;
  }

  upstream.off('data', passGreeting);
  upstream.write(request);

  const { signal } = connection;
  const secureUpstream = connection.add(tls.connect({ socket: upstream, rejectUnauthorized: false }));
  const secureClient = connection.add(new tls.TLSSocket(client, { isServer: true, ...proxy.certificate }));

  await Promise.all([once(secureUpstream, 'secureConnect', { signal }), once(secureClient, 'secure', { signal })]);
  proxy.securedCount += 1;
  secureClient.on('data', (bytes) => {
    proxy.relayedByteCount += bytes.length;
  });
  secureClient.pipe(secureUpstream);
  secureUpstream.pipe(secureClient);

  return true;
}

// Nobody awaits a connection of the proxy: one that fails, as a client that leaves before it has said a word, is closed
// here instead of becoming a rejection nobody handles.
async function serve(proxy, client) {
  const connection = openConnection(proxy);

  try {
    return await relay(proxy, connection, client);
  } catch {
    return connection.close();
  }
}

// MariaDB behind a TLS that ends here: a client is shown "certificate" ({ key, cert } of createCertificate()), and the
// server is spoken TLS to with its own certificate taken as it comes. It counts the clients it has spoken TLS with, the
// bytes they have sent through it and the logins it has dropped for coming in plain text.
async function createTlsProxy(t, certificate) {
  const proxy = {
    target: getServiceAddress('mariadb'),
    certificate,
    connections: new Set(),
    securedCount: 0,
    relayedByteCount: 0,
    plainLoginCount: 0,
  };
  const server = net.createServer((client) => serve(proxy, client));

  t.after(() => {
    proxy.connections.forEach((close) => close());
    server.close();
  });

  server.listen(0, LOOPBACK);
  await once(server, 'listening');

  return {
    env: { APP_DATABASE_HOST: HOST_NAME, APP_DATABASE_PORT: String(server.address().port) },
    countSecured: () => proxy.securedCount,
    countRelayedBytes: () => proxy.relayedByteCount,
    countPlainLogins: () => proxy.plainLoginCount,
  };
}

async function openTrusting(t, proxy, cert) {
  return testDb.open({ env: { ...proxy.env, APP_DATABASE_CA: await writeCaFile(t, cert) } }, t);
}

describe('db: TLS to the server', { skip: testDb.skip }, () => {
  test('checks, queries and closes a server whose certificate chains to the CA and names the host, in TLS: the CA is read once, when the pool is made', async (t) => {
    const certificate = createCertificate(HOST_NAME);
    const proxy = await createTlsProxy(t, certificate);
    const caFile = await writeCaFile(t, certificate.cert);
    const pool = testDb.open({ env: { ...proxy.env, APP_DATABASE_CA: caFile } }, t);

    await rm(caFile);

    assert.match(await pool.db.verify(), /MariaDB/);
    assert.deepEqual(await pool.readRows('SELECT DATABASE() AS name'), [{ name: testDb.name }]);
    assert.ok(proxy.countSecured() > 0);
    assert.ok(proxy.countRelayedBytes() > 0);
    assert.equal(await pool.db.close(), true);
  });

  test('opens the connection of a script in TLS too, and so the migrator runs a file in TLS', async (t) => {
    const certificate = createCertificate(HOST_NAME);
    const proxy = await createTlsProxy(t, certificate);
    const pool = await openTrusting(t, proxy, certificate.cert);
    const directory = await createMigrationDir(t, NOTES_MIGRATION);
    const { rows } = await pool.db.driver.withScript({ database: testDb.name }, ({ query }) => query('SELECT DATABASE() AS name'));

    assert.deepEqual(rows, [{ name: testDb.name }]);
    assert.equal(proxy.countSecured(), 1);
    assert.deepEqual(await bindMigrator(pool).up({ directory }), { files: ['0001_notes.up.sql'], isDryRun: false, ahead: [] });
    assert.ok(proxy.countSecured() > 1);
  });

  test('speaks plain text without a CA: the proxy, which lets only TLS through, drops the pool before it reaches the server', async (t) => {
    const proxy = await createTlsProxy(t, createCertificate(HOST_NAME));
    const pool = testDb.open({ env: proxy.env }, t);
    const error = await rejectionOf(pool.db.verify());

    assert.ok(error instanceof DbError);
    assert.equal(error.isConnectFailure, true);
    assert.equal(proxy.countPlainLogins(), 1);
    assert.equal(proxy.countSecured(), 0);
  });

  test('refuses a server whose certificate does not chain to the CA, and sends it nothing: no login, no statement', async (t) => {
    const proxy = await createTlsProxy(t, createCertificate(HOST_NAME));
    const pool = await openTrusting(t, proxy, createCertificate(HOST_NAME).cert);
    const error = await rejectionOf(pool.db.verify());

    assert.ok(error instanceof DbError);
    assert.equal(error.code, TLS_FAILURE_CODE);
    assert.match(error.message, SELF_SIGNED_REGEXP);
    assert.equal(error.isConnectFailure, true);
    assert.equal(proxy.countRelayedBytes(), 0);
  });

  test('refuses a certificate the CA has signed for another name: the name of the host is checked, not the chain alone', async (t) => {
    const certificate = createCertificate(OTHER_HOST_NAME);
    const proxy = await createTlsProxy(t, certificate);
    const pool = await openTrusting(t, proxy, certificate.cert);
    const error = await rejectionOf(pool.db.verify());

    assert.ok(error instanceof DbError);
    assert.equal(error.code, TLS_FAILURE_CODE);
    assert.ok(error.message.endsWith(`Host: ${HOST_NAME}. is not in the cert's altnames: DNS:${OTHER_HOST_NAME}`), error.message);
    assert.equal(error.isConnectFailure, true);
    assert.equal(proxy.countRelayedBytes(), 0);
  });
});

describe('db: the CA of TLS', () => {
  test('is refused with a host that is an IP address before the pool is made: mysql2 would check the certificate against "localhost"', async (t) => {
    const caFile = await writeCaFile(t, createCertificate(LOOPBACK).cert);

    [LOOPBACK, '::1'].forEach((host) => {
      const config = createTestConfig({ env: { APP_DATABASE_HOST: host, APP_DATABASE_CA: caFile } });

      assert.throws(() => createDb(config.db), { name: 'TypeError', message: IP_HOST_REFUSAL_REGEXP }, host);
    });
  });
});
