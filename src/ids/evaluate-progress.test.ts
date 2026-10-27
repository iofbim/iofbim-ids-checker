import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  awaitIngest: async () => {},
  getDb: async () => ({ query: async () => [] }),
}));

const { evaluateDocument } = await import('./evaluate-ids.js');

describe('evaluateDocument progress', () => {
  it('reports each specification before it runs, then completion', async () => {
    const specs = ['A', 'B'].map((name) => ({
      id: name, name, applicability: [], requirements: [], minOccurs: 0, maxOccurs: 'unbounded',
    })) as never[];
    const seen: unknown[] = [];
    await evaluateDocument(specs, [], (p) => seen.push(p));
    expect(seen).toEqual([
      { done: 0, total: 2, current: 'A', percent: 0 },
      { done: 1, total: 2, current: 'B', percent: 50 },
      { done: 2, total: 2, current: '', percent: 100 },
    ]);
  });
});
