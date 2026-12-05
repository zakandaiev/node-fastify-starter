import { insertReturning, updateReturning } from '#core/db/index.js';
import { createQuery } from '#core/db/query.js';
import { TABLE } from '#enums/table.js';
import * as {{singular}}Schema from '#schemas/entity/{{entity}}.js';
import { camelToSnakeKey } from '#utils/case.js';

const ROW_FIELDS = Object.freeze(Object.keys({{singular}}Schema.properties));
const COLUMNS = ROW_FIELDS.map((field) => camelToSnakeKey(field)).join(', ');

const LIST_SQL = `SELECT ${COLUMNS} FROM {{table}} WHERE user_id = :userId`;
const FIND_SQL = `${LIST_SQL} AND id = :id`;
const LOCK_SQL = `${FIND_SQL} FOR UPDATE`;
const DELETE_SQL = 'DELETE FROM {{table}} WHERE id = :id AND user_id = :userId';

export async function find{{Plural}}(userId, payload) {
  const query = await createQuery(LIST_SQL, { userId })
    .filter({{singular}}Schema, payload)
    .sort({{singular}}Schema, payload)
    .paginate(payload)
    .cache({ tables: [TABLE.{{TABLE}}] })
    .execute();

  return query.getAll();
}

export async function find{{Singular}}(userId, id) {
  const query = await createQuery(FIND_SQL, { userId, id }).cache({ tables: [TABLE.{{TABLE}}] }).execute();

  return query.fetch();
}

export async function lockOwn{{Singular}}(userId, id) {
  const query = await createQuery(LOCK_SQL, { userId, id }).execute();

  return query.fetch();
}

export function insert{{Singular}}(row) {
  return insertReturning(TABLE.{{TABLE}}, row, { returning: ROW_FIELDS });
}

export async function update{{Singular}}Fields(userId, id, fields) {
  const [updated = null] = await updateReturning(TABLE.{{TABLE}}, fields, { where: { id, userId }, returning: ROW_FIELDS });

  return updated;
}

export async function delete{{Singular}}(userId, id) {
  const query = await createQuery(DELETE_SQL, { userId, id }).cache({ tables: [TABLE.{{TABLE}}] }).execute();

  return query.affectedRows() > 0;
}
