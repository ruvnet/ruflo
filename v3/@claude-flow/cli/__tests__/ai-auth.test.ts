import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

// Exercise the dependency free package under Node, including the real CLI entry points.
// ChatGPT credentials currently require POSIX ownership and file permissions.
test.skipIf(process.platform === 'win32')(
  'ai-auth provider contracts and CLI',
  () => {
    const cwd = fileURLToPath(new URL('../bin/ai-auth/test/', import.meta.url));
    const files = readdirSync(cwd).filter((file) => file.endsWith('.test.js'));
    execFileSync(process.execPath, ['--test', ...files], {
      cwd,
      timeout: 45000,
      stdio: 'inherit',
      env: { PATH: process.env.PATH },
    });
  },
  50000,
);
