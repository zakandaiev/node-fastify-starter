import { createOauthConfig } from '#config/oauth.js';
import { runPictureTask } from '#core/auth/picture.js';
import { runRevocationTask } from '#core/auth/revocation.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { OUTBOX_DEDUP_KEY_MAX_LENGTH } from '#core/outbox/index.js';
import { assertTaskHandlers, createTaskDrain, TASK_HANDLERS } from '#core/task/drain.js';
import { cancelUserTasks, enqueueTask, isTaskClaimed } from '#core/task/index.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, omit } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const TYPE = TASK_TYPE.USER_PROVIDER_PICTURE;
const REVOKE_TYPE = TASK_TYPE.PROVIDER_TOKEN_REVOKE;
const TYPE_LIST = Object.values(TASK_TYPE).join(', ');
// A handler for each type of TASK_TYPE, a type of a module too: a refused map differs from it in one way only.
const EVERY_TYPE = Object.freeze(Object.fromEntries(Object.values(TASK_TYPE).map((type) => [type, runPictureTask])));
const TYPE_MESSAGE = `enqueueTask({ type, userId, payload, dedupKey }) requires type to be one of ${TYPE_LIST}`;
const INSERT_SIGNATURE = 'insertOutboxRow(queue, { id, userId, type, channel, payload, dedupKey, isDone })';
const CANCEL_SIGNATURE = 'cancelUserTasks({ userId, type, reason })';
const CLAIM_SIGNATURE = 'isTaskClaimed(task)';
const HANDLERS_SIGNATURE = 'assertWorkerConfig(config, { taskHandlers })';
const REASON = 'avatar-changed';
const NOT_COPIED_MESSAGE = 'The picture of a provider is not copied to the avatar';
const PICTURE_URL = 'https://lh3.googleusercontent.com/a/photo.png';
const REVOKE_KEY_PREFIX = 'revoke:';
const REVOCATION_PAYLOAD = Object.freeze({
  providerId: 'apple',
  clientId: 'com.example.web',
  secret: 'revocation-test-token',
});

const [GOOGLE, TELEGRAM] = createOauthConfig({}).providers;

// PICTURE_URL is on a host the record of telegram does not name: a copy that starts refuses it before any lookup, and
// the test fetches nothing.
const TELEGRAM_CASES = Object.freeze([
  ['neither the bot nor credentials', {}, 'provider-off'],
  ['the bot with config.oauth.miniApp null', { env: TELEGRAM_BOT_ENV, oauth: { miniApp: null } }, 'provider-off'],
  ['the bot of the Mini App and no credentials', { env: TELEGRAM_BOT_ENV }, 'fetch'],
]);

// A record that is on and reads no picture of a profile: it names no hosts of pictures.
const PLAIN_PROVIDER = freezeDeep({
  ...GOOGLE,
  id: 'plain',
  claims: omit(GOOGLE.claims, ['picture']),
  pictureHosts: undefined,
  pictureSize: undefined,
  clientId: 'plain-client',
  clientSecret: 'plain-secret',
});

// No database: a call that reached one would fail on its absence.
function openContext(sections = {}) {
  const config = createTestConfig(sections);

  return createContext({ config, log: createLogger(config.logger) });
}

function runPlain(fn, sections) {
  return runInContext(openContext(sections), fn);
}

describe('TASK_HANDLERS', () => {
  test('holds a handler for each type of TASK_TYPE and for no other, frozen, the copy of a picture and the revocation of a grant, and the drain of the tasks is { drain }', () => {
    assert.ok(Object.isFrozen(TASK_HANDLERS));
    assert.deepEqual(Object.keys(TASK_HANDLERS), Object.values(TASK_TYPE));
    assert.equal(TASK_HANDLERS[TYPE], runPictureTask);
    assert.equal(TASK_HANDLERS[REVOKE_TYPE], runRevocationTask);
    assert.equal(assertTaskHandlers(TASK_HANDLERS, HANDLERS_SIGNATURE), true);
    assert.deepEqual(Object.keys(createTaskDrain()), ['drain']);
  });
});

