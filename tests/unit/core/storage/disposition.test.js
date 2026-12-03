import { toContentDisposition } from '#core/storage/disposition.js';
import { MIME_EXTENSIONS } from '#utils/mime.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('toContentDisposition', () => {
  test('shows in place only what the app encodes images into: a GIF and a PDF are offered to save', () => {
    const dispositions = Object.fromEntries(MIME_EXTENSIONS.map((extension) => [extension, toContentDisposition(extension)]));

    assert.deepEqual(dispositions, {
      jpg: 'inline',
      png: 'inline',
      webp: 'inline',
      gif: 'attachment',
      pdf: 'attachment',
    });
  });

  test('offers to save any extension it does not know, an image one in another case or spelling included', () => {
    ['', 'exe', 'svg', 'html', 'jpeg', 'WEBP', 'Png', '.webp', 'webp '].forEach((extension) => {
      assert.equal(toContentDisposition(extension), 'attachment', JSON.stringify(extension));
    });
  });

  test('refuses an extension that is not text', () => {
    [undefined, null, 1, ['webp'], { toString: () => 'webp' }].forEach((extension) => {
      assert.throws(() => toContentDisposition(extension), {
        name: 'TypeError',
        message: 'toContentDisposition(extension) requires the extension of a stored file, such as "webp"',
      });
    });
  });
});
