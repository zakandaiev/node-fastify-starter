import { absPath, workPath } from '#config/path.js';
import { stdout } from 'node:process';

stdout.write(JSON.stringify({ root: absPath.root, upload: workPath.upload }));
