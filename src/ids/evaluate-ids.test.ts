import { describe, it, expect } from 'vitest';
import { evaluateSpec } from './evaluate-ids.js';
import { facetAnchorSql, facetToSql, UnsupportedFacetError } from './facet-sql.js';
import type { IdsSpecification } from './types.js';


// ---------------------------------------------------------------------------
// An error is not a verdict (ADR 0002)
// ---------------------------------------------------------------------------

describe('a specification that cannot be evaluated', () => {
  const unsupportedSpec = (
    cardinality: 'required' | 'optional' | 'prohibited',
  ): IdsSpecification => ({
    id: 's1',
    name: 'uses a facet from the future',
    cardinality,
    applicability: [{ kind: 'unsupported', element: 'teleport' }],
    requirements: [],
  });

  // The regression that matters: before this, an unsupported facet never matched, nothing was
  // applicable, and an optional or prohibited specification called that a pass.
  it.each(['required', 'optional', 'prohibited'] as const)(
    'reports an error rather than a verdict, whatever its cardinality (%s)',
    async (cardinality) => {
      const r = await evaluateSpec(unsupportedSpec(cardinality), []);
      expect(r.error).toContain('does not support');
      expect(r.error).toContain('"teleport"');
      expect(r.cardinalitySatisfied).toBe(false);
      expect(r.applicable).toEqual([]);
      expect(r.passed).toEqual([]);
      expect(r.failed).toEqual([]);
    },
  );

  it('refuses to build SQL for an unsupported facet instead of inventing a predicate', () => {
    expect(() => facetToSql({ kind: 'unsupported', element: 'teleport' })).toThrow(
      UnsupportedFacetError,
    );
    expect(() => facetAnchorSql({ kind: 'unsupported', element: 'teleport' })).toThrow(
      UnsupportedFacetError,
    );
  });
});
