import { IMAGE_OUTPUT_FORMATS } from '#core/image/profile.js';
import { isString } from '#utils/type.js';

const INLINE = 'inline';
const ATTACHMENT = 'attachment';

// Only an image the app has encoded itself is shown in place: any other file is saved, never opened on the origin that
// serves it.
const INLINE_EXTENSIONS = Object.freeze(Object.values(IMAGE_OUTPUT_FORMATS).map(({ extension }) => extension));

export function toContentDisposition(extension) {
  if (!isString(extension)) {
    throw new TypeError('toContentDisposition(extension) requires the extension of a stored file, such as "webp"');
  }

  return INLINE_EXTENSIONS.includes(extension)
    ? INLINE
    : ATTACHMENT;
}
