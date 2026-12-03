import { createTestBucket, listObjectNames, placeObject } from '#root/tests/helper/s3.js';
import assert from 'node:assert/strict';
import { stdout } from 'node:process';
import { test } from 'node:test';

const testBucket = await createTestBucket();

test('puts objects and leaves the bucket for the helper to remove', { skip: testBucket.skip }, async () => {
  await Promise.all(['left.txt', 'folder/left.txt'].map((name) => placeObject(testBucket.bucket, name)));

  assert.equal((await listObjectNames(testBucket.bucket)).length, 2);
  stdout.write(`bucket=${testBucket.bucket}\n`);
});
