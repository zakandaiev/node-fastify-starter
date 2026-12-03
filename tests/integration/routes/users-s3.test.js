import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createImage, textPart } from '#root/tests/helper/multipart.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertNotFound,
  avatarPart,
  migrateAndSeed,
  openRouteApp,
  patchMeFormRequest,
  readAvatarKey,
  readFailures,
  send,
  signInAs,
  uploadAvatar,
} from '#root/tests/helper/route.js';
import {
  createTestBucket,
  listObjectNames,
  readObject,
  toMinioSettings,
  toS3UploadSection,
} from '#root/tests/helper/s3.js';
import { readAppRows } from '#root/tests/helper/session.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { before, describe, test } from 'node:test';
import sharp from 'sharp';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const testBucket = await createTestBucket();

const PNG_WIDTH = 64;
const PNG_HEIGHT = 48;
const PNG = await createImage(PNG_WIDTH, PNG_HEIGHT).png().toBuffer();

const AVATAR_KEY_SQL = 'SELECT avatar_key FROM users WHERE id = :id';

// An app whose storage is a bucket of the test's own: what the test stores is all the bucket holds.
async function openS3App(t) {
  const bucket = await testBucket.createBucket(t);
  const s3 = toMinioSettings(bucket);
  const fastify = await openRouteApp(t, testDb, { upload: toS3UploadSection(s3) });

  return { fastify, s3, bucket };
}

async function readAvatarKeyOf(fastify, id) {
  const [row] = await readAppRows(fastify, AVATAR_KEY_SQL, { id });

  return row.avatar_key;
}

describe('PATCH /api/v1/users/me with an avatar on S3', { skip: testRedis.skip || testDb.skip || testBucket.skip }, () => {
  before(() => migrateAndSeed(testDb));

  test('stores the avatar as an object of the bucket and answers with an address of it signed for MinIO, from which plain fetch() reads the WebP; no file lands on the disk', async (t) => {
    const { fastify, s3, bucket } = await openS3App(t);
    const device = await signInAs(fastify);
    const response = await send(fastify, device, patchMeFormRequest([textPart('firstName', 'Iryna'), avatarPart(PNG)]));

    assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

    const { avatarUrl } = response.json().data;
    const key = readAvatarKey(avatarUrl);
    const address = new URL(avatarUrl);
    const file = await fetch(avatarUrl);
    const bytes = Buffer.from(await file.arrayBuffer());

    assert.equal(`${address.origin}${address.pathname}`, `${s3.endpoint}/${bucket}/${key}`);
    assert.equal(address.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.equal(avatarUrl, fastify.storage.url(key));
    assert.deepEqual([file.status, file.headers.get(HEADER.CONTENT_TYPE)], [HTTP_STATUS.OK, 'image/webp'], bytes.toString());

    const image = await sharp(bytes).metadata();

    assert.deepEqual([image.format, image.width, image.height], [fastify.config.upload.image.profiles[IMAGE_PROFILE.AVATAR].format, PNG_WIDTH, PNG_HEIGHT]);
    assert.equal(await readAvatarKeyOf(fastify, device.userId), key);
    assert.deepEqual(await listObjectNames(bucket), [key]);
    assert.equal(existsSync(fastify.config.upload.storage.root), false);
  });

  test('replaces the avatar and deletes the object of the one before once the change is committed', async (t) => {
    const { fastify, bucket } = await openS3App(t);
    const device = await signInAs(fastify);
    const first = await uploadAvatar(fastify, device, PNG);
    const second = await uploadAvatar(fastify, device, PNG);
    const removed = await readObject(bucket, first, HTTP_METHOD.HEAD);

    assert.notEqual(second, first);
    assert.equal(await readAvatarKeyOf(fastify, device.userId), second);
    assert.deepEqual(await listObjectNames(bucket), [second]);
    assert.equal(removed.status, HTTP_STATUS.NOT_FOUND);
  });

  test('answers 422 to a form whose name is none beside a photo: the object it has stored is deleted, and the avatar before stays', async (t) => {
    const { fastify, bucket } = await openS3App(t);
    const device = await signInAs(fastify);
    const kept = await uploadAvatar(fastify, device, PNG);
    const response = await send(fastify, device, patchMeFormRequest([textPart('firstName', 'Dr. Olha'), avatarPart(PNG)]));

    assert.deepEqual([response.statusCode, readFailures(response)], [HTTP_STATUS.UNPROCESSABLE_ENTITY, [['firstName', 'format']]]);
    assert.equal(await readAvatarKeyOf(fastify, device.userId), kept);
    assert.deepEqual(await listObjectNames(bucket), [kept]);
  });

  test('serves no file at /upload/<key>, which only the local driver has: the address of a file is the one S3 signs', async (t) => {
    const { fastify } = await openS3App(t);
    const device = await signInAs(fastify);
    const key = await uploadAvatar(fastify, device, PNG);
    const responses = await Promise.all([HTTP_METHOD.GET, HTTP_METHOD.HEAD].map((method) => fastify.inject({ method, url: `/upload/${key}` })));

    assertNotFound(responses[0]);
    assert.equal(responses[1].statusCode, HTTP_STATUS.NOT_FOUND);
  });
});
