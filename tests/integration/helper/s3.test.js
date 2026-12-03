import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { createWorkDir, runNode } from '#root/tests/helper/process.js';
import {
  addBucket,
  BUCKET_PREFIX,
  createTestBucket,
  listBucketNames,
  listObjectNames,
  placeObject,
  readElements,
  removeBucket,
  removeStaleBuckets,
  sendToMinio,
} from '#root/tests/helper/s3.js';
import { uuidv7At } from '#root/tests/helper/stale.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const testBucket = await createTestBucket();

const LEAVE_S3_BUCKET = 'tests/fixture/leave-s3-bucket.js';

const MS_IN_MINUTE = 60000;
const STALE_MINUTES = 61;
const YOUNG_MINUTES = 59;
const NAME_TAIL_LENGTH = 12;
const LOOKALIKE_PREFIX = 'nfs-testx-';

const BUCKET_REGEXP = /^nfs-test-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function createAgedName(minutes, prefix = BUCKET_PREFIX) {
  return `${prefix}${uuidv7At(Date.now() - minutes * MS_IN_MINUTE)}`;
}

async function listExisting(names) {
  const buckets = await listBucketNames();

  return names.filter((name) => buckets.includes(name)).toSorted();
}

describe('createTestBucket', { skip: testBucket.skip }, () => {
  test('gives the file a bucket of its own in MinIO, named by the prefix of the tests and a UUIDv7, and the settings the app takes for it', async () => {
    assert.match(testBucket.bucket, BUCKET_REGEXP);
    assert.deepEqual(testBucket.s3, {
      endpoint: 'http://127.0.0.1:9000',
      region: 'us-east-1',
      bucket: testBucket.bucket,
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    });
    assert.deepEqual(await listExisting([testBucket.bucket]), [testBucket.bucket]);
  });

  test('removes the bucket of a file after its last test, with the objects it holds', async (t) => {
    const { code, stdout } = await runNode(LEAVE_S3_BUCKET, { cwd: await createWorkDir(t) });
    const bucket = /bucket=(\S+)/.exec(stdout)?.[1];

    assert.equal(code, 0, stdout);
    assert.match(bucket, BUCKET_REGEXP);
    assert.notEqual(bucket, testBucket.bucket);
    assert.deepEqual(await listExisting([bucket]), []);
  });

  test('removes a bucket of a test with the test, with the objects it holds', async (t) => {
    const made = [];

    await t.test('a test with a bucket of its own', async (inner) => {
      const bucket = await testBucket.createBucket(inner);

      made.push(bucket);
      await placeObject(bucket, 'left.txt');

      assert.deepEqual(await listObjectNames(bucket), ['left.txt']);
    });

    assert.match(made[0], BUCKET_REGEXP);
    assert.deepEqual(await listExisting(made), []);
  });
});

describe('removeStaleBuckets', { skip: testBucket.skip }, () => {
  // Every other test file removes stale buckets too, so what is asserted is the end state, not who removed what.
  test('removes a bucket of the tests whose name is older than an hour, with its objects, and keeps a younger one, one without a UUIDv7 and an old one that only resembles the prefix', async (t) => {
    const stale = createAgedName(STALE_MINUTES);
    const kept = [
      createAgedName(YOUNG_MINUTES),
      `${BUCKET_PREFIX}manual-copy-${uuidv7().slice(-NAME_TAIL_LENGTH)}`,
      createAgedName(STALE_MINUTES, LOOKALIKE_PREFIX),
    ];

    t.after(() => Promise.allSettled([stale, ...kept].map((name) => removeBucket(name))));
    await Promise.all([stale, ...kept].map((name) => addBucket(name)));

    // The sweep of another file may take the stale bucket before the put.
    const put = await sendToMinio({ method: HTTP_METHOD.PUT, path: `/${stale}/left.txt`, body: 'left' });

    assert.ok(put.status === HTTP_STATUS.OK || readElements(put.text, 'Code')[0] === 'NoSuchBucket', `${put.status}: ${put.text}`);

    const removed = await removeStaleBuckets();

    assert.deepEqual(await listExisting([stale, ...kept, testBucket.bucket]), [...kept, testBucket.bucket].toSorted());
    assert.deepEqual(removed.filter((name) => [...kept, testBucket.bucket].includes(name)), []);
  });
});
