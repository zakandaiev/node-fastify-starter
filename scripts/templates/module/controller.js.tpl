import { createSchema } from '#core/schema/create-schema.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import {
  create{{Singular}},
  list{{Plural}},
  read{{Singular}},
  remove{{Singular}},
  update{{Singular}},
} from '#modules/{{module}}/{{module}}.service.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as {{singular}}Schema from '#schemas/entity/{{entity}}.js';

const TAGS = Object.freeze(['{{Nouns}}']);

const RESPONSE_FIELDS = Object.freeze(Object.keys({{singular}}Schema.properties));
const BODY_FIELDS = Object.freeze(['title']);

const OWN_RULE = 'Only the user the {{noun}} belongs to sees it: one of another user is 404';

export async function get{{Plural}}(request, reply) {
  return reply.list(await list{{Plural}}({ userId: request.user.id, payload: request.query }));
}

export const get{{Plural}}Schema = createSchema({{singular}}Schema, paginationSchema)
  .meta({ tags: TAGS, summary: 'List the {{nouns}} of the user' })
  .query(['title', 'sort', 'limit', 'offset'])
  .response(HTTP_STATUS.OK, { data: RESPONSE_FIELDS, format: 'array' })
  .defaultResponses()
  .build();

export async function get{{Singular}}(request, reply) {
  return reply.ok(await read{{Singular}}({ userId: request.user.id, id: request.params.id }));
}

export const get{{Singular}}Schema = createSchema({{singular}}Schema)
  .meta({ tags: TAGS, summary: 'Get the {{noun}}', description: OWN_RULE })
  .params(['id'])
  .response(HTTP_STATUS.OK, { data: RESPONSE_FIELDS })
  .defaultResponses()
  .build();

export async function post{{Singular}}(request, reply) {
  return reply.created(await create{{Singular}}({ userId: request.user.id, input: request.body }));
}

export const post{{Singular}}Schema = createSchema({{singular}}Schema)
  .meta({ tags: TAGS, summary: 'Create a new {{noun}}' })
  .body(BODY_FIELDS, { required: BODY_FIELDS })
  .response(HTTP_STATUS.CREATED, { data: RESPONSE_FIELDS })
  .defaultResponses()
  .build();

export async function patch{{Singular}}(request, reply) {
  return reply.ok(await update{{Singular}}({ userId: request.user.id, id: request.params.id, input: request.body }));
}

export const patch{{Singular}}Schema = createSchema({{singular}}Schema)
  .meta({ tags: TAGS, summary: 'Change the {{noun}}', description: OWN_RULE })
  .params(['id'])
  .body(BODY_FIELDS, { isPatch: true })
  .response(HTTP_STATUS.OK, { data: RESPONSE_FIELDS })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.NO_CHANGES] })
  .defaultResponses()
  .build();

export async function delete{{Singular}}(request, reply) {
  await remove{{Singular}}({ userId: request.user.id, id: request.params.id });

  return reply.noContent();
}

export const delete{{Singular}}Schema = createSchema({{singular}}Schema)
  .meta({ tags: TAGS, summary: 'Delete the {{noun}}', description: OWN_RULE })
  .params(['id'])
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();
