import { MEDIA_TYPE } from '#enums/media-type.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('MEDIA_TYPE', () => {
  test('names the media types of the requests and the answers, those of the core among them, with the charset of the text the server writes', () => {
    assert.partialDeepStrictEqual(MEDIA_TYPE, {
      ANY: '*/*',
      JSON: 'application/json',
      JSON_UTF8: 'application/json; charset=utf-8',
      FORM_DATA: 'multipart/form-data',
      FORM_URLENCODED: 'application/x-www-form-urlencoded',
      OCTET_STREAM: 'application/octet-stream',
      HTML: 'text/html',
      HTML_UTF8: 'text/html; charset=utf-8',
      EVENT_STREAM: 'text/event-stream',
    });
    assert.ok(Object.isFrozen(MEDIA_TYPE));
  });

  test('gives each type with a charset as the type itself and the charset of UTF-8', () => {
    assert.deepEqual([MEDIA_TYPE.JSON_UTF8, MEDIA_TYPE.HTML_UTF8], [`${MEDIA_TYPE.JSON}; charset=utf-8`, `${MEDIA_TYPE.HTML}; charset=utf-8`]);
  });
});
