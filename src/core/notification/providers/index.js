import { getContext } from '#core/context/index.js';
import { alertChannelFailure, alertFailover, CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { FCM_TTL, fcmProvider } from '#core/notification/providers/fcm.js';
import { kyivstarProvider } from '#core/notification/providers/kyivstar.js';
import { telegramProvider } from '#core/notification/providers/telegram.js';
import { twilioProvider } from '#core/notification/providers/twilio.js';
import { webPushProvider } from '#core/notification/providers/web-push.js';
import { readLastRowLeaseMs } from '#core/outbox/drain.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { assertDurations, convertStringToMs } from '#utils/date.js';
import { isUuid } from '#utils/id.js';
import {
  isArray,
  isNonEmptyArray,
  isNonEmptyString,
  isNumberInRange,
  isObject,
  isPositiveInteger,
  isString,
} from '#utils/type.js';
import { isHostname } from '#utils/validate.js';
import { VAPID_TOKEN_MAX_TTL, VAPID_TOKEN_RENEWAL_AGE } from '#utils/web-push.js';

export const NOTIFICATION_PROVIDERS = Object.freeze({
  [NOTIFICATION_PROVIDER.TWILIO]: twilioProvider,
  [NOTIFICATION_PROVIDER.KYIVSTAR]: kyivstarProvider,
  [NOTIFICATION_PROVIDER.TELEGRAM]: telegramProvider,
  [NOTIFICATION_PROVIDER.FCM]: fcmProvider,
  [NOTIFICATION_PROVIDER.WEBPUSH]: webPushProvider,
});

export const FAN_OUT_CHANNELS = Object.freeze([NOTIFICATION_CHANNEL.PUSH]);

export const REASON_PAIR_SEPARATOR = ',';
export const FAILURE_DESCRIPTION_SEPARATOR = ', ';

const INTERNATIONAL_PREFIX = '+';
const KEY_SEPARATOR = ':';

const DURATION_KEYS = Object.freeze(['channelTimeout', 'tokenRefreshMargin', 'defaultTokenLife']);
const BOT_DURATION_KEYS = Object.freeze(['linkTtl']);

const WEB_PUSH_NAME = 'config.notification.push.providers.webpush';

const CALLING_CODE_REGEXP = /^[1-9][0-9]{0,5}$/;

const PROVIDER_CHANNELS = Object.freeze([...new Set(Object.values(NOTIFICATION_PROVIDERS).map((provider) => provider.channel))]);
const CHAIN_CHANNELS = Object.freeze(PROVIDER_CHANNELS.filter((channelName) => !FAN_OUT_CHANNELS.includes(channelName)));

export function findNotificationProvider(id) {
  return isString(id) && Object.hasOwn(NOTIFICATION_PROVIDERS, id)
    ? NOTIFICATION_PROVIDERS[id]
    : null;
}

export function readProviderSettings(config, provider) {
  return config.notification[provider.channel]?.providers?.[provider.id] ?? null;
}

export function listChannelProviders(config, channelName) {
  const providers = FAN_OUT_CHANNELS.includes(channelName)
    ? Object.values(NOTIFICATION_PROVIDERS).filter((provider) => provider.channel === channelName)
    : (config.notification[channelName]?.failover ?? []).map((id) => findNotificationProvider(id));

  return providers.filter((provider) => provider !== null && readProviderSettings(config, provider) !== null);
}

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

export function describeProviderFailure({ provider, kind, reason }) {
  return [provider, kind, reason].filter(Boolean).join(KEY_SEPARATOR);
}

export function toReasonPair({ provider, reason }) {
  return [provider, reason].join(KEY_SEPARATOR);
}

// Its text names the providers and what each made of its failure, never the recipient.
export class ProviderChainError extends Error {
  constructor(channelName, failures) {
    const last = failures.at(-1);
    const isSettled = last?.kind === CHANNEL_FAILURE.PERMANENT || last?.kind === CHANNEL_FAILURE.UNKNOWN;

    super(`No provider of the ${channelName} channel sent the message: ${failures.map(describeProviderFailure).join(FAILURE_DESCRIPTION_SEPARATOR) || 'none takes the recipient'}`);
    this.name = 'ProviderChainError';
    this.kind = isSettled
      ? last.kind
      : CHANNEL_FAILURE.TEMPORARY;
    this.provider = isSettled
      ? last.provider
      : undefined;
    this.reason = isSettled
      ? last.reason
      : failures.map(toReasonPair).join(REASON_PAIR_SEPARATOR) || null;
  }
}

export function classifyChainError(error) {
  return error instanceof ProviderChainError
    ? { kind: error.kind, reason: error.reason, provider: error.provider }
    : { kind: CHANNEL_FAILURE.TEMPORARY, reason: null };
}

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

function assertProvidersOf(providers, channelName, name) {
  if (!Object.keys(providers).every((id) => isProviderOf(channelName, id))) {
    throw new TypeError(`${name}.providers names a provider that NOTIFICATION_PROVIDERS has not for the ${channelName} channel`);
  }

  return true;
}

function assertFanOut(section, channelName, name) {
  if (!isObject(section.providers)) {
    throw new TypeError(`${name} requires providers, the settings of each provider or null`);
  }

  return assertProvidersOf(section.providers, channelName, name);
}

function assertFailover(section, channelName, name) {
  const { providers, failover } = section;

  if (!isObject(providers) || !isArray(failover)) {
    throw new TypeError(`${name} requires providers, the settings of each provider or null, and failover, their order`);
  }

  assertProvidersOf(providers, channelName, name);

  if (!failover.every((id) => isProviderOf(channelName, id)) || new Set(failover).size !== failover.length) {
    throw new TypeError(`${name}.failover requires the ids of providers of the ${channelName} channel, each once`);
  }

  const unlisted = Object.keys(providers).find((id) => providers[id] !== null && !failover.includes(id));

  if (unlisted !== undefined) {
    throw new TypeError(`${name}.failover requires every provider with settings: without ${unlisted} its settings would send nothing`);
  }
}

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

// A VAPID token that lived no longer than its refresh margin would be signed again for every push.
export function assertWebPushSettings(settings, config) {
  if (settings === null) {
    return true;
  }

  if (!isObject(settings) || !isObject(config?.notification)) {
    throw new TypeError('assertWebPushSettings(settings, config) requires the settings of Web Push or null, and the result of createConfig()');
  }

  const ttlMs = convertStringToMs(settings.tokenTtl);
  const marginMs = convertStringToMs(config.notification.tokenRefreshMargin);

  if (!(ttlMs > convertStringToMs(VAPID_TOKEN_RENEWAL_AGE) + marginMs && ttlMs <= convertStringToMs(VAPID_TOKEN_MAX_TTL) - marginMs)) {
    throw new TypeError(`${WEB_PUSH_NAME}.tokenTtl requires a duration above ${VAPID_TOKEN_RENEWAL_AGE} and config.notification.tokenRefreshMargin together, and up to ${VAPID_TOKEN_MAX_TTL} less that margin: a token refused for its end must be old enough to be signed again, and RFC 8292 lets a VAPID token live ${VAPID_TOKEN_MAX_TTL} at most, which a push service whose clock is behind refuses`);
  }

  if (!isPositiveInteger(settings.tokenCacheSize)) {
    throw new TypeError(`${WEB_PUSH_NAME}.tokenCacheSize requires a positive integer, the VAPID tokens kept at once`);
  }

  if (!isNonEmptyArray(settings.allowedHosts) || !settings.allowedHosts.every((host) => isHostname(host))) {
    throw new TypeError(`${WEB_PUSH_NAME}.allowedHosts requires a non-empty list of host names in lower case, the push services an endpoint may name`);
  }

  return true;
}

function assertPushSettings(section, channelName, { name, config }) {
  if (channelName !== NOTIFICATION_CHANNEL.PUSH) {
    return true;
  }

  if (!isNumberInRange(convertStringToMs(section.ttl), convertStringToMs(FCM_TTL.min), convertStringToMs(FCM_TTL.max))) {
    throw new TypeError(`${name}.ttl requires a duration from ${FCM_TTL.min} to ${FCM_TTL.max}, the life FCM keeps a push for`);
  }

  return assertWebPushSettings(section.providers[NOTIFICATION_PROVIDER.WEBPUSH] ?? null, config);
}

// The devices of a fan-out channel are sent to at once, the providers of a chain one after another: the row a drain takes
// up last has to outlive the worst attempt, or another worker would send the message again.
function assertChainTime(config, channelName) {
  const counts = listChannelProviders(config, channelName).map((provider) => provider.maxCalls);
  const calls = FAN_OUT_CHANNELS.includes(channelName)
    ? Math.max(0, ...counts)
    : counts.reduce((sum, count) => sum + count, 0);
  const worstMs = calls * convertStringToMs(config.notification.channelTimeout);

  if (worstMs >= readLastRowLeaseMs(convertStringToMs(config.worker.lease))) {
    throw new TypeError(`config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the ${channelName} providers: ${calls} calls of config.notification.channelTimeout`);
  }
}

export function assertNotificationConfig(config) {
  if (!isObject(config?.notification) || !isObject(config?.worker)) {
    throw new TypeError('assertNotificationConfig(config) requires the result of createConfig()');
  }

  assertDurations(config.notification, DURATION_KEYS, 'config.notification');

  PROVIDER_CHANNELS.forEach((channelName) => {
    const section = config.notification[channelName];
    const name = `config.notification.${channelName}`;
    const isFanOut = FAN_OUT_CHANNELS.includes(channelName);

    if (!isObject(section)) {
      throw new TypeError(isFanOut
        ? `${name} requires the providers of the ${channelName} channel`
        : `${name} requires the providers of the ${channelName} channel and their failover`);
    }

    if (isFanOut) {
      assertFanOut(section, channelName, name);
    } else {
      assertFailover(section, channelName, name);
    }

    assertCallingCodes(section, channelName, name);
    assertBotSettings(section, channelName, name);
    assertPushSettings(section, channelName, { name, config });
    assertChainTime(config, channelName);
  });

  return true;
}

export function sendThroughProviders(channelName, message, recipient, { row } = {}) {
  if (!CHAIN_CHANNELS.includes(channelName) || !isObject(message) || !isNonEmptyString(recipient) || !isUuid(row?.id)) {
    throw new TypeError('sendThroughProviders(channelName, message, recipient, { row }) requires a channel of NOTIFICATION_PROVIDERS with a failover, the rendered message, the address and the row the drain holds');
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
