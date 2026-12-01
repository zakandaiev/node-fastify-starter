import { getContext } from '#core/context/index.js';
import { alertChannelFailure, alertFailover, CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { kyivstarProvider } from '#core/notification/providers/kyivstar.js';
import { telegramProvider } from '#core/notification/providers/telegram.js';
import { twilioProvider } from '#core/notification/providers/twilio.js';
import { readLastRowLeaseMs } from '#core/outbox/drain.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { assertDurations, convertStringToMs } from '#utils/date.js';
import { isUuid } from '#utils/id.js';
import {
  isArray,
  isNonEmptyArray,
  isNonEmptyString,
  isObject,
  isPositiveInteger,
  isString,
} from '#utils/type.js';

// A provider is on while its settings are in config.notification.<channel>.providers; another one is one more record here
// and in that section.
export const NOTIFICATION_PROVIDERS = Object.freeze({
  [NOTIFICATION_PROVIDER.TWILIO]: twilioProvider,
  [NOTIFICATION_PROVIDER.KYIVSTAR]: kyivstarProvider,
  [NOTIFICATION_PROVIDER.TELEGRAM]: telegramProvider,
});

const INTERNATIONAL_PREFIX = '+';
const KEY_SEPARATOR = ':';

const DURATION_KEYS = Object.freeze(['channelTimeout', 'tokenRefreshMargin', 'defaultTokenLife']);
const BOT_DURATION_KEYS = Object.freeze(['linkTtl']);

// A country code of E.164 and the start of a region of one: up to six digits, never a leading 0.
const CALLING_CODE_REGEXP = /^[1-9][0-9]{0,5}$/;

const PROVIDER_CHANNELS = Object.freeze([...new Set(Object.values(NOTIFICATION_PROVIDERS).map((provider) => provider.channel))]);

export function findNotificationProvider(id) {
  return isString(id) && Object.hasOwn(NOTIFICATION_PROVIDERS, id)
    ? NOTIFICATION_PROVIDERS[id]
    : null;
}

export function readProviderSettings(config, provider) {
  return config.notification[provider.channel]?.providers?.[provider.id] ?? null;
}

// The providers of a channel that are on, in the order its failover names them.
export function listChannelProviders(config, channelName) {
  return (config.notification[channelName]?.failover ?? [])
    .map((id) => findNotificationProvider(id))
    .filter((provider) => provider !== null && readProviderSettings(config, provider) !== null);
}

// The providers on whose reports the app takes: each has a webhook route of its own.
export function listWebhookProviders(config) {
  return Object.values(NOTIFICATION_PROVIDERS)
    .filter((provider) => provider.webhook !== undefined && readProviderSettings(config, provider) !== null);
}

export function hasCallingCode(callingCodes, recipient) {
  if (callingCodes === null) {
    return true;
  }

  return isString(recipient)
    && recipient.startsWith(INTERNATIONAL_PREFIX)
    && callingCodes.some((code) => recipient.startsWith(`${INTERNATIONAL_PREFIX}${code}`));
}

export function listCandidates(config, channelName, recipient) {
  return listChannelProviders(config, channelName).filter((provider) => hasCallingCode(provider.callingCodes, recipient));
}

function describeFailure({ provider, kind, reason }) {
  return [provider, kind, reason].filter(Boolean).join(KEY_SEPARATOR);
}

// Every provider failed, or one of them settled the outcome: the recipient refused (permanent), or the message may have
// gone (unknown). Its text names the providers and what each made of its failure, never the recipient.
export class ProviderChainError extends Error {
  constructor(channelName, failures) {
    const last = failures.at(-1);
    const isSettled = last?.kind === CHANNEL_FAILURE.PERMANENT || last?.kind === CHANNEL_FAILURE.UNKNOWN;

    super(`No provider of the ${channelName} channel sent the message: ${failures.map(describeFailure).join(', ') || 'none takes the recipient'}`);
    this.name = 'ProviderChainError';
    this.kind = isSettled
      ? last.kind
      : CHANNEL_FAILURE.TEMPORARY;
    this.provider = isSettled
      ? last.provider
      : undefined;
    this.reason = isSettled
      ? last.reason
      : failures.map((failure) => [failure.provider, failure.reason].join(KEY_SEPARATOR)).join(',') || null;
  }
}

export function classifyChainError(error) {
  return error instanceof ProviderChainError
    ? { kind: error.kind, reason: error.reason, provider: error.provider }
    : { kind: CHANNEL_FAILURE.TEMPORARY, reason: null };
}

// A refusal of the app is told at once, whatever the next provider does; a temporary failure that the next one covered is
// told as a failover.
async function tryFrom(attempt, index) {
  if (index === attempt.candidates.length) {
    throw new ProviderChainError(attempt.channelName, attempt.failures);
  }

  const provider = attempt.candidates[index];
  const { config } = attempt;

  try {
    const sent = await provider.send(attempt.message, attempt.recipient, {
      settings: readProviderSettings(config, provider),
      config,
      notificationId: attempt.row.id,
      expiresAt: attempt.row.payload?.expiresAt ?? null,
    });

    await Promise.all(attempt.failures
      .filter((failure) => failure.kind === CHANNEL_FAILURE.TEMPORARY)
      .map((failure) => alertFailover(attempt.row, failure, failure.error)));

    return { provider: provider.id, providerMessageId: sent?.providerMessageId ?? null };
  } catch (error) {
    const failure = { provider: provider.id, ...provider.classify(error), error };

    attempt.failures.push(failure);

    if (failure.kind === CHANNEL_FAILURE.REFUSED) {
      await alertChannelFailure(attempt.row, failure, error);
    }

    if (failure.kind === CHANNEL_FAILURE.PERMANENT || failure.kind === CHANNEL_FAILURE.UNKNOWN) {
      throw new ProviderChainError(attempt.channelName, attempt.failures);
    }

    return tryFrom(attempt, index + 1);
  }
}

function isProviderOf(channelName, id) {
  return findNotificationProvider(id)?.channel === channelName;
}

function assertFailover(section, channelName, name) {
  const { providers, failover } = section;

  if (!isObject(providers) || !isArray(failover)) {
    throw new TypeError(`${name} requires providers, the settings of each provider or null, and failover, their order`);
  }

  if (!Object.keys(providers).every((id) => isProviderOf(channelName, id))) {
    throw new TypeError(`${name}.providers names a provider that NOTIFICATION_PROVIDERS has not for the ${channelName} channel`);
  }

  if (!failover.every((id) => isProviderOf(channelName, id)) || new Set(failover).size !== failover.length) {
    throw new TypeError(`${name}.failover requires the ids of providers of the ${channelName} channel, each once`);
  }

  const unlisted = Object.keys(providers).find((id) => providers[id] !== null && !failover.includes(id));

  if (unlisted !== undefined) {
    throw new TypeError(`${name}.failover requires every provider with settings: without ${unlisted} its settings would send nothing`);
  }
}

// The countries the app pays to text: a channel of numbers names them, or every number of a provider would be taken.
function assertCallingCodes(section, channelName, name) {
  if (channelName !== NOTIFICATION_CHANNEL.SMS) {
    return true;
  }

  const { callingCodes } = section;
  const isValid = isNonEmptyArray(callingCodes)
    && callingCodes.every((code) => isString(code) && CALLING_CODE_REGEXP.test(code))
    && new Set(callingCodes).size === callingCodes.length;

  if (!isValid) {
    throw new TypeError(`${name}.callingCodes requires a non-empty list of distinct calling codes, 1 to 6 digits without "+", such as "380"`);
  }

  return true;
}

// The deep links and the webhook of the bot: the telegram channel alone has them, and a value nobody can read would fail
// only on the day a user links a chat.
function assertBotSettings(section, channelName, name) {
  if (channelName !== NOTIFICATION_CHANNEL.TELEGRAM) {
    return true;
  }

  assertDurations(section, BOT_DURATION_KEYS, name);

  if (!isPositiveInteger(section.webhookBodyLimit)) {
    throw new TypeError(`${name}.webhookBodyLimit requires a positive integer, the bytes of the largest update the webhook of the bot reads`);
  }

  return true;
}

// The worst attempt of a chain is every provider on making each of its calls up to the deadline of a call: the row a
// drain takes up last has to outlive it, or another worker would send the message again.
function assertChainTime(config, channelName) {
  const calls = listChannelProviders(config, channelName).reduce((sum, provider) => sum + provider.maxCalls, 0);
  const worstMs = calls * convertStringToMs(config.notification.channelTimeout);

  if (worstMs >= readLastRowLeaseMs(convertStringToMs(config.worker.lease))) {
    throw new TypeError(`config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the ${channelName} providers: ${calls} calls of config.notification.channelTimeout`);
  }
}

// At the start of the API and of the worker: a chain that names what does not exist, or settings no chain names, would
// show themselves only as messages that never go.
export function assertNotificationConfig(config) {
  if (!isObject(config?.notification) || !isObject(config?.worker)) {
    throw new TypeError('assertNotificationConfig(config) requires the result of createConfig()');
  }

  assertDurations(config.notification, DURATION_KEYS, 'config.notification');

  PROVIDER_CHANNELS.forEach((channelName) => {
    const section = config.notification[channelName];
    const name = `config.notification.${channelName}`;

    if (!isObject(section)) {
      throw new TypeError(`${name} requires the providers of the ${channelName} channel and their failover`);
    }

    assertFailover(section, channelName, name);
    assertCallingCodes(section, channelName, name);
    assertBotSettings(section, channelName, name);
    assertChainTime(config, channelName);
  });

  return true;
}

// Within one attempt of the row, provider after provider: the next one takes a message the one before surely did not
// send. The row is the one the drain holds: its id names it to the reports of a provider, its payload may name its end.
export function sendThroughProviders(channelName, message, recipient, { row } = {}) {
  if (!PROVIDER_CHANNELS.includes(channelName) || !isObject(message) || !isNonEmptyString(recipient) || !isUuid(row?.id)) {
    throw new TypeError('sendThroughProviders(channelName, message, recipient, { row }) requires a channel of NOTIFICATION_PROVIDERS, the rendered message, the address and the row the drain holds');
  }

  const { config } = getContext();

  return tryFrom({
    channelName,
    message,
    recipient,
    row,
    config,
    candidates: listCandidates(config, channelName, recipient),
    failures: [],
  }, 0);
}
