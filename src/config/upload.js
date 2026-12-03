import { workPath } from '#config/path.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { STORAGE_DRIVER } from '#enums/storage-driver.js';
import { freezeDeep } from '#utils/object.js';

// The env schema takes all five settings of S3 or none: the bucket stands for them all.
function readS3(env) {
  if (!env.APP_S3_BUCKET) {
    return null;
  }

  return {
    endpoint: env.APP_S3_ENDPOINT,
    region: env.APP_S3_REGION,
    bucket: env.APP_S3_BUCKET,
    accessKeyId: env.APP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.APP_S3_SECRET_ACCESS_KEY,
  };
}

export function createUploadConfig(env = {}) {
  const s3 = readS3(env);

  return freezeDeep({
    storage: {
      driver: s3
        ? STORAGE_DRIVER.S3
        : STORAGE_DRIVER.LOCAL,
      root: workPath.upload,
      publicPath: '/upload/',
      s3,

      // A key never changes its content: a browser may keep the file for good.
      maxAge: '365d',

      // The life of a signed address of a file in S3: SigV4 signs one for 7 days at most.
      urlTtl: '7d',

      // One call to S3, its body included: a file of maxFileSize must get through within it.
      timeout: '30s',
    },

    // The ceilings of every route: a process holds at most maxActiveFiles files of maxFileSize in memory, and
    // config.app.requestTimeout must carry maxTotalSize over a slow mobile link.
    maxFileSize: '10MB',
    maxTotalSize: '10MB',

    // The most of a form the parser reads, the parts it drops included: a longer one is answered 413, once the rest of
    // its body has been read and dropped.
    maxBodySize: '12MB',

    // The header of a part, with the name of its field and of its file: the parser keeps it beside the part.
    maxPartHeaderSize: '2KB',

    // The text fields and the files of one body together: a body with more is answered 413.
    maxParts: 50,

    // The files a process reads, decodes and stores at once: one more is answered 503 once its body is read.
    maxActiveFiles: 3,

    avatarMaxSize: '5MB',

    image: {
      maxPixels: 70_000_000,

      // A frame that a decode holds whole, by the count of core/image/header.js.
      maxDecodeBytes: '96MB',
      maxJpegScans: 100,

      timeout: '20s',

      profiles: {
        [IMAGE_PROFILE.AVATAR]: { format: 'webp', quality: 80, maxSize: 512 },
      },
    },
  });
}
