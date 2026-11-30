import { readStructure } from '#core/db/structure.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { TABLE } from '#enums/table.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertFitsVarchar, bindMigrator } from '#root/tests/helper/migration.js';
import { describe, test } from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

describe('the enums of the one-time codes', { skip: testDb.skip }, () => {
  test('every contact type of CONTACT_TYPE fits the column contact_type of verification_codes, as the migrations create it: the column has no check, the code gives the set', async () => {
    await up();

    const { columns } = (await testDb.run(() => readStructure(testDb.name))).tables[TABLE.VERIFICATION_CODES];

    assertFitsVarchar(Object.values(CONTACT_TYPE), columns.contact_type);
  });
});
