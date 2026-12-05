import {
  delete{{Singular}},
  delete{{Singular}}Schema,
  get{{Singular}},
  get{{Plural}},
  get{{Singular}}Schema,
  get{{Plural}}Schema,
  patch{{Singular}},
  patch{{Singular}}Schema,
  post{{Singular}},
  post{{Singular}}Schema,
} from './controller.js';

const OWN = Object.freeze({ auth: true });

export default async function use{{Singular}}Routes(fastify) {
  fastify.get('/', { schema: get{{Plural}}Schema, security: OWN }, get{{Plural}});
  fastify.get('/:id', { schema: get{{Singular}}Schema, security: OWN }, get{{Singular}});
  fastify.post('/', { schema: post{{Singular}}Schema, security: OWN }, post{{Singular}});
  fastify.patch('/:id', { schema: patch{{Singular}}Schema, security: OWN }, patch{{Singular}});
  fastify.delete('/:id', { schema: delete{{Singular}}Schema, security: OWN }, delete{{Singular}});
}
