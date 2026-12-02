import { parseEnv } from '#config/env.js';
import { resolvePath } from '#config/path.js';
import { deriveWebhookSecret } from '#core/telegram/bot-api.js';
import { JOB } from '#enums/job.js';
import { runAlertTest } from '#root/scripts/alert-test.js';
import { renderApiIndex } from '#root/scripts/api-index.js';
import { runJob } from '#root/scripts/job.js';
import { runMigrate } from '#root/scripts/migrate.js';
import { runTelegramWebhook } from '#root/scripts/telegram-webhook.js';
import { accept, createAlertReceiver, readBlock } from '#root/tests/helper/alert.js';
import { createTestConfig, TEST_ENV } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { createMigrationDir, describeTarget } from '#root/tests/helper/migration.js';
import { createWorkDir, getFreePort, runNode } from '#root/tests/helper/process.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import {
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  readTelegramSection,
  refuseBotApiCall,
  TELEGRAM_BOT_ENV,
  toBotApiPath,
} from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import nodePath from 'node:path';
import { describe, test } from 'node:test';

const FIXTURE_SOURCES = [{ alias: '#fixture', directory: resolvePath('tests/fixture/api-index') }];

const FIXTURE_SECTION = [
  '## #fixture/sample.js',
  '',
  '- `LIMIT`',
  '- `class Sample`',
  '- `format(value, { prefix = \'(\', suffix = \')\' } = {})`',
  '- `async load({ id, isActive = true } = {}, ...rest)`',
  '- `async *stream(source)`',
  '- `*walk(items)`',
  '',
].join('\n');

const ALERT_TEST = 'scripts/alert-test.js';
const ALERT_TEST_MESSAGE = 'A manual test (npm run alert:test): this process reaches the channels of alerts';
const ALERT_TEST_START_LINE = '⏳ Alert test sends to: webhook (APP_MODE=prod)';

const JOB_NAMES = Object.values(JOB).join(', ');

const TELEGRAM_WEBHOOK = 'scripts/telegram-webhook.js';
const BOT_WEBHOOK_URL = `https://${TEST_ENV.APP_HOST}/api/v1/webhooks/telegram`;
const BOT_UPDATE_KINDS = Object.freeze(['message', 'my_chat_member']);
const NO_BOT_LINE = '❌ Telegram webhook failed: the bot has no settings, set APP_TELEGRAM_BOT_TOKEN and APP_TELEGRAM_BOT_USERNAME';
const PLAIN_ADDRESS_LINE = '❌ Telegram webhook failed: Telegram posts updates to an address of https alone, set APP_PROTOCOL=https';
const BAD_WEBHOOK_DESCRIPTION = 'Bad Request: bad webhook: Failed to resolve host: Name or service not known';

describe('keygen', () => {
  test('prints a new secret that env accepts', async () => {
    const [first, second] = await Promise.all([runNode('scripts/keygen.js'), runNode('scripts/keygen.js')]);
    const secret = first.stdout.trim();

    assert.equal(first.code, 0);
    assert.match(secret, /^[A-Za-z0-9_-]{64}$/);
    assert.notEqual(secret, second.stdout.trim());
    assert.equal(parseEnv({ ...TEST_ENV, APP_JWT_ACCESS_SECRET: secret }).APP_JWT_ACCESS_SECRET, secret);
  });
});

