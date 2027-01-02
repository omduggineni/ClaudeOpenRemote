// The folders packages are installed from (`plugins-cli.mjs install <id>`): `store/` next to `bridge/`, and CR_STORE_DIR. A folder per package, named by
// its id, holding plugin.json + files. (A package can also be installed from any folder: `install --dir <path>`.)
import path from 'node:path';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
export const storeDirs = () => [path.join(BRIDGE_DIR, '..', 'store'), ...(process.env.CR_STORE_DIR ? [process.env.CR_STORE_DIR] : [])];
