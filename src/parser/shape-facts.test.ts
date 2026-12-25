import { describe, expect, it } from 'vitest';
import { ShapeMeter } from './shape-facts.js';

const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const at = (x: number, y: number, z: number): number[] => [...I.slice(0, 12), x, y, z, 1];

/** A closed box, faces turned outwards, as web-ifc lays its vertices out. */
function box(x: number, y: number, z: number): { verts: number[]; index: number[] } {
  const verts: number[] = [];
  for (let i = 0; i < 8; i++) verts.push(i & 1 ? x : 0, i & 2 ? y : 0, i & 4 ? z : 0, 0, 0, 0);
  const quad = (a: number, b: number, c: number, d: number): number[] => [a, b, c, a, c, d];
  return {
    verts,
    index: [...quad(0, 2, 3, 1), ...quad(4, 5, 7, 6), ...quad(0, 4, 6, 2), ...quad(1, 3, 7, 5), ...quad(0, 1, 5, 4), ...quad(2, 6, 7, 3)],
  };
}
const measure = (...parts: [ReturnType<typeof box>, number[]][]) => {
  const m = new ShapeMeter();
  for (const [b, t] of parts) m.addPart(b.verts, b.index, t);
  return m.facts()!;
};

describe('ShapeMeter', () => {
  const wall = box(5, 3, 0.2);

  it('measures a wall: 5 long, 3 high (Y is up), 0.2 thick', () => {
    const f = measure([wall, I]);
    expect(f.volume).toBeCloseTo(3);
    expect(f.largestSide).toBeCloseTo(15);
    expect(f.largestUpright).toBeCloseTo(15);
    expect(f.topArea).toBeCloseTo(1);
    expect(f.bottomArea).toBeCloseTo(1);
    expect(f.surfaceArea).toBeCloseTo(2 * (15 + 1 + 0.6));
  });

  it('does not add up the layers of one wall, only their volumes', () => {
    const f = measure([wall, I], [wall, at(0, 0, 0.2)]);
    expect(f.volume).toBeCloseTo(6);
    expect(f.largestUpright).toBeCloseTo(15);
    expect(f.topArea).toBeCloseTo(1);
  });

  it('does add up two parts whose sides are one plane', () => {
    expect(measure([wall, I], [wall, at(5, 0, 0)]).largestUpright).toBeCloseTo(30);
  });

  it('is right hundreds of kilometres from the origin', () => {
    const f = measure([wall, at(512345.678, 88, -4412345.12)]);
    expect(f.volume).toBeCloseTo(3, 5);
    expect(f.largestUpright).toBeCloseTo(15, 5);
  });

  it('is right for a slanted element, whichever bucket its faces round into', () => {
    for (let deg = 0; deg < 90; deg += 7) {
      const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
      const f = measure([wall, [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]]);
      expect(f.largestSide).toBeCloseTo(15);
      expect(f.volume).toBeCloseTo(3);
    }
  });

  it('keeps top and bottom apart in a mirrored placement', () => {
    const wedge = { verts: [0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0], index: [0, 1, 2, 0, 3, 1, 0, 2, 3, 1, 3, 2] };
    const plain = measure([wedge, I]);
    const mirrored = measure([wedge, [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]]);
    expect(mirrored.volume).toBeCloseTo(plain.volume!);
    expect(mirrored.topArea).toBeCloseTo(plain.topArea);
    expect(mirrored.bottomArea).toBeCloseTo(plain.bottomArea);
  });

  it('gives no volume for an open mesh, and nothing at all for no faces', () => {
    const open = { ...wall, index: wall.index.slice(6) };
    expect(measure([open, I]).volume).toBeNull();
    expect(measure([open, I]).largestUpright).toBeCloseTo(15);
    expect(new ShapeMeter().facts()).toBeNull();
  });
});
