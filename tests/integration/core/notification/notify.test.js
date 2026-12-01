import { createContext, runInContext } from '#core/context/index.js';
import { afterCommit, withTransaction } from '#core/db/transaction.js';
import { notify } from '#core/notification/index.js';
import { OUTBOX_DEDUP_KEY_MAX_LENGTH, WAKE_CHANNEL } from '#core/outbox/index.js';
import { publish } from '#core/redis/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { rejectionOf, waitFor } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertTypeError } from '#root/tests/helper/error.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import { SMS_TEST_ENV } from '#root/tests/helper/sms.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import { omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const testRedis = await createTestRedis();
const { up } = bindMigrator(testDb);

const SKIP = testDb.skip || testRedis.skip;

const {
  WEB,
  EMAIL,
  SMS,
  TELEGRAM,
} = NOTIFICATION_CHANNEL;
const BOTH = Object.freeze([WEB, EMAIL]);
const WELCOME = NOTIFICATION_TYPE.USER_WELCOME;
const LINKED = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
const VERIFY = NOTIFICATION_TYPE.USER_VERIFY_EMAIL;
const VERIFY_PHONE = NOTIFICATION_TYPE.USER_VERIFY_PHONE;
const EMAIL_CHANGED = NOTIFICATION_TYPE.USER_EMAIL_CHANGED;
const UNKNOWN_TYPE = 'user.unknown';
const UNKNOWN_CHANNEL = 'fax';
const NOTIFICATIONS_TABLE = 'notifications';

// notify() only writes rows: nothing listens on this port, and nothing has to.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
});

// The same for SMS: no provider is asked for anything, their settings only turn the channel on.
const PHONE_ENV = Object.freeze({ ...SMTP_ENV, ...SMS_TEST_ENV });

// The same for Telegram: no bot is asked for anything.
const EVERY_CHANNEL_ENV = Object.freeze({ ...PHONE_ENV, ...TELEGRAM_BOT_ENV });

// The id of a private chat is the id of its Telegram user, above 32 bits.
const CHAT_ID = 7123456789;

const WELCOME_PAYLOAD = Object.freeze({ firstName: 'Ada' });
const LINKED_AT = '2026-11-28T10:15:00.000Z';
const SECRET = '493201';

const TYPED_ADDRESS = ' Ada.Lovelace@Mail.Test ';
const ADDRESS = 'ada.lovelace@mail.test';

// A number of Ukraine as typed and in E.164; a national form without its country; one of the US, which the calling codes
// of the app leave out.
const TYPED_PHONE = ' +380 (50) 123-45-67 ';
const PHONE = '+380501234567';
const NATIONAL_PHONE = '050 123 45 67';
const FOREIGN_PHONE = '+12025550123';
const CODE = '012345';
const CODE_PAYLOAD = Object.freeze({ secret: Object.freeze({ code: CODE }), ttlMinutes: 10 });
const EMAIL_CHANGED_PAYLOAD = Object.freeze({
  email: 'ada.new@mail.test',
  ip: '203.0.113.7',
  changedAt: '2026-11-30T10:15:00.000Z',
  secret: Object.freeze({ token: SECRET }),
});

const ROLLBACK_MESSAGE = 'The event failed after notify()';
const OUTSIDE_MESSAGE = /runs inside withTransaction\(\)/;

const ROW_FIELDS = Object.freeze(['user_id', 'channel', 'type', 'payload', 'dedup_key', 'status', 'attempts', 'claim_token', 'read_at', 'last_error']);

const USER_SQL = `
  INSERT INTO users (
    id, email, email_verified_at, phone, phone_verified_at, telegram_chat_id, telegram_linked_at, is_email_muted,
    is_sms_muted, is_telegram_muted
  )
  VALUES (
    :id, :email, :verifiedAt, :phone, :phoneVerifiedAt, :chatId, IF(:chatId IS NULL, NULL, CURRENT_TIMESTAMP(3)), :isEmailMuted,
    :isSmsMuted, :isTelegramMuted
  )
`;

