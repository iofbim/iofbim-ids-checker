/**
 * Plain facts about an element's 3D shape, taken while the parser walks its mesh anyway.
 *
 * They are measurements, not quantities: which of them stands for "the area of a wall" is
 * the application's decision. Everything is in metres, and up is Y (the frame web-ifc
 * meshes in). Openings are already cut out of the mesh, so every fact is a net one.
 */
export interface ShapeFacts {
  /** m³, the sum of the parts. Null when a part is not closed: its volume means nothing. */
  volume: number | null;
  /** m², every face of every part, inner ones between layers included. */
  surfaceArea: number;
  /** m², the largest side lying in one plane, whichever way it faces. */
  largestSide: number;
  /** m², the largest upright one. */
  largestUpright: number;
  /** m², seen from above: faces turned up, of the part where that is largest. */
  topArea: number;
  /** m², seen from below. */
  bottomArea: number;
}

/** Faces within about 0.5 degrees and 2 mm of each other are one side. */
const SAME_DIRECTION = 0.99996;
const SAME_PLANE = 0.002;
/** A face counts as upright, up or down within about 5 degrees (sin, cos). */
const UPRIGHT = 0.087;
/** How far from closed a part may be, as a share of its surface. */
const OPEN = 1e-3;

interface Plane { x: number; y: number; z: number; d: number; area: number }

/**
 * Collects one element. Layers of one element are separate parts and their areas are never
 * added up, except where they lie in the same plane and face the same way.
 */
export class ShapeMeter {
  private origin: [number, number, number] | null = null;
  private volume = 0;
  private closed = true;
  private surface = 0;
  private top = 0;
  private bottom = 0;
  private readonly planes = new Map<number, Plane>();

  /** `verts` is web-ifc's [x,y,z,nx,ny,nz]…, `m` its column-major placement. */
  addPart(verts: ArrayLike<number>, index: ArrayLike<number>, m: ArrayLike<number>): void {
    const n = Math.floor(verts.length / 6);
    if (n === 0 || index.length < 3) return;
    // Relative to the element's first vertex: coordinates can be hundreds of kilometres.
    const o = this.origin ??= [
      m[0]! * verts[0]! + m[4]! * verts[1]! + m[8]! * verts[2]! + m[12]!,
      m[1]! * verts[0]! + m[5]! * verts[1]! + m[9]! * verts[2]! + m[13]!,
      m[2]! * verts[0]! + m[6]! * verts[1]! + m[10]! * verts[2]! + m[14]!,
    ];
    const tx = m[12]! - o[0], ty = m[13]! - o[1], tz = m[14]! - o[2];
    const p = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const x = verts[i * 6]!, y = verts[i * 6 + 1]!, z = verts[i * 6 + 2]!;
      p[i * 3] = m[0]! * x + m[4]! * y + m[8]! * z + tx;
      p[i * 3 + 1] = m[1]! * x + m[5]! * y + m[9]! * z + ty;
      p[i * 3 + 2] = m[2]! * x + m[6]! * y + m[10]! * z + tz;
    }

    let vol = 0, surface = 0, up = 0, down = 0, sx = 0, sy = 0, sz = 0;
    for (let t = 0; t + 2 < index.length; t += 3) {
      const a = index[t]! * 3, b = index[t + 1]! * 3, c = index[t + 2]! * 3;
      const ax = p[a]!, ay = p[a + 1]!, az = p[a + 2]!;
      const ux = p[b]! - ax, uy = p[b + 1]! - ay, uz = p[b + 2]! - az;
      const vx = p[c]! - ax, vy = p[c + 1]! - ay, vz = p[c + 2]! - az;
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      const len = Math.hypot(cx, cy, cz);
      if (!(len > 1e-12)) continue;
      const area = len / 2;
      surface += area;
      sx += cx / 2; sy += cy / 2; sz += cz / 2;
      vol += (ax * cx + ay * cy + az * cz) / 6;
      const nx = cx / len, ny = cy / len, nz = cz / len;
      if (ny > UPRIGHT) up += cy / 2; else if (ny < -UPRIGHT) down -= cy / 2;
      this.addFace(nx, ny, nz, nx * ax + ny * ay + nz * az, area);
    }
    this.surface += surface;
    this.volume += Math.abs(vol);
    if (surface > 0 && Math.hypot(sx, sy, sz) > OPEN * surface) this.closed = false;
    // A mirrored placement turns the mesh inside out, and its floor with it.
    if (vol < 0) [up, down] = [down, up];
    this.top = Math.max(this.top, up);
    this.bottom = Math.max(this.bottom, down);
  }

  private addFace(x: number, y: number, z: number, d: number, area: number): void {
    const q = (v: number): number => Math.round(v * 200) + 200;
    const key = ((q(x) * 401 + q(y)) * 401 + q(z)) * 1e8 + Math.round(d / SAME_PLANE) + 5e7;
    const seen = this.planes.get(key);
    if (seen) seen.area += area;
    else this.planes.set(key, { x, y, z, d, area });
  }

  /** Rounding can split one side over neighbouring buckets, so the largest gather theirs. */
  private largest(of: readonly Plane[]): number {
    let best = 0;
    for (const p of [...of].sort((a, b) => b.area - a.area).slice(0, 4)) {
      let area = 0;
      for (const o of of) {
        if (p.x * o.x + p.y * o.y + p.z * o.z > SAME_DIRECTION && Math.abs(p.d - o.d) < SAME_PLANE) area += o.area;
      }
      best = Math.max(best, area);
    }
    return best;
  }

  facts(): ShapeFacts | null {
    if (!(this.surface > 0)) return null;
    const planes = [...this.planes.values()];
    return {
      volume: this.closed ? this.volume : null,
      surfaceArea: this.surface,
      largestSide: this.largest(planes),
      largestUpright: this.largest(planes.filter(p => Math.abs(p.y) < UPRIGHT)),
      topArea: this.top,
      bottomArea: this.bottom,
    };
  }
}
