import { formatServiceTestEnvFile } from '#root/tests/helper/config.js';
import { createProjectCopy, runNode, runNodeTests } from '#root/tests/helper/process.js';
import { getServiceSkip, reportSkip } from '#root/tests/helper/service.js';
import { ESLint } from 'eslint';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const skip = reportSkip('integration tests on the local services', await getServiceSkip(['mariadb', 'redis']));

const MAKE_MODULE = 'scripts/make-module.js';

// A name no project is likely to give a module of its own: the copy is of the project as it is. Two words: a template that
// takes one form of the name for another shows.
const MODULE = 'scaffold-samples';

const GENERATED_TESTS = Object.freeze([
  'tests/unit/routes/scaffold-samples.test.js',
  'tests/integration/routes/scaffold-samples.test.js',
  'tests/integration/modules/scaffold-samples.test.js',
]);

// The list the module joins without a patch: it holds TABLE and TABLE_DEPENDENTS to the tables and the foreign keys.
const TABLE_TEST = 'tests/integration/enums/table.test.js';

const WRITTEN_LINE_REGEXP = /^✅ Module (?:created|changed): (.+)$/gm;
const SUCCESS_LINE_REGEXP = /^🎉 Module succeeded: /m;
const SCRIPT_EXTENSION = '.js';
const TEST_FILE_SUFFIX = '.test.js';
const WRITTEN_COUNT = 18;

// Two files at a time: each makes a database and migrates it, and many at once would stop the relay of the database port
// on Windows.
const NESTED_CONCURRENCY = 2;
const NESTED_TEST_TIMEOUT_MS = 120_000;
const NESTED_RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

function describeMessages(results) {
  return results.flatMap(({ filePath, messages }) => messages.map(({ line, ruleId, message }) => `${filePath}:${line} ${ruleId}: ${message}`));
}

function readSummary(stdout, name) {
  return Number(new RegExp(`^ℹ ${name} (\\d+)$`, 'm').exec(stdout)?.[1]);
}

describe('make:module in a copy of the project', { skip }, () => {
  test('makes a module that lint passes and whose tests pass, together with the tests of each list it joins and of TABLE: a template that falls behind what they check fails here', { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const root = await createProjectCopy(t, formatServiceTestEnvFile());
    const made = await runNode(MAKE_MODULE, { root, cwd: root, args: [MODULE] });
    const written = [...made.stdout.matchAll(WRITTEN_LINE_REGEXP)].map(([, path]) => path);

    assert.equal(made.code, 0, `${made.stdout}${made.stderr}`);
    assert.match(made.stdout, SUCCESS_LINE_REGEXP);
    assert.equal(written.length, WRITTEN_COUNT, made.stdout);
    assert.deepEqual(GENERATED_TESTS.filter((path) => !written.includes(path)), []);

    const lintResults = await new ESLint({ cwd: root }).lintFiles(written.filter((path) => path.endsWith(SCRIPT_EXTENSION)));

    assert.deepEqual(describeMessages(lintResults), []);

    const testFiles = [...written.filter((path) => path.endsWith(TEST_FILE_SUFFIX)), TABLE_TEST];
    const run = await runNodeTests(testFiles, {
      cwd: root,
      timeoutMs: NESTED_RUN_TIMEOUT_MS,
      testTimeoutMs: NESTED_TEST_TIMEOUT_MS,
      concurrency: NESTED_CONCURRENCY,
    });
    const report = `${run.stdout}${run.stderr}`;

    assert.equal(run.code, 0, report);
    assert.deepEqual(['fail', 'cancelled', 'skipped', 'todo'].map((name) => readSummary(run.stdout, name)), [0, 0, 0, 0], report);
    assert.ok(readSummary(run.stdout, 'pass') > 0, report);
  });
});