const wakes = [];

// The rows go through the pool of the test database, the wakes through the Redis of the test file: a context of both, as
// the one of a request holds them.
function openApp(env) {
  const pool = testDb.open({ env });
  const context = createContext({ ...pool.context, redis: testRedis.redis });

  return {
    config: pool.config,
    run: (fn) => runInContext(context, fn),
  };
}

const app = SKIP
  ? null
  : openApp(SMTP_ENV);
const offline = SKIP
  ? null
  : openApp({});
const phoneApp = SKIP
  ? null
  : openApp(PHONE_ENV);
const everyChannelApp = SKIP
  ? null
  : openApp(EVERY_CHANNEL_ENV);

if (!SKIP) {
  before(async () => {
    await up();
    testRedis.redis.subscribe(WAKE_CHANNEL, (message) => wakes.push(message));
    await waitFor(async () => (await testRedis.admin.pubsub('NUMSUB', testRedis.redis.toChannel(WAKE_CHANNEL)))[1] === 1, 'the subscription to the wakes');
  });

  // The wakes of the test before are let go of, those that are still on their way among them.
  beforeEach(async () => {
    await testDb.readRows(`DELETE FROM ${NOTIFICATIONS_TABLE}`);
    await takeWakes();
  });
}

// The wakes published since the last call, ended by a mark of its own: one client publishes them all, in order, so a wake
// that was published is in by the time the mark is.
async function takeWakes() {
  const mark = uuidv7();

  await publish(WAKE_CHANNEL, mark, { redis: testRedis.redis });
  await waitFor(() => wakes.includes(mark), 'the mark among the wakes');

  return wakes.splice(0, wakes.indexOf(mark) + 1).slice(0, -1);
}

async function insertUser({
  email = `${uuidv7()}@mail.test`,
  isConfirmed = true,
  phone = null,
  isPhoneConfirmed = phone !== null,
  chatId = null,
  isEmailMuted = false,
  isSmsMuted = false,
  isTelegramMuted = false,
} = {}) {
  const id = uuidv7();

  await testDb.readRows(USER_SQL, {
    id,
    email,
    verifiedAt: isConfirmed
      ? new Date()
      : null,
    phone,
    phoneVerifiedAt: isPhoneConfirmed
      ? new Date()
      : null,
    chatId,
    isEmailMuted,
    isSmsMuted,
    isTelegramMuted,
  });

  return id;
}

function notifyIn(target, options) {
  return target.run(() => withTransaction(() => notify(options)));
}

function welcomeOf(userId, overrides = {}) {
  return {
    to: { userId },
    type: WELCOME,
    payload: WELCOME_PAYLOAD,
    channels: BOTH,
    dedupKey: `welcome:${userId}`,
    ...overrides,
  };
}

// A code to the address it confirms, as sendVerificationCode() sends it.
function codeOf(userId, email, overrides = {}) {
  return {
    to: { userId, email },
    type: VERIFY,
    payload: CODE_PAYLOAD,
    channels: [EMAIL],
    ...overrides,
  };
}

// The same for a phone; "phone: null" for the confirmed phone of the user.
function phoneCodeOf(userId, phone, overrides = {}) {
  return {
    to: { userId, phone },
    type: VERIFY_PHONE,
    payload: CODE_PAYLOAD,
    channels: [SMS],
    ...overrides,
  };
}

// The email row first: the rows are ordered by channel.
function readRows(userId) {
  return testDb.readRows(`SELECT * FROM ${NOTIFICATIONS_TABLE} WHERE user_id = :userId ORDER BY channel, id`, { userId });
}

function readChannels(rows) {
  return rows.map((row) => row.channel);
}