describe('api-index', () => {
  test('lists the exports of core with their signatures', async () => {
    const index = await renderApiIndex();

    assert.match(index, /^# Core API\n/);
    assert.ok(index.includes('## #core/context/index.js\n\n- `createContext({ config, log, db = null, redis = null, cacheRedis = null, jwt = null, storage = null, realtime = null, requestId = null, transaction = null } = {})`\n- `findContext()`\n- `getContext()`\n- `runInContext(context, fn)`\n- `runOutsideContext(fn)`\n'));
    assert.ok(index.includes('## #core/logger/index.js\n\n- `createLogger({ level, isPretty = false, stream } = {})`\n- `serializeError(error)`\n'));
  });

  test('describes constants, classes, async functions and generators, and skips a module without exports', async () => {
    const index = await renderApiIndex(FIXTURE_SOURCES);

    assert.ok(index.endsWith(`\n\n${FIXTURE_SECTION}`));
    assert.equal(index.includes('#fixture/empty.js'), false);
  });

  test('matches docs/CORE-API.md: run "npm run api:index" after changing an export', async () => {
    assert.equal(await renderApiIndex(), await readFile(resolvePath('docs/CORE-API.md'), 'utf8'));
  });
});

describe('migrate: what needs no database', () => {
  // The lines the script prints and the code it would exit with; "env" puts the database out of reach. Redis is out of
  // reach in every run: one that may change the database connects to it.
  async function migrate(args, { directory, env = {} } = {}) {
    const lines = [];
    const code = await runMigrate({
      readConfig: () => createTestConfig({ env: { ...REDIS_DOWN_ENV, ...env } }),
      args,
      directory,
      print: (line) => lines.push(line),
    });

    return { code, lines };
  }

  test('refuses a run without a direction, with an unknown one or with an argument it does not know, in one line', async () => {
    assert.deepEqual(await migrate([]), {
      code: 1,
      lines: ['❌ Migration failed: --direction is required: one of up, down, status, make, verify, fresh'],
    });
    assert.deepEqual(await migrate(['--direction=sideways']), {
      code: 1,
      lines: ['❌ Migration failed: --direction must be one of: up, down, status, make, verify, fresh'],
    });
    assert.deepEqual(await migrate(['--direction=up', '--force']), {
      code: 1,
      lines: ["❌ Migration failed: Unknown option '--force'"],
    });
    assert.deepEqual(await migrate(['--direction=up', '--names', '--dry-run']), {
      code: 1,
      lines: ["❌ Migration failed: Option '--names' argument is ambiguous."],
    });
    assert.deepEqual(await migrate(['--direction=status', '--direction=down']), {
      code: 1,
      lines: ['❌ Migration failed: --direction is given twice: status, down'],
    });
  });

  test('refuses an argument that would do nothing for the direction, instead of passing it over', async () => {
    const cases = [
      [['--direction=status', '--dry-run'], '--dry-run does not go with --direction=status'],
      [['--direction=status', '--names=users'], '--names does not go with --direction=status'],
      [['--direction=verify', '--type=seed'], '--type does not go with --direction=verify'],
      [['--direction=verify', '--dry-run'], '--dry-run does not go with --direction=verify'],
      [['--direction=fresh', '--names=users'], '--names does not go with --direction=fresh'],
      [['--direction=fresh', '--type=seed'], '--type does not go with --direction=fresh'],
      [['--direction=make', '--names=users', '--names-exclude=groups'], '--names-exclude does not go with --direction=make'],
    ];
    const results = await Promise.all(cases.map(([args]) => migrate(args)));

    assert.deepEqual(results, cases.map(([, message]) => ({ code: 1, lines: [`❌ Migration failed: ${message}`] })));
  });

  test('makes a pair of empty files for every name and tells where they are', async (t) => {
    const directory = await createMigrationDir(t);
    const made = await migrate(['--direction=make', '--names=users,sessions'], { directory });
    const seeded = await migrate(['--direction=make', '--type=seed', '--names', 'groups'], { directory });

    assert.equal(made.code, 0);
    assert.deepEqual(made.lines.map((line) => line.replace(/created: .*\//, 'created: ')), [
      '✅ Migration created: 0001_users.up.sql',
      '✅ Migration created: 0001_users.down.sql',
      '✅ Migration created: 0002_sessions.up.sql',
      '✅ Migration created: 0002_sessions.down.sql',
    ]);
    assert.deepEqual(seeded.lines.map((line) => line.replace(/created: .*\//, 'created: ')), [
      '✅ Seed created: 0001_groups.up.sql',
      '✅ Seed created: 0001_groups.down.sql',
    ]);
    assert.deepEqual((await readdir(directory)).toSorted(), [
      '0001_users.down.sql',
      '0001_users.up.sql',
      '0002_sessions.down.sql',
      '0002_sessions.up.sql',
      'seed',
    ]);
    assert.deepEqual(await readdir(nodePath.join(directory, 'seed')), ['0001_groups.down.sql', '0001_groups.up.sql']);
  });

  test('names the files it would make on a dry run, and refuses to make without a name or with a taken one', async (t) => {
    const directory = await createMigrationDir(t, { '0001_users.up.sql': '' });
    const dry = await migrate(['--direction=make', '--names=sessions', '--dry-run'], { directory });

    assert.equal(dry.code, 0);
    assert.deepEqual(dry.lines.map((line) => line.replace(/would create: .*\//, 'would create: ')), [
      '✅ Migration would create: 0002_sessions.up.sql',
      '✅ Migration would create: 0002_sessions.down.sql',
    ]);
    assert.deepEqual(await migrate(['--direction=make'], { directory }), {
      code: 1,
      lines: ['❌ Migration failed: --names is required with --direction=make: the names of the files to create'],
    });
    assert.deepEqual(await migrate(['--direction=make', '--names=users'], { directory }), {
      code: 1,
      lines: ['❌ Migration failed: A migration named "users" exists already: --names tells migrations apart by it'],
    });
    assert.deepEqual(await readdir(directory), ['0001_users.up.sql']);
  });

  test('makes a migration without the config: a clone that has no .env yet can make one', async () => {
    const lines = [];
    const code = await runMigrate({
      readConfig: () => assert.fail('The config must not be read to make a file'),
      args: ['--direction=make', '--names=never_made_by_this_test', '--dry-run'],
      print: (line) => lines.push(line),
    });

    assert.equal(code, 0);
    assert.match(lines[0], /^✅ Migration would create: migrations\/mariadb\/\d{4}_never_made_by_this_test\.up\.sql$/);
  });

  test('says where it is going before anything else, then refuses "fresh" outside dev mode without looking for the database', async (t) => {
    const directory = await createMigrationDir(t);
    const env = await createDownEnv();
    const { code, lines } = await migrate(['--direction=fresh'], { directory, env });

    assert.equal(code, 1);
    assert.deepEqual(lines, [
      describeTarget('Fresh', createTestConfig({ env })),
      '❌ Fresh failed: "fresh" drops the database "nfs_test" with everything in it: it runs only when APP_MODE=dev',
    ]);
  });

  test('fails with the error of the connection, and with the code 1, when the database is out of reach', async (t) => {
    const directory = await createMigrationDir(t, { '0001_users.up.sql': 'CREATE TABLE users (id INT);\n' });
    const env = await createDownEnv();
    const dev = { ...env, APP_MODE: 'dev' };
    const runs = [
      { label: 'Migration', args: ['--direction=up'], env },
      { label: 'Migration', args: ['--direction=status'], env },
      { label: 'Verify', args: ['--direction=verify'], env },
      { label: 'Fresh', args: ['--direction=fresh'], env: dev },
    ];
    const results = await Promise.all(runs.map((run) => migrate(run.args, { directory, env: run.env })));

    assert.deepEqual(results, runs.map((run) => ({
      code: 1,
      lines: [
        describeTarget(run.label, createTestConfig({ env: run.env })),
        `❌ ${run.label} failed: connect ECONNREFUSED 127.0.0.1:${env.APP_DATABASE_PORT}`,
      ],
    })));
  });

  test('fails with one line when the config cannot be read', async () => {
    const lines = [];
    const code = await runMigrate({
      readConfig: () => {
        throw new Error('Invalid environment variables');
      },
      args: ['--direction=status'],
      print: (line) => lines.push(line),
    });

    assert.deepEqual([code, lines], [1, ['❌ Migration failed: Invalid environment variables']]);
  });
});

describe('job: what needs no database', () => {
  // The lines the script prints and the code it would exit with.
  async function job(args, readConfig) {
    const lines = [];
    const code = await runJob({ readConfig, args, print: (line) => lines.push(line) });

    return { code, lines };
  }

  function readNoConfig() {
    return assert.fail('The config must not be read without a job to run');
  }

  test('refuses a run without a name, and says how to call it, in one line', async () => {
    assert.deepEqual(await job([], readNoConfig), {
      code: 1,
      lines: [`❌ Job failed: --name is required: npm run job -- --name=<job>, the job one of ${JOB_NAMES}`],
    });
  });

  test('refuses a name that is no job, a name given twice and an argument it does not know, in one line', async () => {
    const cases = [
      [['--name=session.purge'], `--name must be one of: ${JOB_NAMES}`],
      [['--name=task.cleanup', '--name=job_run.cleanup'], '--name is given twice: task.cleanup, job_run.cleanup'],
      [['--name', '--force'], "Option '--name' argument is ambiguous."],
      [['--name=task.cleanup', '--force'], "Unknown option '--force'"],
    ];
    const results = await Promise.all(cases.map(([args]) => job(args, readNoConfig)));

    assert.deepEqual(results, cases.map(([, message]) => ({ code: 1, lines: [`❌ Job failed: ${message}`] })));
  });

  test('fails under the name of its job with the error of the connection, and with the code 1, when the database is out of reach', async () => {
    const env = { ...(await createDownEnv()), ...REDIS_DOWN_ENV };

    assert.deepEqual(await job([`--name=${JOB.TASK_CLEANUP}`], () => createTestConfig({ env })), {
      code: 1,
      lines: [`❌ ${JOB.TASK_CLEANUP} failed: connect ECONNREFUSED 127.0.0.1:${env.APP_DATABASE_PORT}`],
    });
  });

  test('fails with one line when the config cannot be read', async () => {
    const result = await job([`--name=${JOB.TASK_CLEANUP}`], () => {
      throw new Error('Invalid environment variables:\n  - APP_HOST is required\n');
    });

    assert.deepEqual(result, { code: 1, lines: [`❌ ${JOB.TASK_CLEANUP} failed: Invalid environment variables: - APP_HOST is required`] });
  });
});

// The context of the script has no Redis: its throttle lives in the memory of the process, and a second message
// of this process within the silent window is held back. A test that sends again starts a process of its own.
describe('alert-test', () => {
  async function alertTest(readConfig) {
    const lines = [];
    const code = await runAlertTest({ readConfig, print: (line) => lines.push(line) });

    return { code, lines };
  }

  async function runAlertTestProcess(t, receiver, env = receiver.env.webhook) {
    const cwd = await createWorkDir(t, { ...TEST_ENV, ...env });
    const { code, stdout, stderr } = await runNode(ALERT_TEST, { cwd });
    const lines = stdout.split('\n').filter(Boolean);

    return {
      code,
      stderr,
      stdout,
      printed: lines.filter((line) => !line.startsWith('{')),
      logged: lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)),
    };
  }

  test('fails with one line and the code 1 when no channel has its settings', async () => {
    assert.deepEqual(await alertTest(() => createTestConfig()), {
      code: 1,
      lines: ['❌ Alert test failed: no channel has its settings, set one of the APP_ALERT_* variables'],
    });
  });

  test('sends one silent message titled "Alert test" to the webhook and resolves 0 once it is delivered', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const result = await alertTest(() => createTestConfig({ env: receiver.env.webhook }));

    assert.deepEqual(result, { code: 0, lines: [ALERT_TEST_START_LINE, '✅ Alert test: webhook delivered'] });
    assert.equal(receiver.requests.length, 1);

    const [{ method, path, body }] = receiver.requests;

    assert.equal(method, 'POST');
    assert.equal(path, receiver.paths.webhook);
    assert.equal(body.title, 'Alert test');
    assert.equal(body.isSilent, true);
    assert.equal(body.throttleClass, 'silent');
    assert.equal(body.space, 'internal');
    assert.deepEqual(readBlock(body, 'Error'), { message: ALERT_TEST_MESSAGE });
  });

  test('fails with one line and the code 1 when the config cannot be read', async () => {
    const result = await alertTest(() => {
      throw new Error('Invalid environment variables');
    });

    assert.deepEqual(result, { code: 1, lines: ['❌ Alert test failed: Invalid environment variables'] });
  });

  test('as a process: reads the .env of its directory, sends, and exits with 0 once the webhook has the message', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const result = await runAlertTestProcess(t, receiver);

    assert.deepEqual([result.code, result.printed, result.logged, result.stderr], [
      0,
      [ALERT_TEST_START_LINE, '✅ Alert test: webhook delivered'],
      [],
      '',
    ]);
    assert.deepEqual(receiver.requests.map((request) => [request.body.title, request.body.isSilent]), [['Alert test', true]]);
  });

  test('as a process: exits with 1 and a "not delivered (failed)" line when the receiver answers 500, and logs why without the secret path', async (t) => {
    const receiver = await createAlertReceiver(t, () => ({ status: 500 }));
    const result = await runAlertTestProcess(t, receiver);
    const [notDelivered] = result.logged.filter((line) => line.msg === 'Alert not delivered');

    assert.equal(result.code, 1);
    assert.deepEqual(result.printed, [ALERT_TEST_START_LINE, '❌ Alert test: webhook not delivered (failed)']);
    assert.equal(receiver.requests.length, 1);
    assert.equal(notDelivered.alert.channel, 'webhook');
    assert.equal(notDelivered.alert.reason, 'failed');
    assert.equal(notDelivered.alert.status, 500);
    assert.equal(result.stdout.includes(receiver.paths.webhook), false);
    assert.equal(result.stderr, '');
  });

  test('as a process: prints a verdict for every channel, and exits with 1 when one of them was not delivered', async (t) => {
    const receiver = await createAlertReceiver(t, (request) => (request.path === receiver.paths.slack
      ? { status: 500 }
      : { status: 204 }));
    const result = await runAlertTestProcess(t, receiver, { ...receiver.env.webhook, ...receiver.env.slack });

    assert.equal(result.code, 1);
    assert.deepEqual(result.printed, [
      '⏳ Alert test sends to: webhook, slack (APP_MODE=prod)',
      '✅ Alert test: webhook delivered',
      '❌ Alert test: slack not delivered (failed)',
    ]);
    assert.deepEqual(receiver.requests.map((request) => request.path).toSorted(), [receiver.paths.slack, receiver.paths.webhook].toSorted());
  });
});

