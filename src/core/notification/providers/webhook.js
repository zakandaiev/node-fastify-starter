// The route of a provider's reports is /api/v1/webhooks/<id>: the address the provider is given at each send is the one
// its signature is checked against, so both are built here.
export const WEBHOOK_ROUTE_PREFIX = '/v1/webhooks';

export function readWebhookUrl(config, providerId) {
  return `${config.app.url}${config.app.apiPrefix}${WEBHOOK_ROUTE_PREFIX}/${providerId}`;
}