describe('assertTaskHandlers', () => {
  test('refuses a map that misses a type of TASK_TYPE, hides its handler from a copy, names another type or holds what is no function, with a TypeError under the signature it is given', () => {
    const message = `${HANDLERS_SIGNATURE} requires taskHandlers: a function for each type of TASK_TYPE (${TYPE_LIST}) and for no other`;
    const refused = [
      undefined,
      null,
      [],
      {},
      omit(EVERY_TYPE, [TYPE]),
      Object.defineProperty({ ...EVERY_TYPE }, TYPE, { enumerable: false }),
      { ...EVERY_TYPE, 'user.unknown': runPictureTask },
      { ...EVERY_TYPE, [TYPE]: 'runPictureTask' },
      { ...EVERY_TYPE, [TYPE]: null },
    ];

    refused.forEach((handlers) => {
      assert.throws(() => assertTaskHandlers(handlers, HANDLERS_SIGNATURE), { name: 'TypeError', message }, String(handlers));
    });
    assert.equal(assertTaskHandlers(EVERY_TYPE, HANDLERS_SIGNATURE), true);
  });
});

describe('createTaskDrain', () => {
  test('takes a map of handlers for some types of TASK_TYPE, none included, and refuses another type or what is no function with a TypeError', () => {
    const message = 'createTaskDrain({ handlers }) requires handlers: a function for types of TASK_TYPE, by type';

    [null, [], 'handlers', { 'user.unknown': runPictureTask }, { [TYPE]: 'runPictureTask' }, { constructor: runPictureTask }].forEach((handlers) => {
      assert.throws(() => createTaskDrain({ handlers }), { name: 'TypeError', message }, String(handlers));
    });
    [{}, { [TYPE]: async () => ({}) }].forEach((handlers) => {
      assert.deepEqual(Object.keys(createTaskDrain({ handlers })), ['drain']);
    });
  });
});

describe('enqueueTask: arguments', () => {
  test('refuses a type that is not of TASK_TYPE with a TypeError, before it needs a context', async () => {
    const types = [undefined, null, '', 'user.unknown', 'USER_PROVIDER_PICTURE', 'constructor', 42];

    await Promise.all(types.map((type) => assert.rejects(enqueueTask({ type, payload: {} }), { name: 'TypeError', message: TYPE_MESSAGE }, String(type))));
    await assert.rejects(enqueueTask(), { name: 'TypeError', message: TYPE_MESSAGE });
  });

  test('refuses a task that does not fit the outbox with a TypeError, and a task outside withTransaction() with an Error, the revocation of a grant that belongs to nobody included, before any statement', async () => {
    const refused = [
      { type: TYPE, userId: 'user-1' },
      { type: TYPE, payload: [] },
      { type: TYPE, payload: null },
      { type: TYPE, dedupKey: '' },
      { type: TYPE, dedupKey: 'k'.repeat(OUTBOX_DEDUP_KEY_MAX_LENGTH + 1) },
    ];
    const outside = [
      { type: TYPE },
      {
        type: TYPE,
        userId: uuidv7(),
        payload: { pictureUrl: PICTURE_URL },
        dedupKey: 'k'.repeat(OUTBOX_DEDUP_KEY_MAX_LENGTH),
      },
      { type: REVOKE_TYPE, payload: REVOCATION_PAYLOAD, dedupKey: `${REVOKE_KEY_PREFIX}${uuidv7()}` },
    ];

    await Promise.all(refused.map((task) => assert.rejects(runPlain(() => enqueueTask(task)), { name: 'TypeError', message: new RegExp(`^${RegExp.escape(INSERT_SIGNATURE)} requires`) })));
    await Promise.all(outside.map((task) => assert.rejects(runPlain(() => enqueueTask(task)), {
      name: 'Error',
      message: `${INSERT_SIGNATURE} runs inside withTransaction(), with the event the row is for`,
    })));
  });
});