describe('notify: the rows it writes', { skip: SKIP }, () => {
  test('writes the web row sent and the email row pending for a confirmed address, and wakes the workers after the commit', async () => {
    const userId = await insertUser();
    const committed = uuidv7();
    const written = await app.run(() => withTransaction(async () => {
      await afterCommit(() => publish(WAKE_CHANNEL, committed, { redis: testRedis.redis }));

      return notify(welcomeOf(userId));
    }));
    const [email, web] = await readRows(userId);

    assert.deepEqual(written, [{ id: web.id, channel: WEB }, { id: email.id, channel: EMAIL }]);
    assert.deepEqual(pick(web, ROW_FIELDS), {
      user_id: userId,
      channel: WEB,
      type: WELCOME,
      payload: WELCOME_PAYLOAD,
      dedup_key: `welcome:${userId}:${WEB}`,
      status: OUTBOX_STATUS.SENT,
      attempts: 0,
      claim_token: null,
      read_at: null,
      last_error: null,
    });
    assert.ok(web.sent_at instanceof Date);
    assert.deepEqual(pick(email, ROW_FIELDS), {
      ...pick(web, ROW_FIELDS),
      channel: EMAIL,
      dedup_key: `welcome:${userId}:${EMAIL}`,
      status: OUTBOX_STATUS.PENDING,
    });
    assert.equal(email.sent_at, null);
    assert.deepEqual(await takeWakes(), [committed, NOTIFICATIONS_TABLE]);
  });

  test('writes nothing and wakes nobody when the transaction of the event rolls back', async () => {
    const userId = await insertUser();
    const error = await rejectionOf(app.run(() => withTransaction(async () => {
      await notify(welcomeOf(userId));

      throw new Error(ROLLBACK_MESSAGE);
    })));

    assert.equal(error.message, ROLLBACK_MESSAGE);
    assert.deepEqual(await readRows(userId), []);
    assert.deepEqual(await takeWakes(), []);
  });

  test('writes one row for each channel for a dedupKey: the repeat writes nothing, gives no row and wakes nobody', async () => {
    const userId = await insertUser();
    const first = await notifyIn(app, welcomeOf(userId));
    const firstWakes = await takeWakes();
    const repeat = await notifyIn(app, welcomeOf(userId, { payload: { firstName: 'Eve' } }));
    const rows = await readRows(userId);

    assert.deepEqual(readChannels(first), BOTH);
    assert.deepEqual(firstWakes, [NOTIFICATIONS_TABLE]);
    assert.deepEqual(repeat, []);
    assert.deepEqual(await takeWakes(), []);
    assert.deepEqual(rows.map((row) => [row.channel, row.payload]), [[EMAIL, WELCOME_PAYLOAD], [WEB, WELCOME_PAYLOAD]]);
  });

  test('writes the rows of every call without a dedupKey', async () => {
    const userId = await insertUser();
    const options = welcomeOf(userId, { dedupKey: null });

    await notifyIn(app, options);
    await notifyIn(app, options);

    const rows = await readRows(userId);

    assert.deepEqual(readChannels(rows), [EMAIL, EMAIL, WEB, WEB]);
    assert.deepEqual(rows.map((row) => row.dedup_key), [null, null, null, null]);
  });

  test('writes the channels asked for only, and wakes the workers only for a row they send', async () => {
    const userId = await insertUser();
    const web = await notifyIn(app, welcomeOf(userId, { channels: [WEB], dedupKey: null }));
    const webWakes = await takeWakes();
    const email = await notifyIn(app, welcomeOf(userId, { channels: [EMAIL], dedupKey: null }));

    assert.deepEqual([readChannels(web), webWakes], [[WEB], []]);
    assert.deepEqual([readChannels(email), await takeWakes()], [[EMAIL], [NOTIFICATIONS_TABLE]]);
  });

  test('writes the web row only without the settings of SMTP, and wakes nobody', async () => {
    const userId = await insertUser();
    const written = await notifyIn(offline, welcomeOf(userId));

    assert.equal(offline.config.notification.email, null);
    assert.deepEqual(readChannels(written), [WEB]);
    assert.deepEqual(readChannels(await readRows(userId)), [WEB]);
    assert.deepEqual(await takeWakes(), []);
  });

  test('writes the web row only for a user whose address is not confirmed, or who has none', async () => {
    const unconfirmed = await insertUser({ isConfirmed: false });
    const addressless = await insertUser({ email: null, isConfirmed: false });

    await notifyIn(app, welcomeOf(unconfirmed));
    await notifyIn(app, welcomeOf(addressless));

    assert.deepEqual(readChannels(await readRows(unconfirmed)), [WEB]);
    assert.deepEqual(readChannels(await readRows(addressless)), [WEB]);
    assert.deepEqual(await takeWakes(), []);
  });

  test('writes the payload as JSON, without its secret in the web row it writes sent, and with it in the email row', async () => {
    const userId = await insertUser();
    const linkedAt = new Date(LINKED_AT);

    await notifyIn(app, {
      to: { userId },
      type: LINKED,
      payload: {
        providerName: 'Google',
        ip: '203.0.113.7',
        linkedAt,
        secret: SECRET,
      },
      channels: BOTH,
    });

    const [email, web] = await readRows(userId);
    const stored = { providerName: 'Google', ip: '203.0.113.7', linkedAt: LINKED_AT };

    assert.deepEqual(web.payload, stored);
    assert.deepEqual(email.payload, { ...stored, secret: SECRET });
  });

  test('takes a dedupKey that fills the column with the longest of its channels', async () => {
    const userId = await insertUser();
    const dedupKey = 'k'.repeat(OUTBOX_DEDUP_KEY_MAX_LENGTH - `:${EMAIL}`.length);

    await notifyIn(app, welcomeOf(userId, { dedupKey }));

    const [email, web] = await readRows(userId);

    assert.deepEqual([email.dedup_key.length, web.dedup_key], [OUTBOX_DEDUP_KEY_MAX_LENGTH, `${dedupKey}:${WEB}`]);
  });
});

