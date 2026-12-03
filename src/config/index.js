import { createAlertConfig } from '#config/alert.js';
import { createApiKeyConfig } from '#config/api-key.js';
import { createAppConfig } from '#config/app.js';
import { createAuthConfig } from '#config/auth.js';
import { createCacheConfig } from '#config/cache.js';
import { createCaptchaConfig } from '#config/captcha.js';
import { createCorsConfig } from '#config/cors.js';
import { createDbConfig } from '#config/db.js';
import { createHttpConfig } from '#config/http.js';
import { createIdempotencyConfig } from '#config/idempotency.js';
import { createLoggerConfig } from '#config/logger.js';
import { createNotificationConfig } from '#config/notification.js';
import { createOauthConfig } from '#config/oauth.js';
import { createRateLimitConfig } from '#config/rate-limit.js';
import { createRealtimeConfig } from '#config/realtime.js';
import { createRedisConfig } from '#config/redis.js';
import { createScheduleConfig } from '#config/schedule.js';
import { createUploadConfig } from '#config/upload.js';
import { createVerificationConfig } from '#config/verification.js';
import { createWorkerConfig } from '#config/worker.js';

export function createConfig(env) {
  if (!env?.APP_MODE) {
    throw new TypeError('createConfig(env) requires the result of initEnv()');
  }

  return Object.freeze({
    app: createAppConfig(env),
    cors: createCorsConfig(env),
    rateLimit: createRateLimitConfig(),
    captcha: createCaptchaConfig(env),
    idempotency: createIdempotencyConfig(),
    db: createDbConfig(env),
    redis: createRedisConfig(env),
    cache: createCacheConfig(),
    auth: createAuthConfig(env),
    oauth: createOauthConfig(env),
    apiKey: createApiKeyConfig(),
    http: createHttpConfig(),
    upload: createUploadConfig(env),
    notification: createNotificationConfig(env),
    verification: createVerificationConfig(),
    realtime: createRealtimeConfig(),
    worker: createWorkerConfig(env),
    schedule: createScheduleConfig(),
    alert: createAlertConfig(env),
    logger: createLoggerConfig(env),
  });
}
