import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** True when node was started with this module. Node resolves symlinks in import.meta.url but not in argv[1]. */
export const isMain = (url) => Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url);