describe('notify: an address of its own', { skip: SKIP }, () => {
  test('writes the email row of user.verify_email to the address it is given, normalized, for a user with no confirmed address or none at all, and wakes the workers', async () => {
    const users = await Promise.all([insertUser({ isConfirmed: false }), insertUser({ email: null, isConfirmed: false })]);
    const written = await mapSeries(users, (userId) => notifyIn(app, codeOf(userId, TYPED_ADDRESS)));
    const rows = await mapSeries(users, (userId) => readRows(userId));

    assert.deepEqual(written.map((list) => readChannels(list)), [[EMAIL], [EMAIL]]);
    assert.deepEqual(rows.map((list) => list.map((row) => pick(row, ['type', 'channel', 'status', 'payload']))), users.map(() => [{
      type: VERIFY,
      channel: EMAIL,
      status: OUTBOX_STATUS.PENDING,
      payload: { ...CODE_PAYLOAD, secret: { code: CODE, recipient: ADDRESS } },
    }]));
    assert.deepEqual(await takeWakes(), [NOTIFICATIONS_TABLE, NOTIFICATIONS_TABLE]);
  });

  test('keeps the address in the secret of the email row, beside the secret of the caller, and no secret in the web row it writes sent', async () => {
    const userId = await insertUser();

    await notifyIn(app, {
      to: { userId, email: TYPED_ADDRESS },
      type: EMAIL_CHANGED,
      payload: EMAIL_CHANGED_PAYLOAD,
      channels: BOTH,
    });

    const [email, web] = await readRows(userId);
    const stored = omit(EMAIL_CHANGED_PAYLOAD, ['secret']);

    assert.deepEqual([web.status, web.payload], [OUTBOX_STATUS.SENT, stored]);
    assert.deepEqual([email.status, email.payload], [OUTBOX_STATUS.PENDING, { ...stored, secret: { token: SECRET, recipient: ADDRESS } }]);
  });

  test('takes "email: null" for the confirmed contact, as a "to" without it, also for a type that takes no address of its own', async () => {
    const [confirmed, unconfirmed, welcomed] = await Promise.all([insertUser(), insertUser({ isConfirmed: false }), insertUser()]);
    const codes = await mapSeries([confirmed, unconfirmed], (userId) => notifyIn(app, codeOf(userId, null)));
    const welcome = await notifyIn(app, welcomeOf(welcomed, { to: { userId: welcomed, email: null } }));
    const [code] = await readRows(confirmed);
    const [welcomeEmail] = await readRows(welcomed);

    assert.deepEqual(codes.map((list) => readChannels(list)), [[EMAIL], []]);
    assert.deepEqual(code.payload, CODE_PAYLOAD);
    assert.deepEqual(await readRows(unconfirmed), []);
    assert.deepEqual(readChannels(welcome), BOTH);
    assert.deepEqual(welcomeEmail.payload, WELCOME_PAYLOAD);
  });

  test('writes no row for an address of its own without the settings of SMTP, and wakes nobody', async () => {
    const userId = await insertUser();

    assert.deepEqual(await notifyIn(offline, codeOf(userId, TYPED_ADDRESS)), []);
    assert.deepEqual(await readRows(userId), []);
    assert.deepEqual(await takeWakes(), []);
  });
});

