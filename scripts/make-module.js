import { readArgs } from '#config/arg.js';
import { absPath } from '#config/path.js';
import { listMigrations, makeMigrations } from '#core/db/migration-file.js';
import { describeError } from '#core/error/describe.js';
import { SQL_RESERVED_WORDS } from '#enums/sql-reserved-word.js';
import { mapSeries } from '#utils/async.js';
import { snakeToCamelKey } from '#utils/case.js';
import { capitalize, fillTemplate } from '#utils/string.js';
import { Linter } from 'eslint';
import {
  access,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import nodePath from 'node:path';
import { argv } from 'node:process';

const ARG_NAMES = Object.freeze(['module', 'singular', 'dry-run']);
const LABEL = 'Module';

const TEMPLATE_DIRECTORY = nodePath.join(import.meta.dirname, 'templates', 'module');
const MIGRATION_DIRECTORY = 'migrations';

// config.app.apiPrefix, then the folder of the routes under src/routes.
const ROUTE_PREFIX = '/api/v1';

const ENCODING = 'utf8';
const NEW_FILE_FLAG = 'wx';
const MISSING_FILE_CODE = 'ENOENT';
const POSIX_SEPARATOR = '/';
const LINE_BREAK = '\n';
const SCRIPT_EXTENSION = '.js';
const PARSER_CONFIG = Object.freeze({ languageOptions: Object.freeze({ ecmaVersion: 'latest', sourceType: 'module' }) });

// A name of MariaDB holds 64 characters, and the longest the table lends its name to is its index: idx_<table>_user.
const IDENTIFIER_MAX_LENGTH = 64;
const INDEX_NAME_AFFIXES = Object.freeze(['idx_', '_user']);
const TABLE_MAX_LENGTH = IDENTIFIER_MAX_LENGTH - INDEX_NAME_AFFIXES.join('').length;

// English, for the last word of the name: the rules miss the nouns of the exceptions, and null is a plural without a
// singular of its own. A plural neither knows is given by --singular.
const SINGULAR_RULES = Object.freeze([
  [/([^aeiou])ies$/, '$1y'],
  [/(ss|sh|ch|x)es$/, '$1'],
  [/([^aeiou]us)es$/, '$1'],
  [/([^su])s$/, '$1'],
]);
const SINGULAR_EXCEPTIONS = Object.freeze({
  aliases: 'alias',
  caches: 'cache',
  calories: 'calorie',
  cookies: 'cookie',
  heroes: 'hero',
  indices: 'index',
  movies: 'movie',
  news: null,
  quizzes: 'quiz',
  series: null,
  species: null,
  zombies: 'zombie',
});
const WORD_SEPARATOR = '-';

const EXIT_OK = 0;
const EXIT_FAILED = 1;

const FILES = Object.freeze([
  { template: 'up.sql.tpl', path: ({ migration }) => `${MIGRATION_DIRECTORY}/${migration}.up.sql`, isMigration: true },
  { template: 'down.sql.tpl', path: ({ migration }) => `${MIGRATION_DIRECTORY}/${migration}.down.sql`, isMigration: true },
  { template: 'schema.js.tpl', path: ({ entity }) => `src/schemas/entity/${entity}.js` },
  { template: 'repository.js.tpl', path: ({ module }) => `src/modules/${module}/${module}.repository.js` },
  { template: 'service.js.tpl', path: ({ module }) => `src/modules/${module}/${module}.service.js` },
  { template: 'index.js.tpl', path: ({ module }) => `src/routes/v1/${module}/index.js` },
  { template: 'controller.js.tpl', path: ({ module }) => `src/routes/v1/${module}/controller.js` },
  { template: 'routes.unit.test.js.tpl', path: ({ module }) => `tests/unit/routes/${module}.test.js` },
  { template: 'routes.integration.test.js.tpl', path: ({ module }) => `tests/integration/routes/${module}.test.js` },
  { template: 'module.integration.test.js.tpl', path: ({ module }) => `tests/integration/modules/${module}.test.js` },
]);

const USERS_REACH = Object.freeze({ what: 'table a delete of users reaches', anchor: '\n});\nconst GROUPS_REACH', text: '\n  [TABLE.{{TABLE}}]: 1,' });

// The lists kept by hand that a new table joins, in the order they are written. A text goes right before its anchor, which
// occurs once in its file; a line goes at the end of the lines between "after" and "until", or before the first that sorts
// after it when the list is sorted, each line one entry. A list that changed its shape stops the run before anything is
// written, and the test of this script fails with it.
const PATCHES = Object.freeze([
  {
    path: 'src/enums/table.js',
    what: 'table',
    anchor: '\n});\n\n// The tables whose rows a delete',
    text: '\n  {{TABLE}}: \'{{table}}\',',
  },
  {
    path: 'src/enums/table.js',
    what: 'table a delete of users reaches',
    after: '  [TABLE.USERS]: Object.freeze([\n',
    until: '  ]),\n',
    entry: /^ {4}TABLE\.[A-Z0-9_]+,$/,
    text: '    TABLE.{{TABLE}},',
  },
  {
    path: 'tests/unit/enums/table.test.js',
    what: 'table',
    anchor: '\n    });\n    assert.ok(Object.isFrozen(TABLE));',
    text: '\n      {{TABLE}}: \'{{table}}\',',
  },
  {
    path: 'tests/unit/enums/table.test.js',
    what: 'table a delete of users reaches',
    after: '      [TABLE.USERS]: [\n',
    until: '      ],\n',
    entry: /^ {8}TABLE\.[A-Z0-9_]+,$/,
    text: '        TABLE.{{TABLE}},',
    readKey: readListKey,
  },
  {
    path: 'tests/helper/migration.js',
    what: 'migration',
    anchor: '\n]);\nexport const REPOSITORY_SEEDS',
    text: '\n  \'{{migration}}\',',
  },
  {
    path: 'tests/helper/migration.js',
    what: 'table',
    anchor: '\n]);\n\n// The words of the migrator',
    text: '\n  \'{{table}}\',',
  },
  {
    path: 'tests/integration/migrations.test.js',
    what: 'text column',
    anchor: '\n});\n\nconst ADMIN_GROUP',
    text: '\n  \'{{table}}.title\': HUMAN,',
  },
  { path: 'tests/integration/core/cache.test.js', ...USERS_REACH },
  { path: 'tests/integration/core/db/helper-cache.test.js', ...USERS_REACH },
  { path: 'tests/integration/core/db/query-cache.test.js', ...USERS_REACH },
  {
    path: 'tests/integration/schemas/entity.test.js',
    what: 'entity schema',
    after: '} from \'#root/tests/helper/migration.js\';\n',
    until: 'import { camelToSnakeKey',
    entry: /^import \{ [^}]+ \} from '#schemas\/entity\/[a-z0-9-]+\.js';$/,
    text: 'import { properties as {{singular}}Properties } from \'#schemas/entity/{{entity}}.js\';',
    readKey: readImportSource,
  },
  {
    path: 'tests/integration/schemas/entity.test.js',
    what: 'list of the columns the API hides',
    anchor: '\n\n// What a type of a column says of its property',
    text: '\n\nconst {{SINGULAR}}_UNTOLD_COLUMNS = Object.freeze([\'user_id\']);',
  },
  {
    path: 'tests/integration/schemas/entity.test.js',
    what: 'test of an entity schema',
    anchor: '  test(\'name in unique the unique indexes of their tables',
    template: 'entity.case.tpl',
  },
]);

