import { createContext, runInContext } from '#core/context/index.js';
import { fetchUpstream } from '#core/http/index.js';
import { createLogger } from '#core/logger/index.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { argv, stdout } from 'node:process';

const [, , url, length] = argv;

const SERVICE = 'byte-by-byte';
const TIMEOUT = '10s';

const config = createTestConfig({ logger: { level: 'fatal' } });

const { text } = await runInContext(
  createContext({ config, log: createLogger(config.logger) }),
  () => fetchUpstream(url, { service: SERVICE, timeout: TIMEOUT, maxBytes: Number(length) }),
);

stdout.write(String(text.length));
