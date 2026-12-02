import { reportFailure } from '#core/alert/failure.js';
import { assertSessionNotRevoked } from '#core/auth/authenticate.js';
import { isSessionAlive } from '#core/auth/registry.js';
import { getContext, runInContext } from '#core/context/index.js';
import { createFailureEnvelope, describeFailure, logFailure } from '#core/error/handler.js';
import { AppError } from '#core/error/index.js';
import { createSchemaErrorFormatter } from '#core/error/validation.js';
import { prepareSocketDefinition } from '#core/realtime/socket-definition.js';
import { createEnvelope } from '#core/response/index.js';
import { SOCKET_DECORATOR, SOCKET_HANDLER } from '#core/schema/route.js';
import { BODY_PART } from '#core/schema/walk.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SOCKET_CLOSE_CODE, SOCKET_FRAME_TYPE } from '#enums/socket.js';
import { pLimit } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { isHeaderToken } from '#utils/header.js';
import { UUID_LENGTH } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import { isObject, isString, parseJsonObject } from '#utils/type.js';
import { takeWindowSlot } from '#utils/window.js';

const ADMIT_SIGNATURE = 'admitSocket(request, reply)';

const OPENED_MESSAGE = 'A socket opened';
const CLOSED_MESSAGE = 'A socket closed';
const SLOW_CLIENT_MESSAGE = 'A socket was cut: its client does not read what it is sent';
const SOCKET_FAILED_MESSAGE = 'A socket failed';
const PUSH_CHECK_FAILED_MESSAGE = 'A socket could not check its session after a push: the next beat tries again';

const UTF8 = 'utf8';

const MESSAGE_WINDOW_KEY = 'messages';

function isOpen(state) {
  return state.socket.readyState === state.socket.OPEN;
}

// An end the server made: its close, a cut, or an end of the hub, which may come once the close of the peer is under
// way. The close of the peer ends nothing: what the page sent before it still runs.
function isEnding(state) {
  return state.sentClose !== null || state.isCut || state.isEnded;
}

function isUnavailable(error) {
  return error instanceof AppError && error.code === ERROR_CODE.SERVICE_UNAVAILABLE_ERROR;
}

// The reason a close carries is the code itself: the longest one of the catalog fits the 123 bytes a close frame has.
function toCloseCode(code) {
  const { statusCode } = ERROR_CATALOG[code];

  if (statusCode === HTTP_STATUS.UNAUTHORIZED) {
    return SOCKET_CLOSE_CODE.UNAUTHORIZED;
  }

  return statusCode >= HTTP_STATUS.INTERNAL_SERVER_ERROR
    ? SOCKET_CLOSE_CODE.INTERNAL_ERROR
    : SOCKET_CLOSE_CODE.POLICY_VIOLATION;
}

function closeSocket(state, code, reason) {
  if (!isOpen(state)) {
    return false;
  }

  state.sentClose = { code, reason };
  state.socket.close(code, reason);

  return true;
}

// No close frame: it would wait behind the bytes the client does not read, or for a peer that is gone.
function cut(state) {
  state.isCut = true;
  state.socket.terminate();

  return true;
}

// The backlog is judged before the send, not after it: the kernel takes a large frame in parts, and what it has not
// taken yet would make one frame above the bound cut a client that reads all it is sent.
function write(state, text) {
  if (!isOpen(state)) {
    return false;
  }

  const bufferedBytes = state.socket.bufferedAmount;

  if (bufferedBytes > state.maxBufferedBytes) {
    state.log.warn({ realtime: { bufferedBytes } }, SLOW_CLIENT_MESSAGE);
    cut(state);

    return false;
  }

  state.socket.send(text);

  return true;
}

function sendEvent(state, type, data) {
  const serialize = state.pushes.get(type);

  if (serialize === undefined) {
    throw new TypeError(`socket.send(type, data) requires a type of the events of defineSocket(): "${String(type)}" is not one`);
  }

  if (!write(state, serialize({ type, ...createEnvelope({ data }) }))) {
    return false;
  }

  state.pushCount += 1;

  return true;
}

function sendReply(state, frame, data) {
  const serialize = state.replies.get(frame.type);

  return write(state, serialize({ type: frame.type, id: frame.id, ...createEnvelope({ data }) }));
}