const IMPORT_SOURCE_REGEXP = /from '([^']+)';$/;

function singularize(word) {
  if (Object.hasOwn(SINGULAR_EXCEPTIONS, word)) {
    return SINGULAR_EXCEPTIONS[word];
  }

  const rule = SINGULAR_RULES.find(([pattern]) => pattern.test(word));

  return rule
    ? word.replace(...rule)
    : null;
}

function readSingular(plural, singular) {
  if (singular) {
    return singular;
  }

  const words = plural.split(WORD_SEPARATOR);
  const last = singularize(words.at(-1));

  if (last === null) {
    throw new Error(`the singular of "${plural}" is not known: give it, as in "npm run make:module -- ${plural} --singular=<singular>"`);
  }

  return [...words.slice(0, -1), last].join(WORD_SEPARATOR);
}

function readOptions(args) {
  const { module: plural, singular, 'dry-run': isDryRun = false } = readArgs(ARG_NAMES, args);

  if (!plural) {
    throw new Error('the name of the module is required: "npm run make:module <name>", plural and in lower case, such as invoices or invoice-items');
  }

  return { plural, singular: readSingular(plural, singular), isDryRun };
}

function toForms(name) {
  const snake = name.replaceAll(WORD_SEPARATOR, '_');
  const camel = snakeToCamelKey(snake);
  const words = name.replaceAll(WORD_SEPARATOR, ' ');

  return {
    kebab: name,
    snake,
    camel,
    pascal: capitalize(camel),
    screaming: snake.toUpperCase(),
    words,
    title: capitalize(words),
  };
}

