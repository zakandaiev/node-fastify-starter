import { absPath } from '#config/path.js';
import { formatMigrationId } from '#core/db/migration-file.js';
import { runMakeModule } from '#root/scripts/make-module.js';
import { REPOSITORY_MIGRATIONS } from '#root/tests/helper/migration.js';
import { createProjectCopy } from '#root/tests/helper/process.js';
import { mapSeries } from '#utils/async.js';
import { ESLint } from 'eslint';
import assert from 'node:assert/strict';
import {
  access,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import nodePath from 'node:path';
import { describe, test } from 'node:test';

const MODULE = 'scaffold-samples';
const MIGRATION = formatMigrationId(Number.parseInt(REPOSITORY_MIGRATIONS.at(-1), 10) + 1, 'scaffold_samples');
const TASKS_MIGRATION = REPOSITORY_MIGRATIONS.find((id) => id.slice(id.indexOf('_') + 1) === 'tasks');
const ENCODING = 'utf8';

const NAMES_LINE = '⏳ Module names: the table scaffold_samples, the entity scaffold-sample and the routes /api/v1/scaffold-samples; a wrong singular is given by --singular';
const SUCCESS_LINE = '🎉 Module succeeded: /api/v1/scaffold-samples serves the scaffold samples of each user; next npm run migrate:up, then npm run lint && npm test';

const CREATED = Object.freeze([
  `migrations/${MIGRATION}.up.sql`,
  `migrations/${MIGRATION}.down.sql`,
  'src/schemas/entity/scaffold-sample.js',
  'src/modules/scaffold-samples/scaffold-samples.repository.js',
  'src/modules/scaffold-samples/scaffold-samples.service.js',
  'src/routes/v1/scaffold-samples/index.js',
  'src/routes/v1/scaffold-samples/controller.js',
  'tests/unit/routes/scaffold-samples.test.js',
  'tests/integration/routes/scaffold-samples.test.js',
  'tests/integration/modules/scaffold-samples.test.js',
]);

const TABLE_ENUM = 'src/enums/table.js';
const CHANGED = Object.freeze([TABLE_ENUM]);

const TABLE_ANCHOR = '\n});\n\n// The tables whose rows a delete';

const JOINED = Object.freeze([
  [TABLE_ENUM, `  SCAFFOLD_SAMPLES: 'scaffold_samples',${TABLE_ANCHOR}`],
  [TABLE_ENUM, '    TABLE.SCAFFOLD_SAMPLES,\n  ]),\n  [TABLE.GROUPS]:'],
].map((entry) => Object.freeze(entry)));

const LONGEST_NAME = `${'a'.repeat(54)}s`;
const TOO_LONG_NAME = `${'a'.repeat(55)}s`;

const RISKY_NAMES = Object.freeze(['voids', 'accounts']);

const WRITTEN_SCRIPT_REGEXP = /^✅ Module (?:created|changed): (.+\.js)$/;

async function makeModule(args, root) {
  const lines = [];
  const code = await runMakeModule({ args, root, print: (line) => lines.push(line) });

  return { code, lines };
}

function listPlan(created, changed) {
  return [...CREATED.map((path) => `✅ Module ${created}: ${path}`), ...CHANGED.map((path) => `✅ Module ${changed}: ${path}`)];
}

async function isPresent(root, path) {
  try {
    await access(nodePath.join(root, path));

    return true;
  } catch {
    return false;
  }
}

function listPresent(root, paths) {
  return mapSeries(paths, (path) => isPresent(root, path));
}

function readFiles(root, paths) {
  return mapSeries(paths, (path) => readFile(nodePath.join(root, path), ENCODING));
}

describe('make-module: the plan', () => {
  test('names the files it would create and change on a dry run, and writes none of them', async () => {
    const { code, lines } = await makeModule([MODULE, '--dry-run']);

    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(lines, [
      NAMES_LINE,
      ...listPlan('would create', 'would change'),
      '🎉 Module dry run: 10 files would be created and 1 changed',
    ]);
    assert.deepEqual(await listPresent(absPath.root, CREATED), CREATED.map(() => false));
  });

  test('takes the singular of the last word of the name by the rules of English and their exceptions, and one they miss from --singular', async () => {
    const cases = [
      [['categories'], 'categories', 'category'],
      [['order-statuses'], 'order_statuses', 'order-status'],
      [['tax-boxes'], 'tax_boxes', 'tax-box'],
      [['shipping-addresses'], 'shipping_addresses', 'shipping-address'],
      [['batches'], 'batches', 'batch'],
      [['purchases'], 'purchases', 'purchase'],
      [['sizes'], 'sizes', 'size'],
      [['surveys'], 'surveys', 'survey'],
      [['oauth2-clients'], 'oauth2_clients', 'oauth2-client'],
      [['favourite-movies'], 'favourite_movies', 'favourite-movie'],
      [['caches'], 'caches', 'cache'],
      [['people', '--singular', 'person'], 'people', 'person'],
    ];
    const results = await mapSeries(cases, ([args]) => makeModule([...args, '--dry-run']));

    assert.deepEqual(
      results.map(({ lines }) => lines[0]),
      cases.map(([[name], table, entity]) => `⏳ Module names: the table ${table}, the entity ${entity} and the routes /api/v1/${name}; a wrong singular is given by --singular`),
    );
  });

  test('refuses in one line a name whose singular it does not know, a singular that is the name itself, a table MariaDB reserves and one whose index would pass the length of a name', async () => {
    const refusals = await mapSeries([['people'], ['news'], ['sheep', '--singular=sheep'], ['keys'], [TOO_LONG_NAME]], (args) => makeModule([...args, '--dry-run']));

    assert.deepEqual(refusals, [
      { code: 1, lines: ['❌ Module failed: the singular of "people" is not known: give it, as in "npm run make:module -- people --singular=<singular>"'] },
      { code: 1, lines: ['❌ Module failed: the singular of "news" is not known: give it, as in "npm run make:module -- news --singular=<singular>"'] },
      { code: 1, lines: ['❌ Module failed: the singular must differ from the module "sheep": the code names a list and one row apart'] },
      { code: 1, lines: ['❌ Module failed: the table "keys" is a word MariaDB reserves, which the SQL of the project would have to quote: give the module a longer name, such as order-lines for lines'] },
      { code: 1, lines: [`❌ Module failed: the table "${TOO_LONG_NAME}" is longer than 55 characters: its index idx_${TOO_LONG_NAME}_user would pass the 64 of a name of MariaDB`] },
    ]);
    assert.equal((await makeModule([LONGEST_NAME, '--dry-run'])).code, 0);
  });

  test('refuses in one line a run without a module, with two, and with a name that is not lower-case words joined by hyphens', async () => {
    assert.deepEqual(await makeModule([]), {
      code: 1,
      lines: ['❌ Module failed: the name of the module is required: "npm run make:module <name>", plural and in lower case, such as invoices or invoice-items'],
    });
    assert.deepEqual(await makeModule(['invoices', 'items']), {
      code: 1,
      lines: ['❌ Module failed: Argument "items" is not expected: the script takes <module> and options with "--"'],
    });
    assert.deepEqual(await makeModule(['Invoices']), {
      code: 1,
      lines: ['❌ Module failed: <module> must be lower-case Latin letters and digits, a letter first and words joined by hyphens, such as invoice-items or invoice-item'],
    });
  });

  test('refuses a module that exists, naming its files, a table a migration of the project is named after, and a name that would make code that does not parse', async () => {
    const existing = await makeModule(['users', '--dry-run']);
    const taken = await makeModule(['tasks', '--dry-run']);
    const clashing = await makeModule(['paginations', '--dry-run']);

    assert.equal(existing.code, 1);
    assert.match(existing.lines.at(-1), /^❌ Module failed: the module would replace what exists: src\/schemas\/entity\/user\.js, src\/modules\/users\/users\.repository\.js, src\/modules\/users\/users\.service\.js, src\/routes\/v1\/users\/index\.js, src\/routes\/v1\/users\/controller\.js, tests\/unit\/routes\/users\.test\.js/);
    assert.deepEqual([taken.code, taken.lines.at(-1)], [1, `❌ Module failed: the migration ${TASKS_MIGRATION} of the project has the name of the table "tasks" already`]);
    assert.equal(clashing.code, 1);
    assert.match(clashing.lines.at(-1), /^❌ Module failed: the module would write code that does not parse, give it another name: src\/routes\/v1\/paginations\/controller\.js:\d+ Parsing error: Identifier 'paginationSchema' has already been declared$/);
  });
});

describe('make-module: the files', () => {
  test('writes the module, joins its table to the end of TABLE and of the tables a delete of users reaches, and says what it did', async (t) => {
    const root = await createProjectCopy(t);
    const { code, lines } = await makeModule([MODULE], root);
    const joined = await readFiles(root, JOINED.map(([path]) => path));

    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(lines, [NAMES_LINE, ...listPlan('created', 'changed'), SUCCESS_LINE]);
    assert.deepEqual(await listPresent(root, CREATED), CREATED.map(() => true));
    assert.deepEqual(JOINED.filter(([, text], index) => !joined[index].includes(text)), []);
  });

  test('refuses a second run of the same module, and one whose files are gone but whose table TABLE holds, and changes nothing', async (t) => {
    const root = await createProjectCopy(t);

    await makeModule([MODULE], root);

    const before = await readFiles(root, [...CREATED, ...CHANGED]);
    const again = await makeModule([MODULE], root);

    assert.equal(again.code, 1);
    assert.match(again.lines.at(-1), /^❌ Module failed: the module would replace what exists: src\/schemas\/entity\/scaffold-sample\.js, /);
    assert.deepEqual(await readFiles(root, [...CREATED, ...CHANGED]), before);

    await mapSeries(CREATED, (path) => rm(nodePath.join(root, path)));

    const changedBefore = await readFiles(root, CHANGED);
    const listed = await makeModule([MODULE], root);

    assert.deepEqual([listed.code, listed.lines.at(-1)], [1, '❌ Module failed: src/enums/table.js holds the new table already: "SCAFFOLD_SAMPLES: \'scaffold_samples\',"']);
    assert.deepEqual(await listPresent(root, CREATED), CREATED.map(() => false));
    assert.deepEqual(await readFiles(root, CHANGED), changedBefore);
  });

  test('writes nothing when TABLE has lost its anchor or holds it twice, when the tables a delete of users reaches hold a line that is no entry, and when src/enums/table.js is not there, and names the file and what it looked for', async (t) => {
    const root = await createProjectCopy(t);
    const path = nodePath.join(root, TABLE_ENUM);
    const original = await readFile(path, ENCODING);
    const variants = [
      original.replace(TABLE_ANCHOR, '\n});\n// The tables whose rows a delete'),
      `${original}${TABLE_ANCHOR}`,
      original.replace('    TABLE.API_KEYS,\n', '    TABLE.API_KEYS,\n    // a note\n'),
    ];
    const refusals = await mapSeries(variants, async (text) => {
      await writeFile(path, text);

      const { code, lines } = await makeModule([MODULE], root);

      return { code, lines, text: await readFile(path, ENCODING) };
    });

    await rm(path);

    const missing = await makeModule([MODULE], root);
    const anchor = JSON.stringify(TABLE_ANCHOR);

    assert.deepEqual([...refusals, missing].map(({ code, lines }) => [code, lines.at(-1)]), [
      [1, `❌ Module failed: ${TABLE_ENUM} holds 0 times, not once, the text a new table is put by: ${anchor}`],
      [1, `❌ Module failed: ${TABLE_ENUM} holds 2 times, not once, the text a new table is put by: ${anchor}`],
      [1, `❌ Module failed: ${TABLE_ENUM} holds a line that is no entry of the list a new table a delete of users reaches joins: "    // a note"`],
      [1, `❌ Module failed: ${TABLE_ENUM} is not there: a new table joins a list it keeps`],
    ]);
    assert.deepEqual(refusals.map(({ text }) => text), variants);
    assert.deepEqual(await listPresent(root, CREATED), CREATED.map(() => false));
  });

  test('renders every template into code that lint passes, for names that a careless template would break', async (t) => {
    const root = await createProjectCopy(t);
    const runs = await mapSeries(RISKY_NAMES, (name) => makeModule([name], root));
    const written = runs.flatMap(({ lines }) => lines.map((line) => WRITTEN_SCRIPT_REGEXP.exec(line)?.[1]).filter(Boolean));
    const results = await new ESLint({ cwd: root }).lintFiles([...new Set(written)]);

    assert.deepEqual(runs.map(({ code, lines }) => [code, lines.at(-1).slice(0, 2)]), RISKY_NAMES.map(() => [0, '🎉']));
    assert.deepEqual(results.flatMap(({ filePath, messages }) => messages.map(({ line, message }) => `${filePath}:${line} ${message}`)), []);
  });
});
