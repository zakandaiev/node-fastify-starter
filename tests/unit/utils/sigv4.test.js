import { hmac, sha256 } from '#utils/hash.js';
import {
  PRESIGN_EXPIRES_MAX_SECONDS,
  UNSIGNED_PAYLOAD,
  isCredentialScopePart,
  isS3Endpoint,
  presignUrl,
  signRequest,
} from '#utils/sigv4.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// The examples AWS gives for S3, hashes and signatures included: none of them is ever changed to fit the code.
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const CREDENTIALS = Object.freeze({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: SECRET });
const REGION = 'us-east-1';
const SERVICE = 's3';
const DATE = new Date('2013-05-24T00:00:00Z');
const AMZ_DATE = '20130524T000000Z';
const SCOPE = '20130524/us-east-1/s3/aws4_request';
const ORIGIN = 'https://examplebucket.s3.amazonaws.com';
const EMPTY_PAYLOAD_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const PUT_PAYLOAD = 'Welcome to Amazon S3.';
const PUT_PAYLOAD_HASH = '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072';
const SIGNING = Object.freeze({
  credentials: CREDENTIALS,
  region: REGION,
  service: SERVICE,
  date: DATE,
});

const ALGORITHM = 'AWS4-HMAC-SHA256';
const AUTHORIZATION_REGEXP = /^AWS4-HMAC-SHA256 Credential=(?<credential>[^,]+), SignedHeaders=(?<signedHeaders>[^,]+), Signature=(?<signature>[\da-f]{64})$/;
const SEVEN_DAYS_SECONDS = 604800;

const HOST_URL = 'https://bucket.example.test';
const LONE_SURROGATE = String.fromCharCode(0xD800);
const REPLACEMENT_CHARACTER = String.fromCharCode(0xFFFD);
const TAB = String.fromCharCode(9);
const LINE_FEED = String.fromCharCode(10);
const DEL = String.fromCharCode(0x7F);

