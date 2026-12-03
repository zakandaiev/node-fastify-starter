import { createStorage } from '#core/storage/index.js';
import { createUploadSection, removeTestUploads } from '#root/tests/helper/multipart.js';
import { describeStorageContract } from '#root/tests/helper/storage-contract.js';
import { mkdir, writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import { after } from 'node:test';

const BASE_URL = 'https://app.test';

after(() => removeTestUploads());

function openLocalStore() {
  const section = createUploadSection().storage;
  const storage = createStorage(section, { baseUrl: BASE_URL });

  async function placeForeign(name) {
    const filePath = nodePath.join(section.root, name);

    await mkdir(nodePath.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'foreign');
  }

  return { storage, placeForeign };
}

describeStorageContract('the local driver', { open: openLocalStore });
