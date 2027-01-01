import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { collectUntrackedDiffFiles } from '../src/cli';

it('preserves untracked filenames when Git would quote or trim them', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'guard-paths-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    git('init', '-q');
    git('config', 'core.quotePath', 'true');
    const names = [' café.test.ts', ' leading.test.ts', 'regular.test.ts'];
    for (const name of names) writeFileSync(join(cwd, name), 'export {};\n');
    const files = collectUntrackedDiffFiles(cwd);
    expect(files.map((file) => file.filename).sort()).toEqual(names.sort());
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
