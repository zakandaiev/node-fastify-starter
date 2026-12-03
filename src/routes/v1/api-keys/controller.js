import { createApiKey, listApiKeys, revokeApiKey } from '#core/auth/api-key.js';
import { createSchema } from '#core/schema/create-schema.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import * as apiKeySchema from '#schemas/entity/api-key.js';

const TAGS = Object.freeze(['API keys']);

const CREATED_FIELDS = Object.freeze(Object.keys(apiKeySchema.properties));
const LISTED_FIELDS = Object.freeze(CREATED_FIELDS.filter((field) => field !== 'key'));
const BODY_FIELDS = Object.freeze(['name', 'scopes']);

const KEY_RULE = 'A key acts for the user by its scopes alone, as far as the groups of the user grant them at the time of a request, and only on the routes whose security names apiKeyAuth: never on these, on the account or on its sessions';

export async function getApiKeys(request, reply) {
  return reply.list({ data: await listApiKeys(request.user.id) });
}

export const getApiKeysSchema = createSchema(apiKeySchema)
  .meta({ tags: TAGS, summary: 'List the API keys of the user, the newest first', description: 'Never a key itself: it is told once, by its creation' })
  .response(HTTP_STATUS.OK, { data: LISTED_FIELDS, format: 'array' })
  .defaultResponses()
  .build();

export async function postApiKey(request, reply) {
  const { key, apiKey } = await createApiKey({
    userId: request.user.id,
    name: request.body.name,
    scopes: request.body.scopes,
    request,
  });

  return reply.created({ ...apiKey, key });
}

export const postApiKeySchema = createSchema(apiKeySchema)
  .meta({
    tags: TAGS,
    summary: 'Create an API key',
    description: `${KEY_RULE}. The key is in this answer alone, which nobody may store: the server keeps its SHA-256. The scopes are those the groups of the user grant now; the user is told by every channel`,
  })
  .body(BODY_FIELDS, { required: BODY_FIELDS })
  .response(HTTP_STATUS.CREATED, { data: CREATED_FIELDS })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.API_KEY_LIMIT] })
  .defaultResponses()
  .build();

export async function deleteApiKey(request, reply) {
  await revokeApiKey({ id: request.params.id, userId: request.user.id, request });

  return reply.noContent();
}

export const deleteApiKeySchema = createSchema(apiKeySchema)
  .meta({ tags: TAGS, summary: 'Delete an API key of the user', description: 'The process of the server that deletes the key refuses it at once, the others within config.auth.registryMemoryTtl: ending the sessions of the user leaves a key working, this does not' })
  .params(['id'])
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();
