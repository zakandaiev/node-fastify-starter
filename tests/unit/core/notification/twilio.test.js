import { createContext, runInContext } from '#core/context/index.js';
import { toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { ProviderRefusal } from '#core/notification/providers/failure.js';
import { twilioProvider } from '#core/notification/providers/twilio.js';
import { OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH } from '#core/outbox/index.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  createSmsReceiver,
  readSmsSection,
  signTwilioRequest,
  SMS_PATH,
  TWILIO_TEST_ENV,
} from '#root/tests/helper/sms.js';
import { mapSeries } from '#utils/async.js';
import { addToDate, nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';

const { TWILIO } = NOTIFICATION_PROVIDER;
const ACCOUNT_SID = TWILIO_TEST_ENV.APP_SMS_TWILIO_ACCOUNT_SID;
const AUTH_TOKEN = TWILIO_TEST_ENV.APP_SMS_TWILIO_AUTH_TOKEN;
const OTHER_ACCOUNT_SID = `AC${'f'.repeat(32)}`;
const OTHER_AUTH_TOKEN = '0'.repeat(32);
const SERVICE_SID = `MG${'0123456789abcdef'.repeat(2)}`;
const MESSAGE_SID = 'SM0123456789abcdef0123456789abcdef';

const PHONE = '+380671234567';
const TEXT = '048213 is your Acme code. Do not share it.';
const MESSAGE = Object.freeze({ text: TEXT });

const WEBHOOK_PATH = '/api/v1/webhooks/twilio';
const WEBHOOK_URL = `https://app.test${WEBHOOK_PATH}`;
const SIGNATURE_HEADER = 'x-twilio-signature';

const VALIDITY_MAX_SECONDS = 36000;
const TEN_MINUTES_SECONDS = 600;

// The seconds a slow machine may take between the moment a test reads the clock and the send.
const SEND_SLACK_SECONDS = 30;

const CONFIG = createTestConfig({ env: TWILIO_TEST_ENV });

// The example of the documentation of Twilio, with the signature it shows for it.
const DOCUMENTED = Object.freeze({
  url: 'https://mycompany.com/myapp.php?foo=1&bar=2',
  params: Object.freeze({
    CallSid: 'CA1234567890ABCDE',
    Caller: '+12349013030',
    Digits: '1234',
    From: '+12349013030',
    To: '+18005551212',
  }),
  authToken: '12345',
  signature: '0/KCTR6DLpKmkAf8muzZqo1nDgQ=',
});

async function openTwilio(t, {
  respond,
  env = {},
  sms = {},
  settings: overrides = {},
} = {}) {
  const receiver = await createSmsReceiver(t, respond);
  const config = createTestConfig({ env, notification: { sms: readSmsSection(receiver, { env: { ...TWILIO_TEST_ENV, ...sms }, failover: [TWILIO] }) } });
  const settings = { ...config.notification.sms.providers.twilio, ...overrides };
  const context = createContext({ config, log: createLogger(config.logger) });

  function send({ notificationId = uuidv7(), expiresAt = null } = {}) {
    return runInContext(context, () => twilioProvider.send(MESSAGE, PHONE, {
      settings,
      config,
      notificationId,
      expiresAt,
    }));
  }

  return { receiver, send };
}

async function sendOnce(t, options = {}, sendOptions = {}) {
  const { receiver, send } = await openTwilio(t, options);
  const sent = await send(sendOptions);

  return { sent, request: receiver.requests[0] };
}

function refusalOf(status, providerCode = null) {
  return new ProviderRefusal({ provider: TWILIO, status, providerCode });
}

function wayFailureOf(reason, code) {
  return toUpstreamAppError(new UpstreamError(reason, { service: 'sms-twilio', code }));
}

// A report as the form parser of the route leaves it: the raw body, the address with its query, the headers.
function createReport(params, { signature = null, query = `?id=${uuidv7()}` } = {}) {
  const url = `${WEBHOOK_PATH}${query}`;

  return {
    url,
    rawBody: new URLSearchParams(params).toString(),
    headers: signature === null
      ? {}
      : { [SIGNATURE_HEADER]: signature },
  };
}

function createStatusParams(overrides = {}) {
  return {
    AccountSid: ACCOUNT_SID,
    ApiVersion: '2010-04-01',
    From: '+15005550006',
    MessageSid: MESSAGE_SID,
    MessageStatus: 'delivered',
    SmsSid: MESSAGE_SID,
    SmsStatus: 'delivered',
    To: PHONE,
    ...overrides,
  };
}

// Signs the report for the address of the webhook with the query it carries.
function createSignedReport(params, { query = `?id=${uuidv7()}`, url = `${WEBHOOK_URL}${query}`, authToken = AUTH_TOKEN } = {}) {
  return createReport(params, { query, signature: signTwilioRequest(url, params, authToken) });
}

function verify(request, config = CONFIG) {
  return twilioProvider.verifyWebhook(request, { settings: config.notification.sms.providers.twilio, config });
}

function hmacOf(data, authToken = AUTH_TOKEN) {
  return createHmac('sha1', authToken).update(data).digest('base64');
}

function parse(status, { id = uuidv7(), errorCode, messageSid } = {}) {
  return twilioProvider.parseWebhook({ query: { id }, body: { MessageSid: messageSid, MessageStatus: status, ErrorCode: errorCode } });
}

describe('twilioProvider.send(): the request', () => {
  test('posts the message as a form to the Messages resource of the account, with Basic credentials of the account, and takes the sid of the answer for the id of the message', async (t) => {
    const notificationId = uuidv7();
    const { sent, request } = await sendOnce(t, {}, { notificationId });

    assert.deepEqual(sent, { providerMessageId: MESSAGE_SID });
    assert.equal(request.method, 'POST');
    assert.equal(request.path, SMS_PATH.TWILIO_MESSAGES);
    assert.equal(request.headers.authorization, `Basic ${Buffer.from(`${ACCOUNT_SID}:${AUTH_TOKEN}`).toString('base64')}`);
    assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(request.headers.accept, 'application/json');
    assert.deepEqual(request.body, {
      To: PHONE,
      From: TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM,
      Body: TEXT,
      StatusCallback: `${WEBHOOK_URL}?id=${notificationId}`,
    });
  });

  test('asks for a report of the delivery at the webhook of the app, with the id of the notification, only over https: Twilio posts reports to nothing else', async (t) => {
    const { request } = await sendOnce(t, { env: { APP_PROTOCOL: 'http' } });

    assert.equal(Object.hasOwn(request.body, 'StatusCallback'), false);
    assert.deepEqual(Object.keys(request.body), ['To', 'From', 'Body']);
  });

  test('names the validity of the message by the whole seconds left to the end its payload names, from 1 to 36000, and none without an end', async (t) => {
    const now = nowUtc();
    const cases = [
      [addToDate(now, '10m').toISOString(), (validity) => validity > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && validity <= TEN_MINUTES_SECONDS],
      [addToDate(now, '10m'), (validity) => validity > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && validity <= TEN_MINUTES_SECONDS],
      [addToDate(now, '1d').toISOString(), (validity) => validity === VALIDITY_MAX_SECONDS],
      [addToDate(now, '-1m').toISOString(), (validity) => validity === 1],
    ];
    const { receiver, send } = await openTwilio(t);

    await mapSeries(cases, ([expiresAt]) => send({ expiresAt }));
    receiver.requests.forEach((request, index) => {
      const [expiresAt, isExpected] = cases[index];

      assert.match(request.body.ValidityPeriod, /^\d+$/, String(expiresAt));
      assert.equal(isExpected(Number(request.body.ValidityPeriod)), true, `${expiresAt}: ${request.body.ValidityPeriod}`);
    });
  });

  test('names no validity for a payload without an end it can read', async (t) => {
    const { receiver, send } = await openTwilio(t);

    await send({ expiresAt: null });
    await send({ expiresAt: 'tomorrow' });
    receiver.requests.forEach((request) => assert.equal(Object.hasOwn(request.body, 'ValidityPeriod'), false));
  });

  test('sends from a Messaging Service rather than a number when the sender is the SID of one, which picks the number itself', async (t) => {
    const { request } = await sendOnce(t, { sms: { APP_SMS_TWILIO_FROM: SERVICE_SID } });

    assert.equal(request.body.MessagingServiceSid, SERVICE_SID);
    assert.equal(Object.hasOwn(request.body, 'From'), false);
  });

  test('sends from a sender name as it is typed', async (t) => {
    const { request } = await sendOnce(t, { sms: { APP_SMS_TWILIO_FROM: 'Acme' } });

    assert.equal(request.body.From, 'Acme');
    assert.equal(Object.hasOwn(request.body, 'MessagingServiceSid'), false);
  });

  test('takes the sender from the settings: messagingServiceSid while it is set, whatever from holds, and from only while it is null', async (t) => {
    const from = TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM;
    const service = await sendOnce(t, { settings: { from, messagingServiceSid: SERVICE_SID } });
    const number = await sendOnce(t, { settings: { from, messagingServiceSid: null } });

    assert.equal(service.request.body.MessagingServiceSid, SERVICE_SID);
    assert.equal(Object.hasOwn(service.request.body, 'From'), false);
    assert.equal(number.request.body.From, from);
    assert.equal(Object.hasOwn(number.request.body, 'MessagingServiceSid'), false);
  });

  test('gives null for the id of the message of an answer without a sid', async (t) => {
    const { sent } = await sendOnce(t, { respond: () => ({ status: 201, body: { status: 'queued' } }) });

    assert.deepEqual(sent, { providerMessageId: null });
  });
});

describe('twilioProvider.send(): a refusal', () => {
  test('rejects with a ProviderRefusal that names the provider, the status and the code of the answer, never its text, which quotes the recipient', async (t) => {
    const answer = { status: 400, body: { code: 21211, message: `The 'To' number ${PHONE} is not a valid phone number.`, status: 400 } };
    const { send } = await openTwilio(t, { respond: () => answer });
    const error = await rejectionOf(send());
    const written = JSON.stringify([serializeError(error), error.message]);

    assert.equal(error instanceof ProviderRefusal, true);
    assert.equal(error.message, 'twilio refused the message: HTTP 400, code 21211');
    assert.deepEqual([error.provider, error.status, error.providerCode, error.isTokenCall], [TWILIO, 400, 21211, false]);
    assert.equal(written.includes(PHONE.slice(1)), false);
    assert.equal(written.includes(answer.body.message), false);
    assert.deepEqual(twilioProvider.classify(error), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-recipient' });
  });

  test('rejects a refusal without a body of JSON with no code', async (t) => {
    const { send } = await openTwilio(t, { respond: () => ({ status: 503 }) });
    const error = await rejectionOf(send());

    assert.equal(error.message, 'twilio refused the message: HTTP 503');
    assert.equal(error.providerCode, null);
    assert.deepEqual(twilioProvider.classify(error), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' });
  });

  test('rejects a connection nothing takes with the failure of the way there, which classify() reads as surely unsent', async (t) => {
    const { send } = await openTwilio(t, { settings: { apiUrl: `http://127.0.0.1:${await getFreePort()}/twilio` } });
    const error = await rejectionOf(send());

    assert.deepEqual(twilioProvider.classify(error), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unreached' });
  });
});

describe('twilioProvider.classify()', () => {
  const CASES = [
    ['an invalid number', refusalOf(400, 21211), CHANNEL_FAILURE.PERMANENT, 'invalid-recipient'],
    ['a number that is no mobile', refusalOf(400, 21614), CHANNEL_FAILURE.PERMANENT, 'not-mobile'],
    ['a recipient that opted out of the sender', refusalOf(400, 21610), CHANNEL_FAILURE.PERMANENT, 'opted-out'],
    ['credentials refused', refusalOf(401, 20003), CHANNEL_FAILURE.REFUSED, 'auth'],
    ['a 401 without a code', refusalOf(401), CHANNEL_FAILURE.REFUSED, 'auth'],
    ['a region the account has not enabled', refusalOf(400, 21408), CHANNEL_FAILURE.REFUSED, 'code-21408'],
    ['a sender number that is not valid', refusalOf(400, 21212), CHANNEL_FAILURE.REFUSED, 'code-21212'],
    ['a sender number the account cannot use', refusalOf(400, 21606), CHANNEL_FAILURE.REFUSED, 'code-21606'],
    ['a pair of sender and recipient it cannot route', refusalOf(400, 21612), CHANNEL_FAILURE.REFUSED, 'code-21612'],
    ['a number the account cannot reach with its sender', refusalOf(400, 21609), CHANNEL_FAILURE.REFUSED, 'code-21609'],
    ['a body over the length the API takes', refusalOf(400, 21617), CHANNEL_FAILURE.REFUSED, 'code-21617'],
    ['a Messaging Service without senders', refusalOf(400, 21704), CHANNEL_FAILURE.REFUSED, 'code-21704'],
    ['a recipient that is the sender', refusalOf(400, 21266), CHANNEL_FAILURE.REFUSED, 'code-21266'],
    ['a resource that is not there', refusalOf(404, 20404), CHANNEL_FAILURE.REFUSED, 'code-20404'],
    ['a 403 without a code', refusalOf(403), CHANNEL_FAILURE.REFUSED, 'code-403'],
    ['a 400 without a code', refusalOf(400), CHANNEL_FAILURE.REFUSED, 'code-400'],
    ['a limit of the API', refusalOf(429, 20429), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a 429 without a code', refusalOf(429), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a fault of the server', refusalOf(500, 20500), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a 503', refusalOf(503), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a refused connection', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNREFUSED'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a name that is not found', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ENOTFOUND'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a lookup that failed for now', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'EAI_AGAIN'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a host out of reach', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'EHOSTUNREACH'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a network out of reach', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ENETUNREACH'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a connection the connect deadline of fetch() ended before its TLS was up', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'UND_ERR_CONNECT_TIMEOUT'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a self-signed certificate the app does not trust', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'DEPTH_ZERO_SELF_SIGNED_CERT'), CHANNEL_FAILURE.REFUSED, 'tls'],
    ['an expired certificate', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'CERT_HAS_EXPIRED'), CHANNEL_FAILURE.REFUSED, 'tls'],
    ['https to a port that speaks plain http', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ERR_SSL_WRONG_VERSION_NUMBER'), CHANNEL_FAILURE.REFUSED, 'tls'],
    ['a deadline', wayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.UNKNOWN, 'timeout'],
    ['a connection reset', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['a socket the other side closed', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'UND_ERR_SOCKET'), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['a network failure without a code', wayFailureOf(UPSTREAM_FAILURE.NETWORK), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['an answer over its ceiling', wayFailureOf(UPSTREAM_FAILURE.TOO_LARGE), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['an address that is no URL', wayFailureOf(UPSTREAM_FAILURE.INVALID_URL), CHANNEL_FAILURE.REFUSED, 'address'],
    ['an error of no call', new TypeError('Unexpected'), CHANNEL_FAILURE.TEMPORARY, null],
  ];

  CASES.forEach(([what, error, kind, reason]) => {
    test(`"${kind}" for ${what}`, () => {
      assert.deepEqual(twilioProvider.classify(error), { kind, reason });
    });
  });
});

describe('twilioProvider.verifyWebhook()', () => {
  test('signTwilioRequest() of the tests signs as the documentation of Twilio does: its example gives the signature the documentation shows', () => {
    assert.equal(signTwilioRequest(DOCUMENTED.url, DOCUMENTED.params, DOCUMENTED.authToken), DOCUMENTED.signature);
  });

  test('takes the parameters of the documented example signed over the address of the webhook, with the AccountSid of the app', () => {
    const params = { ...DOCUMENTED.params, AccountSid: ACCOUNT_SID };

    assert.equal(verify(createSignedReport(params)), true);
  });

  test('signs the address of the webhook with the query of the request, and then each name and value of the raw body sorted by name', () => {
    const id = uuidv7();
    const params = { MessageStatus: 'delivered', AccountSid: ACCOUNT_SID, MessageSid: MESSAGE_SID };
    const data = `${WEBHOOK_URL}?id=${id}AccountSid${ACCOUNT_SID}MessageSid${MESSAGE_SID}MessageStatusdelivered`;

    assert.equal(verify(createReport(params, { query: `?id=${id}`, signature: hmacOf(data) })), true);
    assert.equal(verify(createReport(params, { query: `?id=${id}`, signature: hmacOf(data, OTHER_AUTH_TOKEN) })), false);
  });

  test('signs the values as Twilio sent them, decoded from the form: a "+" of a number and a space', () => {
    const params = createStatusParams({ Body: 'Your code is 048213', To: '+380 67 123 45 67' });
    const report = createSignedReport(params);

    assert.equal(report.rawBody.includes('Body=Your+code+is+048213'), true);
    assert.equal(report.rawBody.includes('To=%2B380'), true);
    assert.equal(verify(report), true);
  });

  test('counts every parameter of the raw body, also those the schema of the route does not name: Twilio adds parameters without notice', () => {
    const params = createStatusParams();
    const signed = createSignedReport(params);
    const { AccountSid, MessageStatus } = params;

    assert.equal(verify(signed), true);
    assert.equal(verify({ ...signed, rawBody: `${signed.rawBody}&NewField=1` }), false);
    assert.equal(verify({ ...signed, rawBody: new URLSearchParams({ AccountSid, MessageStatus }).toString() }), false);
    assert.equal(verify({ ...signed, rawBody: signed.rawBody.replace('MessageStatus=delivered', 'MessageStatus=failed') }), false);
  });

  test('signs a name given twice once for each of its values, the values sorted, as Twilio signs a list', () => {
    const id = uuidv7();
    const rawBody = `AccountSid=${ACCOUNT_SID}&Tag=b&Tag=a&MessageStatus=sent`;
    const sorted = `${WEBHOOK_URL}?id=${id}AccountSid${ACCOUNT_SID}MessageStatussentTagaTagb`;
    const unsorted = `${WEBHOOK_URL}?id=${id}AccountSid${ACCOUNT_SID}MessageStatussentTagbTaga`;
    const url = `${WEBHOOK_PATH}?id=${id}`;

    assert.equal(verify({ url, rawBody, headers: { [SIGNATURE_HEADER]: hmacOf(sorted) } }), true);
    assert.equal(verify({ url, rawBody, headers: { [SIGNATURE_HEADER]: hmacOf(unsorted) } }), false);
  });

  test('signs the query of the request: a report whose query is not the one signed is refused', () => {
    const params = createStatusParams();
    const id = uuidv7();
    const signed = createSignedReport(params, { query: `?id=${id}` });

    assert.equal(verify(signed), true);
    assert.equal(verify({ ...signed, url: `${WEBHOOK_PATH}?id=${uuidv7()}` }), false);
    assert.equal(verify({ ...signed, url: WEBHOOK_PATH }), false);
    assert.equal(verify({ ...signed, url: `${WEBHOOK_PATH}?id=${id}&extra=1` }), false);
    assert.equal(verify(createSignedReport(params, { query: '' })), true);
  });

  test('signs the address of the app, never the host or the path the request names: a proxy in front of the app changes neither', () => {
    const params = createStatusParams();
    const query = `?id=${uuidv7()}`;

    assert.equal(verify(createSignedReport(params, { query, url: `https://evil.test${WEBHOOK_PATH}${query}` })), false);
    assert.equal(verify(createSignedReport(params, { query, url: `https://app.test/api/v1/webhooks/other${query}` })), false);
  });

  test('takes the signature over the address with its default port written out, as Twilio may sign it, and no other port', () => {
    const params = createStatusParams();
    const query = `?id=${uuidv7()}`;
    const httpConfig = createTestConfig({ env: { ...TWILIO_TEST_ENV, APP_PROTOCOL: 'http' } });

    assert.equal(verify(createSignedReport(params, { query, url: `https://app.test:443${WEBHOOK_PATH}${query}` })), true);
    assert.equal(verify(createSignedReport(params, { query, url: `https://app.test:8443${WEBHOOK_PATH}${query}` })), false);
    assert.equal(verify(createSignedReport(params, { query, url: `https://app.test:80${WEBHOOK_PATH}${query}` })), false);
    assert.equal(verify(createSignedReport(params, { query, url: `http://app.test:80${WEBHOOK_PATH}${query}` }), httpConfig), true);
    assert.equal(verify(createSignedReport(params, { query, url: `http://app.test${WEBHOOK_PATH}${query}` }), httpConfig), true);
  });

  test('takes the signature over the address with the port APP_HOST names', () => {
    const params = createStatusParams();
    const query = `?id=${uuidv7()}`;
    const config = createTestConfig({ env: { ...TWILIO_TEST_ENV, APP_HOST: 'app.test:8443' } });

    assert.equal(verify(createSignedReport(params, { query, url: `https://app.test:8443${WEBHOOK_PATH}${query}` }), config), true);
    assert.equal(verify(createSignedReport(params, { query, url: `https://app.test${WEBHOOK_PATH}${query}` }), config), false);
  });

  test('refuses a report of another account, even one signed with the token of the app, and a report that names no account', () => {
    const { AccountSid, ...withoutAccount } = createStatusParams();

    assert.equal(verify(createSignedReport(createStatusParams({ AccountSid: OTHER_ACCOUNT_SID }))), false);
    assert.equal(verify(createSignedReport(withoutAccount)), false);
    assert.equal(AccountSid, ACCOUNT_SID);
  });

  test('refuses a report without the signature, with an empty one, with one of another token or with a header given twice', () => {
    const params = createStatusParams();
    const signed = createSignedReport(params);
    const signature = signed.headers[SIGNATURE_HEADER];
    const headers = [{}, { [SIGNATURE_HEADER]: '' }, { [SIGNATURE_HEADER]: [signature, signature] }, { [SIGNATURE_HEADER]: signature.toLowerCase() }];

    headers.forEach((header) => assert.equal(verify({ ...signed, headers: header }), false, JSON.stringify(header)));
    assert.equal(verify(createSignedReport(params, { authToken: OTHER_AUTH_TOKEN })), false);
  });

  test('refuses a request without the raw body the form parser keeps', () => {
    const signed = createSignedReport(createStatusParams());

    [null, undefined, {}].forEach((rawBody) => assert.equal(verify({ ...signed, rawBody }), false, String(rawBody)));
  });
});

describe('twilioProvider.parseWebhook()', () => {
  test('reads a delivered message as a report of the row the address of the callback names, and of the message the MessageSid names', () => {
    const id = uuidv7();

    assert.deepEqual(parse('delivered', { id, messageSid: MESSAGE_SID }), [{
      notificationId: id,
      providerMessageId: MESSAGE_SID,
      isDelivered: true,
      reason: null,
      isAppFailure: false,
    }]);
  });

  test('reads an undelivered and a failed message as one that never will be, with the status and the code for its reason', () => {
    const id = uuidv7();

    assert.deepEqual(parse('undelivered', { id, errorCode: '30003', messageSid: MESSAGE_SID }), [{
      notificationId: id,
      providerMessageId: MESSAGE_SID,
      isDelivered: false,
      reason: 'undelivered-30003',
      isAppFailure: false,
    }]);
    assert.deepEqual(parse('failed', { id, errorCode: '30008' })[0].reason, 'failed-30008');
    assert.deepEqual(parse('failed', { id })[0].reason, 'failed');
    assert.deepEqual(parse('undelivered', { id, errorCode: 'none' })[0].reason, 'undelivered');
  });

  test('names the message by a MessageSid its column can hold, of up to OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH characters, and by null without one: the report still names its row', () => {
    const id = uuidv7();
    const longest = 'S'.repeat(OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH);

    assert.equal(parse('delivered', { id, messageSid: longest })[0].providerMessageId, longest);
    [undefined, null, '', `${longest}S`, 42, [MESSAGE_SID, MESSAGE_SID]].forEach((messageSid) => {
      const [report] = parse('failed', { id, messageSid });

      assert.deepEqual([report.notificationId, report.providerMessageId], [id, null], JSON.stringify(messageSid));
    });
  });

  test('marks a failure the app has to fix: a full queue, a suspended account, a filtered text, an unregistered sender, the defence against pumping', () => {
    ['30001', '30002', '30007', '30032', '30034', '30450'].forEach((errorCode) => {
      assert.equal(parse('failed', { errorCode })[0].isAppFailure, true, errorCode);
      assert.equal(parse('undelivered', { errorCode })[0].isAppFailure, true, errorCode);
    });
    ['30003', '30005', '30006', '30008', '21610'].forEach((errorCode) => {
      assert.equal(parse('undelivered', { errorCode })[0].isAppFailure, false, errorCode);
    });
  });

  test('gives no report of a status between the first and the last', () => {
    ['queued', 'accepted', 'sending', 'sent', 'scheduled', 'read', 'receiving', 'received', 'canceled', 'Delivered', '', undefined].forEach((status) => {
      assert.deepEqual(parse(status), [], String(status));
    });
  });

  test('gives no report without the id of a row in the address, or with one that is no UUID', () => {
    const requests = [
      { query: {}, body: { MessageStatus: 'delivered' } },
      { query: { id: 'not-a-uuid' }, body: { MessageStatus: 'delivered' } },
      { query: { id: [uuidv7(), uuidv7()] }, body: { MessageStatus: 'delivered' } },
      { body: { MessageStatus: 'delivered' } },
    ];

    requests.forEach((request) => assert.deepEqual(twilioProvider.parseWebhook(request), [], JSON.stringify(request.query)));
  });

  test('describes its route: a form, the id of the row in the query, and the parameters it reads in the body', () => {
    assert.equal(twilioProvider.webhook.mediaType, 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.keys(twilioProvider.webhook.query), ['id']);
    assert.deepEqual(Object.keys(twilioProvider.webhook.body).sort(), ['AccountSid', 'ErrorCode', 'MessageSid', 'MessageStatus']);
  });
});