describe('notify: an sms', { skip: SKIP }, () => {
  test('writes the sms row of user.verify_phone pending to the number it is given, in E.164 in the secret of the row, for a user with no confirmed phone, and wakes the workers', async () => {
    const userId = await insertUser();
    const written = await notifyIn(phoneApp, phoneCodeOf(userId, TYPED_PHONE));
    const rows = await readRows(userId);

    assert.deepEqual(readChannels(written), [SMS]);
    assert.deepEqual(rows.map((row) => pick(row, ['type', 'channel', 'status', 'payload', 'provider', 'provider_message_id'])), [{
      type: VERIFY_PHONE,
      channel: SMS,
      status: OUTBOX_STATUS.PENDING,
      payload: { ...CODE_PAYLOAD, secret: { code: CODE, recipient: PHONE } },
      provider: null,
      provider_message_id: null,
    }]);
    assert.deepEqual(await takeWakes(), [NOTIFICATIONS_TABLE]);
  });

  test('writes the sms row of the confirmed phone of a user for "phone: null", without a number of its own, and none for a phone that is not confirmed or that the calling codes of the app leave out', async () => {
    const confirmed = await insertUser({ phone: PHONE });
    const unconfirmed = await insertUser({ phone: PHONE, isPhoneConfirmed: false });
    const foreign = await insertUser({ phone: FOREIGN_PHONE });
    const users = [confirmed, unconfirmed, foreign];
    const written = await mapSeries(users, (userId) => notifyIn(phoneApp, phoneCodeOf(userId, null)));
    const rows = await mapSeries(users, (userId) => readRows(userId));

    assert.deepEqual(written.map((list) => readChannels(list)), [[SMS], [], []]);
    assert.deepEqual(rows.map((list) => list.map((row) => [row.channel, row.payload])), [[[SMS, CODE_PAYLOAD]], [], []]);
    assert.deepEqual(await takeWakes(), [NOTIFICATIONS_TABLE]);
  });

  test('writes no sms row for a type without an sms template, nor while no provider is on, and the other channels asked for get theirs', async () => {
    const [welcomed, offlineUser] = await Promise.all([insertUser({ phone: PHONE }), insertUser({ phone: PHONE })]);
    const welcome = await notifyIn(phoneApp, welcomeOf(welcomed, { channels: [WEB, EMAIL, SMS] }));
    const offlineWelcome = await notifyIn(app, welcomeOf(offlineUser, { channels: [WEB, SMS] }));
    const offlineCode = await notifyIn(app, phoneCodeOf(offlineUser, null));

    assert.deepEqual(Object.values(app.config.notification.sms.providers), [null, null]);
    assert.deepEqual([readChannels(welcome), readChannels(offlineWelcome), offlineCode], [BOTH, [WEB], []]);
    assert.deepEqual(readChannels(await readRows(welcomed)), [EMAIL, WEB]);
    assert.deepEqual(readChannels(await readRows(offlineUser)), [WEB]);
  });

  test('writes no row for a number of its own that the calling codes of the app leave out, nor for one while no provider is on, as for an email while SMTP is off: the number is one, the app does not text it', async () => {
    const userId = await insertUser({ phone: PHONE });

    assert.deepEqual(await notifyIn(phoneApp, phoneCodeOf(userId, FOREIGN_PHONE)), []);
    assert.deepEqual(await notifyIn(app, phoneCodeOf(userId, PHONE)), []);
    assert.deepEqual(await readRows(userId), []);
    assert.deepEqual(await takeWakes(), []);
  });

  test('refuses with a TypeError a number of its own that is no international number, and one for a type that is not isAddressable, and writes nothing', async () => {
    const userId = await insertUser({ phone: PHONE });
    const refusals = [
      [phoneCodeOf(userId, NATIONAL_PHONE), /requires to\.phone to be an address of the sms channel/],
      [phoneCodeOf(userId, ''), /requires to\.phone to be an address of the sms channel/],
      [welcomeOf(userId, { to: { userId, phone: PHONE }, channels: [WEB, SMS] }), /takes an address of its own only for a type whose template is isAddressable/],
      [phoneCodeOf(userId, PHONE, { channels: [EMAIL] }), /names to\.phone, which no listed channel takes/],
    ];

    await mapSeries(refusals, ([options, message]) => assert.rejects(notifyIn(phoneApp, options), (error) => assertTypeError(error, message)));

    assert.deepEqual(await readRows(userId), []);
    assert.deepEqual(await takeWakes(), []);
  });
});

