import { describe, expect, it } from 'vitest';
import { parseJestOrVitestJson } from '../src/testReportParser';

describe('JSON byte order marks', () => {
  it('reads a pretty-printed report with a leading BOM', () => {
    const report = {
      testResults: [{ name: 'cart', assertionResults: [{ title: 'refund', status: 'passed' }] }],
    };
    const json = JSON.stringify(report, null, 2);
    const cases = parseJestOrVitestJson('\uFEFF' + json);
    expect(cases).toEqual(parseJestOrVitestJson(json));
    expect(cases[0]?.name).toBe('refund');
  });

  it('still rejects malformed JSON', () => {
    expect(() => parseJestOrVitestJson('\uFEFF{')).toThrow();
  });
});