const REQUEST_VECTORS = Object.freeze([
  {
    title: 'a GET of an object with a range',
    options: {
      method: 'GET',
      url: `${ORIGIN}/test.txt`,
      headers: { Range: 'bytes=0-9' },
      payloadHash: EMPTY_PAYLOAD_HASH,
    },
    url: `${ORIGIN}/test.txt`,
    signedHeaders: 'host;range;x-amz-content-sha256;x-amz-date',
    canonicalHash: '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972',
    signature: 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  },
  {
    title: 'a PUT of an object whose name holds "$", with a body',
    options: {
      method: 'PUT',
      url: `${ORIGIN}/test$file.text`,
      headers: { Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
      payloadHash: PUT_PAYLOAD_HASH,
    },
    url: `${ORIGIN}/test%24file.text`,
    signedHeaders: 'date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class',
    canonicalHash: '9e0e90d9c76de8fa5b200d8c849cd5b8dc7a3be3951ddb7f6a76b4158342019d',
    signature: '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
  },
  {
    title: 'a GET of the lifecycle of a bucket: a parameter without a value',
    options: {
      method: 'GET',
      url: `${ORIGIN}/`,
      query: { lifecycle: '' },
      payloadHash: EMPTY_PAYLOAD_HASH,
    },
    url: `${ORIGIN}/?lifecycle=`,
    signedHeaders: 'host;x-amz-content-sha256;x-amz-date',
    canonicalHash: '9766c798316ff2757b517bc739a67f6213b4ab36dd5da2f94eaebf79c77395ca',
    signature: 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543',
  },
  {
    title: 'a GET of a listing, its parameters given out of order',
    options: {
      method: 'GET',
      url: `${ORIGIN}/`,
      query: { prefix: 'J', 'max-keys': '2' },
      payloadHash: EMPTY_PAYLOAD_HASH,
    },
    url: `${ORIGIN}/?max-keys=2&prefix=J`,
    signedHeaders: 'host;x-amz-content-sha256;x-amz-date',
    canonicalHash: 'df57d21db20da04d7fa30298dd4488ba3a2b47ca3a489c74750e0f1e7df1b9b7',
    signature: '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
  },
]);

const PRESIGN_VECTOR = Object.freeze({
  options: { method: 'GET', url: `${ORIGIN}/test.txt`, expiresIn: 86400 },
  canonicalQuery: 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host',
  canonicalHash: '3bfa292879f6447bbcda7001decf97f4a54dc650c8942174ae0a9121cf58ad04',
  signature: 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
});

// Derived apart from the module: a signature equals the one of a canonical request of this hash only when the canonical
// request of the module hashes to it as well.
function signCanonicalHash(canonicalHash) {
  const key = SCOPE.split('/').reduce((secret, part) => hmac(part, secret, { encoding: 'buffer' }), `AWS4${SECRET}`);

  return hmac([ALGORITHM, AMZ_DATE, SCOPE, canonicalHash].join('\n'), key);
}

function readAuthorization(headers) {
  const match = AUTHORIZATION_REGEXP.exec(headers.authorization);

  assert.ok(match, headers.authorization);

  return match.groups;
}

function sign(options = {}) {
  return signRequest({
    ...SIGNING,
    method: 'GET',
    url: `${HOST_URL}/key.png`,
    payloadHash: EMPTY_PAYLOAD_HASH,
    ...options,
  });
}

function signatureOf(options) {
  return readAuthorization(sign(options).headers).signature;
}

function presign(options = {}) {
  return presignUrl({
    ...SIGNING,
    method: 'GET',
    url: `${HOST_URL}/key.png`,
    expiresIn: 60,
    ...options,
  });
}

function assertRefused(call, message) {
  assert.throws(call, (error) => {
    assert.equal(error.name, 'TypeError');
    assert.match(error.message, message);
    assert.equal(error.message.includes(SECRET), false, error.message);

    return true;
  });
}

describe('signRequest: the examples of AWS', () => {
  test('hashes the body of the PUT example as AWS does', () => {
    assert.equal(sha256(PUT_PAYLOAD), PUT_PAYLOAD_HASH);
    assert.equal(sha256(''), EMPTY_PAYLOAD_HASH);
  });

  REQUEST_VECTORS.forEach((vector) => {
    test(`signs ${vector.title}`, () => {
      const { url, headers } = signRequest({ ...SIGNING, ...vector.options });
      const authorization = readAuthorization(headers);

      assert.equal(url, vector.url);
      assert.equal(headers['x-amz-date'], AMZ_DATE);
      assert.equal(headers['x-amz-content-sha256'], vector.options.payloadHash);
      assert.equal(signCanonicalHash(vector.canonicalHash), vector.signature);
      assert.equal(authorization.signature, vector.signature);
      assert.equal(
        headers.authorization,
        `${ALGORITHM} Credential=AKIAIOSFODNN7EXAMPLE/${SCOPE}, SignedHeaders=${vector.signedHeaders}, Signature=${vector.signature}`,
      );
    });
  });
});

describe('signRequest', () => {
  test('gives the headers of the caller under lower-case names with their values as given, the date, the payload hash and the authorization, and no host', () => {
    const { headers } = sign({ headers: { 'Content-Type': 'image/png', 'Cache-Control': ' public,  max-age=60 ' } });

    assert.deepEqual(Object.keys(headers), ['content-type', 'cache-control', 'x-amz-date', 'x-amz-content-sha256', 'authorization']);
    assert.equal(headers['content-type'], 'image/png');
    assert.equal(headers['cache-control'], ' public,  max-age=60 ');
    assert.equal(readAuthorization(headers).signedHeaders, 'cache-control;content-type;host;x-amz-content-sha256;x-amz-date');
  });

  test('leaves the headers it is given as they are', () => {
    const headers = { 'Content-Type': 'image/png' };

    sign({ headers });

    assert.deepEqual(headers, { 'Content-Type': 'image/png' });
  });

  test('signs a value trimmed, each run of whitespace in it as one space, and the headers in any order alike', () => {
    const plain = signatureOf({ headers: { 'x-amz-meta-note': 'a b c', 'content-type': 'image/png' } });

    assert.equal(signatureOf({ headers: { 'Content-Type': 'image/png', 'X-Amz-Meta-Note': ' \t a   b \t c  ' } }), plain);
    assert.notEqual(signatureOf({ headers: { 'x-amz-meta-note': 'abc', 'content-type': 'image/png' } }), plain);
    assert.notEqual(signatureOf({ headers: { 'x-amz-meta-note': 'a b c', 'content-type': 'image/webp' } }), plain);
  });

  test('writes the query into the address as it signs it: each key and value strictly encoded, a space as %20', () => {
    const { url } = sign({ url: `${HOST_URL}/`, query: { 'a b': "c!'()*~", ключ: 'значення/+=' } });

    assert.equal(url, `${HOST_URL}/?%D0%BA%D0%BB%D1%8E%D1%87=%D0%B7%D0%BD%D0%B0%D1%87%D0%B5%D0%BD%D0%BD%D1%8F%2F%2B%3D&a%20b=c%21%27%28%29%2A~`);
  });

  test('sorts the query by the encoded key in code units, a shorter key first, whatever order it is given in', () => {
    const { url } = sign({
      url: `${HOST_URL}/`,
      query: {
        'a~': '1',
        aé: '2',
        b: '1',
        a: '2',
        B: '3',
        'a-': '4',
      },
    });

    assert.equal(url, `${HOST_URL}/?B=3&a=2&a%C3%A9=2&a-=4&a~=1&b=1`);
  });

  test('sorts two keys that encode alike by their values: a lone surrogate is written as U+FFFD', () => {
    const query = Object.fromEntries([[LONE_SURROGATE, 'b'], [REPLACEMENT_CHARACTER, 'a']]);

    assert.equal(sign({ url: `${HOST_URL}/`, query }).url, `${HOST_URL}/?%EF%BF%BD=a&%EF%BF%BD=b`);
  });

  test('writes "key=" for an empty value and no "?" for an empty query', () => {
    assert.equal(sign({ url: `${HOST_URL}/`, query: { uploads: '', 'list-type': '2' } }).url, `${HOST_URL}/?list-type=2&uploads=`);
    assert.equal(sign({ url: `${HOST_URL}/key.png`, query: {} }).url, `${HOST_URL}/key.png`);
    assert.equal(sign({ url: HOST_URL }).url, `${HOST_URL}/`);
  });

  test('encodes each segment of the path once and strictly, "/" between them kept, and sends the path it signed', () => {
    const raw = sign({ url: `${HOST_URL}/a b/c$d/e!'()*~/ф.png` });
    const encoded = sign({ url: `${HOST_URL}/a%20b/c%24d/e%21%27%28%29%2a%7E/%D1%84.png` });

    assert.equal(raw.url, `${HOST_URL}/a%20b/c%24d/e%21%27%28%29%2A~/%D1%84.png`);
    assert.equal(encoded.url, raw.url);
    assert.equal(encoded.headers.authorization, raw.headers.authorization);
  });

  test('reads a "+" of the path as a plus, not as a space, and sends it escaped', () => {
    assert.equal(sign({ url: `${HOST_URL}/bucket/b+c` }).url, `${HOST_URL}/bucket/b%2Bc`);
    assert.equal(sign({ url: `${HOST_URL}/bucket/b%2Bc` }).url, `${HOST_URL}/bucket/b%2Bc`);
    assert.notEqual(signatureOf({ url: `${HOST_URL}/bucket/b+c` }), signatureOf({ url: `${HOST_URL}/bucket/b c` }));
  });

  test('signs the host of the address with its port, a default one left out as fetch() leaves it', () => {
    const local = signatureOf({ url: 'http://127.0.0.1:9000/bucket/key.png' });

    assert.notEqual(signatureOf({ url: 'http://127.0.0.1:9001/bucket/key.png' }), local);
    assert.equal(signatureOf({ url: 'http://127.0.0.1:80/bucket/key.png' }), signatureOf({ url: 'http://127.0.0.1/bucket/key.png' }));
    assert.equal(signatureOf({ url: `${HOST_URL}:443/key.png` }), signatureOf({ url: `${HOST_URL}/key.png` }));
  });

  test('takes a URL object as well as a text', () => {
    assert.deepEqual(sign({ url: new URL(`${HOST_URL}/key.png`) }), sign({ url: `${HOST_URL}/key.png` }));
  });

  test('takes an unsigned payload', () => {
    const { headers } = sign({ method: 'PUT', payloadHash: UNSIGNED_PAYLOAD });

    assert.equal(UNSIGNED_PAYLOAD, 'UNSIGNED-PAYLOAD');
    assert.equal(headers['x-amz-content-sha256'], UNSIGNED_PAYLOAD);
    assert.notEqual(readAuthorization(headers).signature, signatureOf({ method: 'PUT' }));
  });

  test('signs at the second in UTC: the milliseconds are dropped, and the scope is the day of the date in UTC', () => {
    const late = sign({ date: new Date('2013-05-24T23:59:59.999+00:00') });

    assert.equal(signatureOf({ date: new Date('2013-05-24T00:00:00.999Z') }), signatureOf());
    assert.equal(late.headers['x-amz-date'], '20130524T235959Z');
    assert.equal(readAuthorization(late.headers).credential, `AKIAIOSFODNN7EXAMPLE/${SCOPE}`);
    assert.equal(sign({ date: new Date('2013-05-25T01:00:00+02:00') }).headers['x-amz-date'], '20130524T230000Z');
  });

  test('gives another signature for another method, path, query, payload, secret, region, service or date', () => {
    const signatures = [
      signatureOf(),
      signatureOf({ method: 'HEAD' }),
      signatureOf({ url: `${HOST_URL}/other.png` }),
      signatureOf({ query: { versionId: '1' } }),
      signatureOf({ payloadHash: PUT_PAYLOAD_HASH }),
      signatureOf({ credentials: { ...CREDENTIALS, secretAccessKey: `${SECRET}x` } }),
      signatureOf({ region: 'eu-central-1' }),
      signatureOf({ service: 'execute-api' }),
      signatureOf({ date: new Date('2013-05-24T00:00:01Z') }),
    ];

    assert.equal(new Set(signatures).size, signatures.length);
  });

  test('names the key id in the credential only: the signature is made with the secret', () => {
    const other = sign({ credentials: { ...CREDENTIALS, accessKeyId: 'AKIAIOSFODNN7EXAMPLF' } });

    assert.equal(readAuthorization(other.headers).credential, `AKIAIOSFODNN7EXAMPLF/${SCOPE}`);
    assert.equal(readAuthorization(other.headers).signature, signatureOf());
  });
});

describe('presignUrl', () => {
  test('presigns the GET of the example of AWS: its query, then the signature', () => {
    const url = presignUrl({ ...SIGNING, ...PRESIGN_VECTOR.options });

    assert.equal(signCanonicalHash(PRESIGN_VECTOR.canonicalHash), PRESIGN_VECTOR.signature);
    assert.equal(url, `${ORIGIN}/test.txt?${PRESIGN_VECTOR.canonicalQuery}&X-Amz-Signature=${PRESIGN_VECTOR.signature}`);
  });

  test('sorts a query of the caller in among its own parameters, strictly encoded, and puts the signature last', () => {
    const url = new URL(presign({ url: `${HOST_URL}/key.pdf`, query: { 'response-content-disposition': 'attachment; filename="a b.pdf"' } }));

    assert.deepEqual([...url.searchParams.keys()], [
      'X-Amz-Algorithm',
      'X-Amz-Credential',
      'X-Amz-Date',
      'X-Amz-Expires',
      'X-Amz-SignedHeaders',
      'response-content-disposition',
      'X-Amz-Signature',
    ]);
    assert.equal(url.search.includes('response-content-disposition=attachment%3B%20filename%3D%22a%20b.pdf%22&'), true, url.search);
    assert.equal(url.searchParams.get('response-content-disposition'), 'attachment; filename="a b.pdf"');
  });

  test('takes from one second to seven days, the most SigV4 allows', () => {
    assert.equal(PRESIGN_EXPIRES_MAX_SECONDS, SEVEN_DAYS_SECONDS);
    assert.equal(new URL(presign({ expiresIn: 1 })).searchParams.get('X-Amz-Expires'), '1');
    assert.equal(new URL(presign({ expiresIn: PRESIGN_EXPIRES_MAX_SECONDS })).searchParams.get('X-Amz-Expires'), String(SEVEN_DAYS_SECONDS));
  });

  test('gives one address for the same input, and another for another method, life, date or path', () => {
    const addresses = [
      presign(),
      presign({ method: 'PUT' }),
      presign({ expiresIn: 61 }),
      presign({ date: new Date('2013-05-24T00:00:01Z') }),
      presign({ url: `${HOST_URL}/other.png` }),
    ];

    assert.equal(presign(), addresses[0]);
    assert.equal(new Set(addresses.map((address) => new URL(address).searchParams.get('X-Amz-Signature'))).size, addresses.length);
  });

  test('encodes the path as signRequest does and takes a URL object as well', () => {
    const url = presign({ url: new URL(`${HOST_URL}/a b/c$d.png`) });

    assert.equal(url.startsWith(`${HOST_URL}/a%20b/c%24d.png?`), true, url);
    assert.equal(presign({ url: `${HOST_URL}/a b/c$d.png` }), url);
  });
});

describe('signRequest and presignUrl: what they refuse', () => {
  const CALLS = Object.freeze({
    signRequest: sign,
    presignUrl: presign,
  });

  function eachCall(check) {
    Object.entries(CALLS).forEach(([name, call]) => check(call, name));
  }

  test('a method that is not in upper case', () => {
    eachCall((call) => {
      [undefined, null, '', 'get', 'Get', 'GET ', 'M-SEARCH', 1].forEach((method) => {
        assertRefused(() => call({ method }), /requires method in upper case/);
      });
    });
  });

  test('an address that is not http or https, holds credentials, a query or a fragment, or escapes no UTF-8 in its path', () => {
    eachCall((call) => {
      [undefined, '', 'bucket.example.test/key.png', 'ftp://bucket.example.test/key.png', 'http://user:pass@bucket.example.test/key.png', 42, {}].forEach((url) => {
        assertRefused(() => call({ url }), /requires url to be an http or https URL without credentials/);
      });
      [`${HOST_URL}/key.png?versionId=1`, `${HOST_URL}/key.png#part`, new URL(`${HOST_URL}/key.png?x`)].forEach((url) => {
        assertRefused(() => call({ url }), /requires url without a query or a fragment/);
      });
      [`${HOST_URL}/%zz`, `${HOST_URL}/a/%E0%A4%A`, `${HOST_URL}/%C3`].forEach((url) => {
        assertRefused(() => call({ url }), /requires the path of url to hold escapes of UTF-8 only/);
      });
    });
  });

  test('an escaped "/" in the path, in either case: S3 reads it as a separator, and the signature would not match', () => {
    eachCall((call) => {
      [`${HOST_URL}/bucket/a%2Fb`, `${HOST_URL}/bucket/a%2fb+c`, `${HOST_URL}/%2F`, new URL(`${HOST_URL}/bucket/a%2Fb.png`)].forEach((url) => {
        assertRefused(() => call({ url }), /requires the path of url without an escaped "\/": S3 reads it as a separator$/);
      });
    });
  });

  test('a query that is not a plain object of strings, or that holds a parameter of the signature in any case', () => {
    eachCall((call) => {
      [null, 'a=1', ['a'], new Map([['a', '1']]), { a: 1 }, { a: null }, { a: true }, { a: ['1'] }, { a: undefined }].forEach((query) => {
        assertRefused(() => call({ query }), /requires query to be a plain object of strings/);
      });
      ['X-Amz-Signature', 'x-amz-date', 'X-AMZ-CREDENTIAL', 'X-Amz-Expires', 'X-Amz-Algorithm', 'X-Amz-SignedHeaders'].forEach((key) => {
        assertRefused(() => call({ query: { [key]: 'x' } }), /requires a query without the X-Amz-\* parameters/);
      });
    });
  });

  test('credentials without a key id of printable ASCII without spaces or "/", or without a secret', () => {
    const refused = [
      undefined,
      null,
      {},
      'AKIAIOSFODNN7EXAMPLE',
      { accessKeyId: '', secretAccessKey: SECRET },
      { accessKeyId: 'AKIA/EXAMPLE', secretAccessKey: SECRET },
      { accessKeyId: 'AKIA EXAMPLE', secretAccessKey: SECRET },
      { accessKeyId: 'КЛЮЧ', secretAccessKey: SECRET },
      { accessKeyId: 1, secretAccessKey: SECRET },
      { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: '' },
      { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: Buffer.from(SECRET) },
    ];

    eachCall((call) => {
      refused.forEach((credentials) => {
        assertRefused(() => call({ credentials }), /requires credentials with an accessKeyId of printable ASCII without spaces or "\/" and a non-empty secretAccessKey/);
      });
    });
  });

  test('a region or a service that is not printable ASCII without spaces or "/"', () => {
    eachCall((call) => {
      [undefined, '', 'us/east-1', 'us east-1', 1].forEach((region) => {
        assertRefused(() => call({ region }), /requires region and service of printable ASCII/);
      });
      [undefined, '', 's3/x', 's 3'].forEach((service) => {
        assertRefused(() => call({ service }), /requires region and service of printable ASCII/);
      });
    });
  });

  test('a date that is not a valid Date within the years 0 to 9999', () => {
    eachCall((call) => {
      [undefined, null, '2013-05-24T00:00:00Z', DATE.getTime(), new Date(Number.NaN), new Date('+010000-01-01T00:00:00Z'), new Date('-000001-01-01T00:00:00Z')].forEach((date) => {
        assertRefused(() => call({ date }), /requires date to be a valid Date within the years 0 to 9999/);
      });
    });
    assert.equal(sign({ date: new Date('0000-01-01T00:00:00Z') }).headers['x-amz-date'], '00000101T000000Z');
  });

  test('signRequest: headers that are not a plain object of strings under header names', () => {
    [null, 'range: bytes=0-9', [['range', 'bytes=0-9']], new Headers({ range: 'bytes=0-9' }), { range: 9 }, { range: undefined }, { 'bad name': 'x' }, { '': 'x' }, { 'ім-я': 'x' }].forEach((headers) => {
      assertRefused(() => sign({ headers }), /requires headers to be a plain object of strings under header names/);
    });
  });

  test('signRequest: a header it writes itself, in any case: the host, the authorization, the date and the payload hash', () => {
    ['Host', 'authorization', 'X-Amz-Date', 'X-AMZ-CONTENT-SHA256'].forEach((name) => {
      assertRefused(() => sign({ headers: { [name]: 'x' } }), /requires headers without host, authorization, x-amz-date, x-amz-content-sha256/);
    });
  });

  test('signRequest: a payload hash that is not 64 lower-case hex digits or UNSIGNED-PAYLOAD', () => {
    [undefined, null, '', EMPTY_PAYLOAD_HASH.toUpperCase(), EMPTY_PAYLOAD_HASH.slice(1), `${EMPTY_PAYLOAD_HASH}0`, 'z'.repeat(64), 'unsigned-payload', sha256('', 'buffer')].forEach((payloadHash) => {
      assertRefused(() => sign({ payloadHash }), /requires payloadHash to be the SHA-256 of the body in lower-case hex, or "UNSIGNED-PAYLOAD"/);
    });
  });

  test('presignUrl: a life that is not whole seconds from 1 to 604800', () => {
    [undefined, null, 0, -1, 1.5, '60', SEVEN_DAYS_SECONDS + 1, Number.NaN, Number.POSITIVE_INFINITY].forEach((expiresIn) => {
      assertRefused(() => presign({ expiresIn }), /requires expiresIn to be whole seconds from 1 to 604800/);
    });
  });

  test('no options at all, with the first thing missing named', () => {
    assertRefused(() => signRequest(), /^signRequest\(\{ method, url, query, headers, payloadHash, credentials, region, service, date \}\) requires method/);
    assertRefused(() => presignUrl(), /^presignUrl\(\{ method, url, query, credentials, region, service, date, expiresIn \}\) requires method/);
  });
});

describe('isCredentialScopePart', () => {
  test('takes printable ASCII without a space or "/": the access key ids of AWS, R2, MinIO and Garage, a region, a service', () => {
    ['AKIAIOSFODNN7EXAMPLE', 'fedcba9876543210fedcba9876543210', 'minioadmin', 'GK31c2f218a2e44f485b94239e', 'key+id=1~!', 'us-east-1', 's3', '!', '~'].forEach((value) => {
      assert.equal(isCredentialScopePart(value), true, value);
    });
  });

  test('refuses "/", which divides the scope, a space, a control character, a character outside ASCII, an empty text and what is not a string', () => {
    [
      '',
      '/',
      'AKIA/EXAMPLE',
      'AKIA EXAMPLE',
      ' AKIAIOSFODNN7EXAMPLE',
      'AKIAIOSFODNN7EXAMPLE ',
      `AKIA${TAB}EXAMPLE`,
      `AKIAIOSFODNN7EXAMPLE${LINE_FEED}`,
      `AKIA${DEL}EXAMPLE`,
      'ключ',
      undefined,
      null,
      42,
      ['minioadmin'],
      { toString: () => 'minioadmin' },
    ].forEach((value) => {
      assert.equal(isCredentialScopePart(value), false, String(JSON.stringify(value)));
    });
  });
});

describe('isS3Endpoint', () => {
  test('takes a base URL whose path the signer takes: the endpoints of AWS, R2 and MinIO, and a path with escapes of UTF-8', () => {
    [
      'https://s3.eu-central-1.amazonaws.com',
      'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      'http://127.0.0.1:9000',
      'https://storage.example.com/s3',
      'https://storage.example.com/s3%20files/%D1%84',
    ].forEach((value) => assert.equal(isS3Endpoint(value), true, value));
  });

  test('refuses an escaped "/" in either case and an escape that is not of UTF-8, which the signer refuses at every call', () => {
    ['https://s3.test/a%2Fb', 'https://s3.test/a%2fb', 'https://s3.test/%E0', 'https://s3.test/%zz'].forEach((value) => {
      assert.equal(isS3Endpoint(value), false, value);
      assert.throws(() => presignUrl({
        ...SIGNING,
        method: 'GET',
        url: `${value}/bucket/key.png`,
        expiresIn: 1,
      }), { name: 'TypeError' }, value);
    });
  });

  test('refuses what isBaseUrl refuses and what is not a string', () => {
    [
      'https://s3.test/',
      'https://s3.test?',
      'https://s3.test#',
      'https://s3.test/ ',
      `https://s3.test/${LINE_FEED}`,
      'https://user:pass@s3.test',
      'ftp://s3.test',
      '',
      undefined,
      null,
      42,
      new URL('https://s3.test'),
    ].forEach((value) => assert.equal(isS3Endpoint(value), false, String(value)));
  });
});
