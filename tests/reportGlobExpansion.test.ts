import { expect, test } from 'vitest';
import { expandBraces, globToRegExp } from '../src/pathGlobs';

test('report globs preserve nested alternatives and directory boundaries', () => {
  const patterns = expandBraces('./{unit,{api,web}/results}/**/run-?.{xml,json}');
  expect(patterns).toHaveLength(6);
  const globs = patterns.map(globToRegExp);
  const matches = (path: string) => globs.some((glob) => glob.test(path));

  for (const root of ['unit', 'api/results', 'web/results']) {
    expect(matches(root + '/run-1.xml')).toBe(true);
    expect(matches(root + '/linux/shard/run-a.json')).toBe(true);
  }
  expect(matches('api/run-1.xml')).toBe(false);
  expect(matches('unit/run-12.xml')).toBe(false);
  expect(matches('web/results/run-1Xjson')).toBe(false);
  expect(matches('unit/run-1.xml.bak')).toBe(false);
});