describe('notify: a muted channel', { skip: SKIP }, () => {
  test('writes no row of a type the user may silence for a channel they have muted, the inbox gets its row, and the workers are not woken for none', async () => {
    const userId = await insertUser({ isEmailMuted: true });
    const written = await notifyIn(app, welcomeOf(userId));

    assert.deepEqual(readChannels(written), [WEB]);
    assert.deepEqual(readChannels(await readRows(userId)), [WEB]);
    assert.deepEqual(await takeWakes(), []);
  });

  test('writes the rows of a type the user may not silence to the channels they have muted: a security notice to email and Telegram, and the codes of an address and of a phone, and wakes the workers', async () => {
    const userId = await insertUser({
      phone: PHONE,
      chatId: CHAT_ID,
      isEmailMuted: true,
      isSmsMuted: true,
      isTelegramMuted: true,
    });
    const notice = await notifyIn(everyChannelApp, {
      to: { userId },
      type: LINKED,
      payload: { providerName: 'Google', ip: '203.0.113.7', linkedAt: LINKED_AT },
      channels: [WEB, EMAIL, TELEGRAM],
    });
    const code = await notifyIn(everyChannelApp, codeOf(userId, null));
    const phoneCode = await notifyIn(everyChannelApp, phoneCodeOf(userId, null));

    assert.deepEqual([readChannels(notice), readChannels(code), readChannels(phoneCode)], [[WEB, EMAIL, TELEGRAM], [EMAIL], [SMS]]);
    assert.deepEqual(readChannels(await readRows(userId)), [EMAIL, EMAIL, SMS, TELEGRAM, WEB]);
    assert.deepEqual(await takeWakes(), [NOTIFICATIONS_TABLE, NOTIFICATIONS_TABLE, NOTIFICATIONS_TABLE]);
  });

  test('takes the flag of each channel alone: a user who muted SMS still gets the email of a type they may silence', async () => {
    const userId = await insertUser({ phone: PHONE, isSmsMuted: true });

    assert.deepEqual(readChannels(await notifyIn(phoneApp, welcomeOf(userId))), BOTH);
    assert.deepEqual(readChannels(await readRows(userId)), [EMAIL, WEB]);
  });
});

