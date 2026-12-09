import { SCOPE } from '#enums/scope.js';
import * as controller from './controller.js';

const READ = Object.freeze({ auth: true, scopes: [SCOPE.GROUPS_READ, SCOPE.GROUPS_MANAGE], apiKey: true });
const MANAGE = Object.freeze({ auth: true, scopes: [SCOPE.GROUPS_MANAGE], apiKey: true });

const CREATE = Object.freeze({ ...MANAGE, idempotency: true });

const READ_MEMBERS = Object.freeze({
  auth: true,
  scopes: [
    [SCOPE.GROUPS_READ, SCOPE.USERS_READ],
    [SCOPE.GROUPS_READ, SCOPE.USERS_MANAGE],
    [SCOPE.GROUPS_MANAGE, SCOPE.USERS_READ],
    [SCOPE.GROUPS_MANAGE, SCOPE.USERS_MANAGE],
  ],
  apiKey: true,
});

export default async function useGroupRoutes(fastify) {
  fastify.get('/', { schema: controller.getGroupsSchema, security: READ }, controller.getGroups);
  fastify.get('/scopes', { schema: controller.getScopesSchema, security: READ }, controller.getScopes);
  fastify.get('/:id', { schema: controller.getGroupSchema, security: READ }, controller.getGroup);
  fastify.post('/', { schema: controller.postGroupSchema, security: CREATE }, controller.postGroup);
  fastify.patch('/:id', { schema: controller.patchGroupSchema, security: MANAGE }, controller.patchGroup);
  fastify.delete('/:id', { schema: controller.deleteGroupSchema, security: MANAGE }, controller.deleteGroup);
  fastify.get('/:groupId/members', { schema: controller.getMembersSchema, security: READ_MEMBERS }, controller.getMembers);
  fastify.put('/:groupId/members/:userId', { schema: controller.putMemberSchema, security: MANAGE }, controller.putMember);
  fastify.delete('/:groupId/members/:userId', { schema: controller.deleteMemberSchema, security: MANAGE }, controller.deleteMember);
}