function sendFailure(state, id, failure) {
  return write(state, JSON.stringify({ type: SOCKET_FRAME_TYPE.ERROR, id, ...createFailureEnvelope(failure, state.request.id) }));
}

// As the error handler and the alert plugin take the failure of a request. The body is the data of the message: the
// entries of a 422 and the column of a duplicate read their values there.
function reportSocketFailure(state, error, body) {
  const failure = describeFailure(error, { server: state.request.server, body }, state.appConfig);

  logFailure(error, failure, state.request);
  reportFailure(state.request, error);

  return failure;
}

// A check that says "alive" covers the pushes made before it began.
async function checkSession(state) {
  const { pushCount } = state;
  const isAlive = await isSessionAlive(state.sid);

  if (isAlive) {
    state.checkedPushCount = Math.max(state.checkedPushCount, pushCount);
  }

  return isAlive;
}

function readFailureBody(state, frame) {
  return state.validators.get(frame.type)
    ? frame.data
    : undefined;
}

// A message without a body schema gets no data: nothing unchecked reaches its handler. What AJV writes into the data,
// a default or a removed key, stays, as in the body of a route.
function readData(state, frame) {
  const validate = state.validators.get(frame.type);

  if (!validate) {
    return undefined;
  }

  if (validate(frame.data)) {
    return frame.data;
  }

  const error = state.formatErrors(validate.errors, BODY_PART);

  throw Object.assign(error, { validation: validate.errors, validationContext: BODY_PART });
}

async function answer(state, frame) {
  if (!(await checkSession(state))) {
    return closeSocket(state, SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED);
  }

  if (isEnding(state)) {
    return false;
  }

  const { handler } = state.definition.messages.get(frame.type) ?? {};

  // A newer page may send a type an older process does not know: it gets an answer, not a close it would loop on.
  if (handler === undefined) {
    throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
  }

  const result = await handler(state.handle, readData(state, frame));

  if (frame.id !== undefined) {
    sendReply(state, frame, result);
  }

  return true;
}

async function runMessage(state, frame) {
  if (isEnding(state)) {
    return false;
  }

  try {
    return await answer(state, frame);
  } catch (error) {
    return sendFailure(state, frame.id, reportSocketFailure(state, error, readFailureBody(state, frame)));
  }
}

// Only messages count against maxMessages: onOpen and onClose run in the same queue.
async function runCountedMessage(state, frame) {
  try {
    return await runMessage(state, frame);
  } finally {
    state.messageJobCount -= 1;
  }
}

async function runOpen(state) {
  if (isEnding(state)) {
    return false;
  }

  state.isStarted = true;

  try {
    await state.definition.onOpen?.(state.handle);
  } catch (error) {
    const { code } = reportSocketFailure(state, error, undefined);

    closeSocket(state, toCloseCode(code), code);
  }

  return true;
}

async function runClose(state) {
  if (!state.isStarted) {
    return false;
  }

  try {
    await state.definition.onClose?.(state.handle);
  } catch (error) {
    reportSocketFailure(state, error, undefined);
  }

  return true;
}

// A failure of the kit itself: the message it ran would wait for its answer for ever.
async function runJob(state, job) {
  try {
    await job();
  } catch (err) {
    state.log.error({ err }, SOCKET_FAILED_MESSAGE);
    closeSocket(state, SOCKET_CLOSE_CODE.INTERNAL_ERROR, ERROR_CODE.SERVER_ERROR);
  }

  return true;
}

// One job at a time, in the order the messages came; the queue only takes jobs that never reject.
function enqueue(state, job) {
  state.queue(() => runJob(state, job));

  return true;
}

function isFlooding(state) {
  const { isAllowed } = takeWindowSlot(state.windows, MESSAGE_WINDOW_KEY, {
    windowMs: state.windowMs,
    now: performance.now(),
    max: state.maxMessages,
  });

  return !isAllowed || state.messageJobCount >= state.maxMessages;
}

function isMessageId(id) {
  return id === undefined || (isHeaderToken(id) && id.length <= UUID_LENGTH);
}

// Keys a newer page may add are left out, not refused. A key the JSON body parser of a route refuses is refused here as
// well: a handler may copy the data as it would copy a body.
function readFrame(data) {
  const frame = parseJsonObject(data.toString(UTF8), { isPrototypeKeyRefused: true });

  return frame !== null && isString(frame.type) && isMessageId(frame.id)
    ? { type: frame.type, id: frame.id, data: frame.data }
    : null;
}

