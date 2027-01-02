// The directory the ruflo memory CLI resolves `.swarm/memory.db` from, for a
// given scan root (#3097, #5705). ADR_ROOT limits which files are scanned; it is
// not necessarily the project root that owns the memory. Prefer the nearest
// repository/runtime marker, then a package root for projects without Git.
// ADR_DB_ROOT overrides the search.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function projectRoot(scanRoot) {
  if (process.env.ADR_DB_ROOT) return resolve(process.env.ADR_DB_ROOT);
  let dir = resolve(scanRoot);
  let packageRoot;
  while (true) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, '.swarm'))) return dir;
    if (!packageRoot && existsSync(join(dir, 'package.json'))) packageRoot = dir;
    const parent = dirname(dir);
    if (parent === dir) return packageRoot || resolve(scanRoot);
    dir = parent;
  }
}
