import { SCOPE } from '#enums/scope.js';
import {
  deleteGroup,
  deleteGroupSchema,
  deleteMember,
  deleteMemberSchema,
  getGroup,
  getGroups,
  getGroupSchema,
  getGroupsSchema,
  getMembers,
  getMembersSchema,
  getScopes,
  getScopesSchema,
  patchGroup,
  patchGroupSchema,
  postGroup,
  postGroupSchema,
  putMember,
  putMemberSchema,
} from './controller.js';

const READ = Object.freeze({ auth: true, scopes: [SCOPE.GROUPS_READ, SCOPE.GROUPS_MANAGE], apiKey: true });
const MANAGE = Object.freeze({ auth: true, scopes: [SCOPE.GROUPS_MANAGE], apiKey: true });

// A retry of a create after a lost answer gets the group it made, not 422 for the slug that group took.
const CREATE = Object.freeze({ ...MANAGE, idempotency: true });

// The members are users, and their list shows what the reads of users guard.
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
  fastify.get('/', { schema: getGroupsSchema, security: READ }, getGroups);
  fastify.get('/scopes', { schema: getScopesSchema, security: READ }, getScopes);
  fastify.get('/:id', { schema: getGroupSchema, security: READ }, getGroup);
  fastify.post('/', { schema: postGroupSchema, security: CREATE }, postGroup);
  fastify.patch('/:id', { schema: patchGroupSchema, security: MANAGE }, patchGroup);
  fastify.delete('/:id', { schema: deleteGroupSchema, security: MANAGE }, deleteGroup);
  fastify.get('/:groupId/members', { schema: getMembersSchema, security: READ_MEMBERS }, getMembers);
  fastify.put('/:groupId/members/:userId', { schema: putMemberSchema, security: MANAGE }, putMember);
  fastify.delete('/:groupId/members/:userId', { schema: deleteMemberSchema, security: MANAGE }, deleteMember);
}