// ws still emits what it had read when the server closed or cut the socket: that is dropped.
function receive(state, data, isBinary) {
  if (isEnding(state)) {
    return false;
  }

  state.messageCount += 1;

  if (isBinary) {
    return closeSocket(state, SOCKET_CLOSE_CODE.UNSUPPORTED_DATA, ERROR_CODE.UNSUPPORTED_MEDIA_TYPE_ERROR);
  }

  if (isFlooding(state)) {
    return closeSocket(state, SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.RATE_LIMIT_ERROR);
  }

  const frame = readFrame(data);

  if (frame === null) {
    return closeSocket(state, SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.BAD_REQUEST_ERROR);
  }

  state.messageJobCount += 1;

  return enqueue(state, () => runCountedMessage(state, frame));
}

// A push goes out unchecked, where a stream checks its session before each event: the beat after one asks, in a slot of
// the limiter of the hub, as a stream reads. A 503 leaves the mark to the next beat.
async function checkPushedSession(state) {
  try {
    const isAlive = await state.hub.limit(() => (isOpen(state) ? checkSession(state) : null));

    if (isAlive === false) {
      closeSocket(state, SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED);
    }
  } catch (err) {
    if (!isUnavailable(err)) {
      state.log.warn({ err }, PUSH_CHECK_FAILED_MESSAGE);
    }
  } finally {
    state.isCheckingPush = false;
  }

  return true;
}

function startPushCheck(state) {
  if (state.isCheckingPush || state.pushCount === state.checkedPushCount) {
    return false;
  }

  state.isCheckingPush = true;
  runInContext(state.context, () => checkPushedSession(state));

  return true;
}

// The hub calls it synchronously: a pong missed since the last beat is a peer that is gone.
function beat(state) {
  if (!isOpen(state)) {
    return false;
  }

  if (state.isAwaitingPong) {
    return cut(state);
  }

  state.isAwaitingPong = true;
  state.socket.ping();

  return startPushCheck(state);
}

// WebSocket has no hint of when to come back: the page waits by its own rule after a 1001. The hub may end a socket
// whose close the peer has begun, where no close goes out: the mark drops the messages that wait all the same.
function end(state, { code } = {}) {
  state.isEnded = true;

  return code === undefined
    ? closeSocket(state, SOCKET_CLOSE_CODE.GOING_AWAY, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR)
    : closeSocket(state, toCloseCode(code), code);
}

// The event gives an empty reason after a close of ours: the line tells what the kit sent, and what the event gives
// otherwise, the peer's close or 1006. ws closes on each error it emits, the code of which only its warn line tells.
function logClose(state, code, reason) {
  const sent = state.sentClose;

  state.log.info({
    realtime: {
      code: sent?.code ?? code,
      reason: sent?.reason ?? String(reason),
      isClosedByServer: sent !== null || state.isCut || state.isBroken,
      durationMs: Math.round(performance.now() - state.openedAt),
      messageCount: state.messageCount,
    },
  }, CLOSED_MESSAGE);
}

// onClose runs after every message the socket took in before its close: each still runs after a close of the peer, and
// is dropped after one of the server. "closed" never rejects: the close of the hub awaits it beside those of the others.
async function settleClose(state, code, reason) {
  try {
    state.hub.remove(state.member);

    if (state.isJoined) {
      logClose(state, code, reason);
      await state.queue(() => runJob(state, () => runClose(state)));
    }
  } catch (err) {
    state.log.error({ err }, SOCKET_FAILED_MESSAGE);
  } finally {
    state.closed.resolve(true);
  }

  return true;
}

function markAlive(state) {
  state.isAwaitingPong = false;

  return true;
}

// The plugin logs the error itself.
function markBroken(state) {
  state.isBroken = true;

  return true;
}

// Listeners run outside any context, and what one throws reaches the socket that emits it, where it ends the process.
function listenGuarded(state, event, listener) {
  state.socket.on(event, (...args) => {
    try {
      runInContext(state.context, () => listener(...args));
    } catch (err) {
      state.log.error({ err }, SOCKET_FAILED_MESSAGE);
      cut(state);
    }
  });

  return true;
}

function watchSocket(state) {
  listenGuarded(state, 'message', (data, isBinary) => receive(state, data, isBinary));
  listenGuarded(state, 'pong', () => markAlive(state));
  listenGuarded(state, 'error', () => markBroken(state));
  listenGuarded(state, 'close', (code, reason) => settleClose(state, code, reason));

  return true;
}

