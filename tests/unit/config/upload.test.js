import { createConfig } from '#config/index.js';
import { workPath } from '#config/path.js';
import { createUploadConfig } from '#config/upload.js';
import { assertUploadConfig } from '#core/upload/options.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { STORAGE_DRIVER } from '#enums/storage-driver.js';
import { createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToMs, convertStringToSeconds } from '#utils/date.js';
import { convertStringToBytes } from '#utils/string.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const JPEG_SCANS_MIN = 20;

// The longest life of an address SigV4 signs: 7 days.
const SIGNED_URL_MAX_SECONDS = 604_800;

// Never a real account: a config test only reads them.
const S3_ENV = Object.freeze({
  APP_S3_ENDPOINT: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
  APP_S3_REGION: 'auto',
  APP_S3_BUCKET: 'nfs-uploads',
  APP_S3_ACCESS_KEY_ID: 'fedcba9876543210fedcba9876543210',
  APP_S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
});

function buildUpload(env) {
  return createConfig(createTestEnv(env)).upload;
}

describe('config.upload', () => {
  test('keeps the files on the disk of the app without the settings of S3, the same in every mode', () => {
    const upload = createUploadConfig();

    assert.equal(upload.storage.driver, STORAGE_DRIVER.LOCAL);
    assert.equal(upload.storage.s3, null);
    assert.deepEqual(buildUpload({ APP_MODE: 'prod' }), upload);
    assert.deepEqual(buildUpload({ APP_MODE: 'dev' }), upload);
    assert.deepEqual(buildUpload(Object.fromEntries(Object.keys(S3_ENV).map((key) => [key, '']))), upload);
  });

  test('stores the files in S3 once env sets its five settings, each as it is written, and changes nothing else', () => {
    const upload = buildUpload(S3_ENV);

    assert.equal(upload.storage.driver, STORAGE_DRIVER.S3);
    assert.deepEqual(upload.storage.s3, {
      endpoint: S3_ENV.APP_S3_ENDPOINT,
      region: S3_ENV.APP_S3_REGION,
      bucket: S3_ENV.APP_S3_BUCKET,
      accessKeyId: S3_ENV.APP_S3_ACCESS_KEY_ID,
      secretAccessKey: S3_ENV.APP_S3_SECRET_ACCESS_KEY,
    });
    assert.deepEqual({ ...upload, storage: { ...upload.storage, driver: STORAGE_DRIVER.LOCAL, s3: null } }, createUploadConfig());
  });

  test('is frozen together with its sections, its settings of S3 and its profiles', () => {
    assert.ok(isDeepFrozen(createUploadConfig()));
    assert.ok(isDeepFrozen(buildUpload(S3_ENV)));
  });

  test('passes the start check of the uploads under either driver', () => {
    assert.equal(assertUploadConfig(createUploadConfig()), true);
    assert.equal(assertUploadConfig(buildUpload(S3_ENV)), true);
  });

  test('stores the files in upload/ of the working directory through the local driver', () => {
    const { storage } = createUploadConfig();

    assert.equal(storage.driver, STORAGE_DRIVER.LOCAL);
    assert.equal(storage.root, workPath.upload);
  });

  test('serves the files at /upload/, outside the prefixes whose routes must meet the route contract and outside the docs', () => {
    const { app, upload } = createConfig(createTestEnv());
    const { publicPath } = upload.storage;

    assert.equal(publicPath, '/upload/');
    [app.apiPrefix, app.healthPrefix, app.docsPrefix].forEach((prefix) => {
      assert.equal(publicPath.startsWith(`${prefix}/`), false, prefix);
    });
  });

  test('keeps the sizes as text with a unit, and a body takes at least one file of the largest size', () => {
    const {
      maxFileSize,
      maxTotalSize,
      maxBodySize,
      maxPartHeaderSize,
      avatarMaxSize,
      image,
    } = createUploadConfig();

    [maxFileSize, maxTotalSize, maxBodySize, maxPartHeaderSize, avatarMaxSize, image.maxDecodeBytes].forEach((size) => assert.ok(convertStringToBytes(size) > 0, size));
    assert.ok(convertStringToBytes(maxTotalSize) >= convertStringToBytes(maxFileSize));
  });

  test('reads a form up to 12 MB, more than its files with their text, and takes an avatar of up to 5 MB, within a file of the largest size', () => {
    const {
      maxFileSize,
      maxTotalSize,
      maxBodySize,
      avatarMaxSize,
    } = createUploadConfig();

    assert.deepEqual([maxBodySize, avatarMaxSize], ['12MB', '5MB']);
    assert.ok(convertStringToBytes(maxBodySize) > convertStringToBytes(maxTotalSize));
    assert.ok(convertStringToBytes(avatarMaxSize) <= convertStringToBytes(maxFileSize));
  });

  test('keeps the durations as text with a unit', () => {
    const { storage, image } = createUploadConfig();

    [storage.maxAge, storage.urlTtl, storage.timeout, image.timeout].forEach((duration) => assert.ok(convertStringToMs(duration) > 0, duration));
  });

  test('signs an address of a file in S3 for 7 days, the most SigV4 takes, in whole seconds', () => {
    assert.equal(convertStringToSeconds(createUploadConfig().storage.urlTtl), SIGNED_URL_MAX_SECONDS);
  });

  test('counts the parts of a body, the files at work, the pixels of an image and the scans of a JPEG in positive integers', () => {
    const { maxParts, maxActiveFiles, image } = createUploadConfig();

    [maxParts, maxActiveFiles, image.maxPixels, image.maxJpegScans].forEach((count) => {
      assert.ok(Number.isSafeInteger(count) && count > 0, String(count));
    });
  });

  test('never caps the scans of a JPEG below those of a real photo', () => {
    assert.ok(createUploadConfig().image.maxJpegScans >= JPEG_SCANS_MIN);
  });

  test('describes every profile of IMAGE_PROFILE, and no other', () => {
    const { profiles } = createUploadConfig().image;

    assert.deepEqual(Object.keys(profiles).toSorted(), Object.values(IMAGE_PROFILE).toSorted());
  });

  test('turns an avatar into a WebP of at most 512 pixels a side', () => {
    assert.deepEqual(createUploadConfig().image.profiles[IMAGE_PROFILE.AVATAR], { format: 'webp', quality: 80, maxSize: 512 });
  });
});