// The Bot API of the tests is a receiver: no run here reaches Telegram.
describe('telegram-webhook', () => {
  async function setWebhook(readConfig) {
    const lines = [];
    const code = await runTelegramWebhook({ readConfig, print: (line) => lines.push(line) });

    return { code, lines };
  }

  function readBotConfig(telegram, env = {}) {
    return () => createTestConfig({ env: { ...TELEGRAM_BOT_ENV, ...env }, notification: { telegram } });
  }

  test('gives Telegram the address of the route of the bot, the secret its token derives and the two kinds of update the route reads, prints what Telegram answered and resolves 0: no line holds the token or the secret', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const result = await setWebhook(readBotConfig(readTelegramSection(receiver)));
    const secret = deriveWebhookSecret(TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN);

    assert.deepEqual(result, {
      code: 0,
      lines: [`✅ Telegram webhook set: ${BOT_WEBHOOK_URL}, Telegram answered {"ok":true,"result":true,"description":"Webhook was set"}`],
    });
    assert.deepEqual(receiver.requests.map((request) => [request.method, request.path, request.body]), [[
      'POST',
      toBotApiPath(BOT_API_METHOD.SET_WEBHOOK),
      { url: BOT_WEBHOOK_URL, secret_token: secret, allowed_updates: BOT_UPDATE_KINDS },
    ]]);
    assert.deepEqual([TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN, secret].filter((text) => result.lines.join('\n').includes(text)), []);
  });

  test('resolves 1 with the status and the answer of Telegram when it refuses the webhook, whatever the refusal: no line holds the token', async (t) => {
    const refusals = [BOT_API_REFUSALS.UNAUTHORIZED, refuseBotApiCall(400, BAD_WEBHOOK_DESCRIPTION)];
    const results = await mapSeries(refusals, async (refusal) => {
      const receiver = await createBotApiReceiver(t, () => refusal);

      return setWebhook(readBotConfig(readTelegramSection(receiver)));
    });

    assert.deepEqual(results, [
      { code: 1, lines: ['❌ Telegram webhook not set: Telegram answered 401 {"ok":false,"error_code":401,"description":"Unauthorized"}'] },
      { code: 1, lines: [`❌ Telegram webhook not set: Telegram answered 400 {"ok":false,"error_code":400,"description":"${BAD_WEBHOOK_DESCRIPTION}"}`] },
    ]);
    assert.equal(JSON.stringify(results).includes(TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN), false);
  });

  test('refuses in one line and with the code 1, before Telegram is asked, without the settings of the bot and with an address of the app over http, which Telegram never posts to', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const results = await mapSeries([
      () => createTestConfig(),
      readBotConfig(readTelegramSection(receiver), { APP_PROTOCOL: 'http' }),
    ], (readConfig) => setWebhook(readConfig));

    assert.deepEqual(results, [{ code: 1, lines: [NO_BOT_LINE] }, { code: 1, lines: [PLAIN_ADDRESS_LINE] }]);
    assert.deepEqual(receiver.requests, []);
  });

  test('fails with one line and the code 1 when the config cannot be read, and when nothing takes the connection to the Bot API', async () => {
    const { telegram } = createTestConfig({ env: TELEGRAM_BOT_ENV }).notification;
    const settings = { ...telegram.providers.telegram, apiUrl: `http://127.0.0.1:${await getFreePort()}` };
    const results = await mapSeries([
      () => {
        throw new Error('Invalid environment variables');
      },
      readBotConfig({ ...telegram, providers: { telegram: settings } }),
    ], (readConfig) => setWebhook(readConfig));

    assert.deepEqual(results, [
      { code: 1, lines: ['❌ Telegram webhook failed: Invalid environment variables'] },
      { code: 1, lines: ['❌ Telegram webhook failed: The upstream could not be reached'] },
    ]);
  });

  test('as a process: reads the .env of its directory and exits with 1 and the line of the refusal when it names no bot', async (t) => {
    const cwd = await createWorkDir(t, TEST_ENV);
    const { code, stdout, stderr } = await runNode(TELEGRAM_WEBHOOK, { cwd });

    assert.deepEqual([code, stdout.split('\n').filter(Boolean), stderr], [1, [NO_BOT_LINE], '']);
  });
});