describe('cancelUserTasks: arguments', () => {
  test('refuses a user that is no UUID, a type that is not of TASK_TYPE and a reason that is no text with a TypeError, and a call outside withTransaction() with an Error, before any statement', async () => {
    const userId = uuidv7();
    const refused = [
      [undefined, `${CANCEL_SIGNATURE} requires the UUID of a user`],
      [{ userId: 'user-1', type: TYPE, reason: REASON }, `${CANCEL_SIGNATURE} requires the UUID of a user`],
      [{ userId, type: 'user.unknown', reason: REASON }, `${CANCEL_SIGNATURE} requires type to be one of ${TYPE_LIST}`],
      [{ userId, type: TYPE }, `${CANCEL_SIGNATURE} requires reason, the text the tasks keep as their last error`],
      [{ userId, type: TYPE, reason: '' }, `${CANCEL_SIGNATURE} requires reason, the text the tasks keep as their last error`],
    ];

    await Promise.all(refused.map(([options, message]) => assert.rejects(runPlain(() => cancelUserTasks(options)), { name: 'TypeError', message })));
    await assert.rejects(runPlain(() => cancelUserTasks({ userId, type: TYPE, reason: REASON })), {
      name: 'Error',
      message: `${CANCEL_SIGNATURE} runs inside withTransaction(), with the change that leaves the tasks nothing to do`,
    });
  });
});

describe('isTaskClaimed: arguments', () => {
  test('refuses a task without the UUIDs of its row and of its claim with a TypeError, and a call outside withTransaction() with an Error, before any statement', async () => {
    const refused = [
      [undefined, `${CLAIM_SIGNATURE} requires the UUID of a task`],
      [{ id: 'task-1', claimToken: uuidv7() }, `${CLAIM_SIGNATURE} requires the UUID of a task`],
      [{ id: uuidv7() }, `${CLAIM_SIGNATURE} requires the UUID of the claim of a task`],
      [{ id: uuidv7(), claimToken: null }, `${CLAIM_SIGNATURE} requires the UUID of the claim of a task`],
    ];

    await Promise.all(refused.map(([task, message]) => assert.rejects(runPlain(() => isTaskClaimed(task)), { name: 'TypeError', message })));
    await assert.rejects(runPlain(() => isTaskClaimed({ id: uuidv7(), claimToken: uuidv7() })), {
      name: 'Error',
      message: `${CLAIM_SIGNATURE} runs inside withTransaction(): the lock lasts as long as the transaction`,
    });
  });
});

describe('runPictureTask: a provider that is off', () => {
  test('cancels the task with "provider-off" and a warning, with no statement: a provider without credentials, one the config does not know and one that names no hosts of pictures', async () => {
    const sink = createLogSink();
    const userId = uuidv7();
    const context = openContext({
      oauth: { providers: [GOOGLE, PLAIN_PROVIDER] },
      logger: { level: 'warn', stream: sink.stream },
    });
    const providerIds = [GOOGLE.id, 'gone', PLAIN_PROVIDER.id];
    const outcomes = await Promise.all(providerIds.map((providerId) => runInContext(context, () => runPictureTask({ userId, providerId, pictureUrl: PICTURE_URL }))));

    assert.deepEqual(outcomes, providerIds.map(() => ({ status: 'cancelled', reason: 'provider-off' })));
    assert.deepEqual(
      findLogLines(sink, NOT_COPIED_MESSAGE).map((line) => [line.level, line.userId, line.providerId, line.reason]),
      providerIds.map((providerId) => [LOG_LEVEL.WARN, userId, providerId, 'provider-off']),
    );
  });

  test('takes the record of telegram while the Mini App is on, without credentials too, and goes on to the copy; cancels the task with "provider-off" without the bot, and with the bot while config.oauth.miniApp is null', async () => {
    const userId = uuidv7();
    const row = { id: uuidv7(), claimToken: uuidv7() };
    const runs = await Promise.all(TELEGRAM_CASES.map(async ([name, sections]) => {
      const sink = createLogSink();
      const context = openContext({ ...sections, logger: { level: 'warn', stream: sink.stream } });
      const outcome = await runInContext(context, () => runPictureTask({ userId, providerId: TELEGRAM.id, pictureUrl: PICTURE_URL }, row));
      const lines = findLogLines(sink, NOT_COPIED_MESSAGE).map((line) => [line.level, line.userId, line.providerId, line.reason]);

      return [name, outcome, lines];
    }));

    assert.deepEqual(runs, TELEGRAM_CASES.map(([name, , reason]) => [
      name,
      { status: 'cancelled', reason },
      [[LOG_LEVEL.WARN, userId, TELEGRAM.id, reason]],
    ]));
  });
});