// Both compilers keep what they compile by the route and the schema object, which the definition never changes.
function compileSocket(definition, request, reply) {
  const messages = [...definition.messages];

  return {
    validators: new Map(messages.map(([type, message]) => [type, message.body && request.compileValidationSchema(message.body)])),
    replies: new Map(messages.map(([type, message]) => [type, reply.compileSerializationSchema(message.frameSchema)])),
    pushes: new Map([...definition.events].map(([type, event]) => [type, reply.compileSerializationSchema(event.frameSchema)])),
  };
}

function createState(definition, socket, request) {
  const context = getContext();
  const { app, realtime } = context.config;

  return {
    definition,
    ...compileSocket(definition, request, request[SOCKET_DECORATOR]),
    socket,
    request,
    context,
    log: context.log,
    hub: context.realtime,
    appConfig: app,
    userId: request.user.id,
    sid: request.session.id,
    maxBufferedBytes: realtime.maxBufferedBytes,
    maxMessages: realtime.socket.maxMessages,
    windowMs: convertStringToMs(realtime.socket.messageWindow),
    formatErrors: createSchemaErrorFormatter(app.validation.maxErrors),
    queue: pLimit(1),
    windows: new Map(),
    openedAt: performance.now(),
    messageCount: 0,
    messageJobCount: 0,
    pushCount: 0,
    checkedPushCount: 0,
    isCheckingPush: false,
    isAwaitingPong: false,
    isStarted: false,
    isJoined: false,
    isCut: false,
    isEnded: false,
    isBroken: false,
    sentClose: null,
    closed: Promise.withResolvers(),
    handle: null,
    member: null,
  };
}

// No scopes: they were those of the upgrade, and a right is judged by the database, as a write judges it.
function toHandle(state, request) {
  const { params, query } = freezeDeep(structuredClone({ params: request.params, query: request.query }));

  return Object.freeze({
    user: Object.freeze({ id: state.userId }),
    params,
    query,
    send: (type, data) => sendEvent(state, type, data),
  });
}

function toMember(state) {
  return {
    userId: state.userId,
    sid: state.sid,
    context: state.context,
    closed: state.closed.promise,
    beat: () => beat(state),
    end: (options) => end(state, options),
    destroy: () => cut(state),
  };
}

// The plugin calls it on the stack of the upgrade, in its context: the listeners are on before anything can emit, and
// the socket joins the hub on the stack that admitSocket() checked the caps on.
function openSocket(definition, socket, request) {
  if (!request[SOCKET_DECORATOR]) {
    throw new Error(`The socket of ${request.method} ${request.url} opened without admitSocket(): the websocket plugin admits the sockets of defineSocket()`);
  }

  const state = createState(definition, socket, request);

  state.handle = toHandle(state, request);
  state.member = toMember(state);
  watchSocket(state);
  state.hub.join(state.member);
  state.isJoined = true;
  state.log.info({ realtime: { userId: state.userId } }, OPENED_MESSAGE);
  enqueue(state, () => runOpen(state));

  return true;
}

// The handler of a route of websocket: true. What a handler returns is the reply to a message with an id; a message
// without one is answered only when it fails.
export function defineSocket(definition) {
  const prepared = prepareSocketDefinition(definition);

  function serveSocket(socket, request) {
    return openSocket(prepared, socket, request);
  }

  serveSocket[SOCKET_HANDLER] = true;

  return serveSocket;
}

// Before the upgrade, so a refusal is an answer of HTTP: the socket joins the hub on the same synchronous stack, and no
// other open of the user comes in between. The reply is kept for the compilers of the route.
export function admitSocket(request, reply) {
  if (!isObject(request?.user) || !isObject(request?.session) || !reply) {
    throw new TypeError(`${ADMIT_SIGNATURE} requires the request of a signed-in user and its reply: a socket route has security: { auth: true }`);
  }

  const context = getContext();

  if (!context.realtime) {
    throw new Error(`${ADMIT_SIGNATURE} requires the realtime plugin: the context has no hub`);
  }

  assertSessionNotRevoked(context, request.session.id);
  context.realtime.assertRoom(request.user.id);
  request[SOCKET_DECORATOR] = reply;

  return true;
}