function assertTableName(table) {
  if (table.length > TABLE_MAX_LENGTH) {
    throw new Error(`the table "${table}" is longer than ${TABLE_MAX_LENGTH} characters: its index idx_${table}_user would pass the ${IDENTIFIER_MAX_LENGTH} of a name of MariaDB`);
  }

  if (SQL_RESERVED_WORDS.includes(table.toUpperCase())) {
    throw new Error(`the table "${table}" is a word MariaDB reserves, which the SQL of the project would have to quote: give the module a longer name, such as order-lines for lines`);
  }

  return true;
}

function toValues({ plural, singular }) {
  const many = toForms(plural);
  const one = toForms(singular);

  if (one.kebab === many.kebab) {
    throw new Error(`the singular must differ from the module "${plural}": the code names a list and one row apart`);
  }

  assertTableName(many.snake);

  return {
    module: many.kebab,
    entity: one.kebab,
    table: many.snake,
    TABLE: many.screaming,
    SINGULAR: one.screaming,
    Plural: many.pascal,
    Singular: one.pascal,
    singular: one.camel,
    nouns: many.words,
    noun: one.words,
    Nouns: many.title,
    Noun: one.title,
    url: `${ROUTE_PREFIX}/${many.kebab}`,
  };
}

function toProjectPath(root, path) {
  return nodePath.relative(root, path).split(nodePath.sep).join(POSIX_SEPARATOR);
}

function toRootPath(root, path) {
  return nodePath.join(root, ...path.split(POSIX_SEPARATOR));
}

async function isPresent(path) {
  try {
    await access(path);

    return true;
  } catch (error) {
    if (error.code === MISSING_FILE_CODE) {
      return false;
    }

    throw error;
  }
}

// Before the migration is numbered: a module that exists is told by its files, not by the name of its migration.
async function assertNewModule(root, values) {
  const paths = FILES.filter((file) => !file.isMigration).map((file) => file.path(values));
  const present = (await Promise.all(paths.map(async (path) => (await isPresent(toRootPath(root, path)) ? path : null)))).filter(Boolean);

  if (present.length) {
    throw new Error(`the module would replace what exists: ${present.join(', ')}`);
  }

  return true;
}

async function readMigrationId(root, table) {
  const directory = toRootPath(root, MIGRATION_DIRECTORY);
  const taken = (await listMigrations({ directory })).find((migration) => migration.name === table);

  if (taken) {
    throw new Error(`the migration ${taken.id} of the project has the name of the table "${table}" already`);
  }

  const [upPath] = await makeMigrations({ names: [table], directory, isDryRun: true });

  return nodePath.basename(upPath).split('.')[0];
}

async function planFile(root, file, values) {
  const template = await readFile(nodePath.join(TEMPLATE_DIRECTORY, file.template), ENCODING);

  return { path: toRootPath(root, file.path(values)), content: fillTemplate(template, values) };
}

function readListKey(line) {
  return line.trim().toLowerCase();
}

function readImportSource(line) {
  return IMPORT_SOURCE_REGEXP.exec(line)[1];
}

function splitAtAnchor(text, anchor, { path, what }) {
  const parts = text.split(anchor);

  if (parts.length !== 2) {
    throw new Error(`${path} holds ${parts.length - 1} times, not once, the text a new ${what} is put by: ${JSON.stringify(anchor)}`);
  }

  return parts;
}

function insertBeforeAnchor(text, patch, addition) {
  const [head, tail] = splitAtAnchor(text, patch.anchor, patch);

  return `${head}${addition}${patch.anchor}${tail}`;
}

function readListLines(rest, patch) {
  const end = rest.indexOf(patch.until);

  if (end === -1) {
    throw new Error(`${patch.path} does not end the list a new ${patch.what} joins with ${JSON.stringify(patch.until)}`);
  }

  const lines = rest.slice(0, end).split(LINE_BREAK).filter(Boolean);
  const odd = lines.find((line) => !patch.entry.test(line));

  if (odd !== undefined) {
    throw new Error(`${patch.path} holds a line that is no entry of the list a new ${patch.what} joins: ${JSON.stringify(odd)}`);
  }

  return { lines, end };
}

// A sorted list keeps the places of its entries.
function insertIntoList(text, patch, line) {
  const [head, rest] = splitAtAnchor(text, patch.after, patch);
  const { lines, end } = readListLines(rest, patch);
  const index = patch.readKey
    ? lines.findIndex((existing) => patch.readKey(existing) > patch.readKey(line))
    : -1;

  lines.splice(index === -1 ? lines.length : index, 0, line);

  return `${head}${patch.after}${lines.join(LINE_BREAK)}${LINE_BREAK}${rest.slice(end)}`;
}

