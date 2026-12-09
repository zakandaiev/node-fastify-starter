import * as controller from './controller.js';

const OWN = Object.freeze({ auth: true });

export default async function use{{Singular}}Routes(fastify) {
  fastify.get('/', { schema: controller.get{{Plural}}Schema, security: OWN }, controller.get{{Plural}});
  fastify.get('/:id', { schema: controller.get{{Singular}}Schema, security: OWN }, controller.get{{Singular}});
  fastify.post('/', { schema: controller.post{{Singular}}Schema, security: OWN }, controller.post{{Singular}});
  fastify.patch('/:id', { schema: controller.patch{{Singular}}Schema, security: OWN }, controller.patch{{Singular}});
  fastify.delete('/:id', { schema: controller.delete{{Singular}}Schema, security: OWN }, controller.delete{{Singular}});
}