describe('notify: refusals', { skip: SKIP }, () => {
  test('refuses an unknown type, a channel unknown or repeated, and a wrong recipient, payload or dedupKey with a TypeError, and writes nothing', async () => {
    const userId = await insertUser();
    const refusals = [
      [welcomeOf(userId, { type: UNKNOWN_TYPE }), /requires type to be a value of NOTIFICATION_TYPE that has a template/],
      [welcomeOf(userId, { type: 'constructor' }), /requires type/],
      [welcomeOf(userId, { type: undefined }), /requires type/],
      [welcomeOf(userId, { channels: [UNKNOWN_CHANNEL] }), /requires channels/],
      [welcomeOf(userId, { channels: [WEB, WEB] }), /requires channels/],
      [welcomeOf(userId, { channels: [] }), /requires channels/],
      [welcomeOf(userId, { channels: undefined }), /requires channels/],
      [welcomeOf(userId, { to: { userId: 'nobody' } }), /requires to\.userId/],
      [welcomeOf(userId, { to: null }), /requires to\.userId/],
      [welcomeOf(userId, { payload: null }), /requires payload/],
      [welcomeOf(userId, { payload: ['Ada'] }), /requires payload/],
      [welcomeOf(userId, { dedupKey: '' }), /requires dedupKey/],
      [welcomeOf(userId, { dedupKey: 42 }), /requires dedupKey/],
      [welcomeOf(userId, { dedupKey: 'k'.repeat(OUTBOX_DEDUP_KEY_MAX_LENGTH - `:${EMAIL}`.length + 1) }), /requires dedupKey/],
    ];

    await mapSeries(refusals, ([options, message]) => assert.rejects(notifyIn(app, options), (error) => assertTypeError(error, message)));

    assert.deepEqual(await readRows(userId), []);
    assert.deepEqual(await takeWakes(), []);
  });

  test('refuses with a TypeError an address of its own for a type that is not isAddressable, a key of "to" no listed channel takes, an address that is none, a secret the address cannot join and an address the caller put in the secret itself, and writes nothing', async () => {
    const userId = await insertUser();
    const planted = { secret: { recipient: ADDRESS } };
    const refusals = [
      [welcomeOf(userId, { payload: { ...WELCOME_PAYLOAD, ...planted } }), /payload\.secret\.recipient is where it keeps one/],
      [codeOf(userId, ADDRESS, { to: { userId }, payload: { ...CODE_PAYLOAD, secret: { ...CODE_PAYLOAD.secret, recipient: ADDRESS } } }), /payload\.secret\.recipient is where it keeps one/],
      [welcomeOf(userId, { to: { userId, email: ADDRESS } }), /takes an address of its own only for a type whose template is isAddressable/],
      [codeOf(userId, ADDRESS, { channels: [WEB] }), /names to\.email, which no listed channel takes/],
      [codeOf(userId, ADDRESS, { to: { userId, phone: PHONE } }), /names to\.phone, which no listed channel takes/],
      [codeOf(userId, 'ada.lovelace.mail.test'), /requires to\.email to be an address of the email channel/],
      [codeOf(userId, ''), /requires to\.email to be an address of the email channel/],
      [codeOf(userId, 42), /requires to\.email to be an address of the email channel/],
      [codeOf(userId, ADDRESS, { payload: { secret: CODE } }), /requires payload\.secret to be a plain object or absent/],
    ];

    await mapSeries(refusals, ([options, message]) => assert.rejects(notifyIn(app, options), (error) => assertTypeError(error, message)));

    assert.deepEqual(await readRows(userId), []);
    assert.deepEqual(await takeWakes(), []);
  });

  test('refuses a user that is not there with a TypeError', async () => {
    const userId = uuidv7();

    await assert.rejects(notifyIn(app, welcomeOf(userId)), (error) => assertTypeError(error, /requires to\.userId to be the id of a user/));
    assert.deepEqual(await readRows(userId), []);
  });

  test('refuses to run outside a transaction, before any statement', async () => {
    const userId = await insertUser();
    const error = await rejectionOf(app.run(() => notify(welcomeOf(userId))));

    assert.equal(error instanceof TypeError, false);
    assert.match(error.message, OUTSIDE_MESSAGE);
    assert.deepEqual(await readRows(userId), []);
  });
});