async function readPatchText(patch, values) {
  const text = patch.template
    ? await readFile(nodePath.join(TEMPLATE_DIRECTORY, patch.template), ENCODING)
    : patch.text;

  return fillTemplate(text, values);
}

async function applyPatch(text, patch, values) {
  const addition = await readPatchText(patch, values);

  if (text.includes(addition.trim())) {
    throw new Error(`${patch.path} holds the new ${patch.what} already: ${JSON.stringify(addition.trim())}`);
  }

  return patch.after
    ? insertIntoList(text, patch, addition)
    : insertBeforeAnchor(text, patch, addition);
}

async function readPatchedFile(root, path, what) {
  try {
    return await readFile(toRootPath(root, path), ENCODING);
  } catch (error) {
    if (error.code === MISSING_FILE_CODE) {
      throw new Error(`${path} is not there: a new ${what} joins a list it keeps`);
    }

    throw error;
  }
}

async function planPatchedFile(root, path, patches, values) {
  const original = await readPatchedFile(root, path, patches[0].what);
  const content = await patches.reduce(async (text, patch) => applyPatch(await text, patch, values), original);

  return { path: toRootPath(root, path), content };
}

// One file after another, in the order of the patches: a refusal names the first list that has it.
function planPatches(root, values) {
  const paths = [...new Set(PATCHES.map((patch) => patch.path))];

  return mapSeries(paths, (path) => planPatchedFile(root, path, PATCHES.filter((patch) => patch.path === path), values));
}

// A name can make a binding of the module meet one the templates import, as paginations makes paginationSchema: the code
// would not load, so every file is parsed before one is written.
function assertParsed(root, files) {
  const linter = new Linter();
  const errors = files
    .filter(({ path }) => path.endsWith(SCRIPT_EXTENSION))
    .flatMap(({ path, content }) => linter.verify(content, PARSER_CONFIG)
      .filter(({ fatal }) => fatal)
      .map(({ line, message }) => `${toProjectPath(root, path)}:${line} ${message}`));

  if (errors.length) {
    throw new Error(`the module would write code that does not parse, give it another name: ${errors.join('; ')}`);
  }

  return true;
}

async function planModule(root, names) {
  await assertNewModule(root, names);

  const values = { ...names, migration: await readMigrationId(root, names.table) };
  const files = await Promise.all(FILES.map((file) => planFile(root, file, values)));
  const patches = await planPatches(root, values);

  assertParsed(root, [...files, ...patches]);

  return { files, patches };
}

// The new files first, each refused if it appeared meanwhile; the lists last, when their module is whole.
async function writeModule({ files, patches }) {
  await Promise.all(files.map(async ({ path, content }) => {
    await mkdir(nodePath.dirname(path), { recursive: true });
    await writeFile(path, content, { flag: NEW_FILE_FLAG });
  }));
  await Promise.all(patches.map(({ path, content }) => writeFile(path, content)));
}

function printPlan({ root, print, isDryRun }, { files, patches }) {
  const [created, changed] = isDryRun
    ? ['would create', 'would change']
    : ['created', 'changed'];

  files.forEach(({ path }) => print(`✅ ${LABEL} ${created}: ${toProjectPath(root, path)}`));
  patches.forEach(({ path }) => print(`✅ ${LABEL} ${changed}: ${toProjectPath(root, path)}`));
}

// Resolves with the exit code and never rejects: whatever went wrong is the last line it prints. A plan that fails
// writes nothing.
export async function runMakeModule({ args = argv.slice(2), root = absPath.root, print = console.log } = {}) {
  try {
    const options = readOptions(args);
    const names = toValues(options);

    print(`⏳ ${LABEL} names: the table ${names.table}, the entity ${names.entity} and the routes ${names.url}; a wrong singular is given by --singular`);

    const plan = await planModule(root, names);

    if (!options.isDryRun) {
      await writeModule(plan);
    }

    printPlan({ root, print, isDryRun: options.isDryRun }, plan);
    print(options.isDryRun
      ? `🎉 ${LABEL} dry run: ${plan.files.length} files would be created and ${plan.patches.length} changed`
      : `🎉 ${LABEL} succeeded: ${names.url} serves the ${names.nouns} of each user; next npm run migrate:up, then npm run lint && npm test`);

    return EXIT_OK;
  } catch (error) {
    print(`❌ ${LABEL} failed: ${describeError(error)}`);

    return EXIT_FAILED;
  }
}

if (import.meta.main) {
  process.exitCode = await runMakeModule();
}
