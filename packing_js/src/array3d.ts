export class GridU8 {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly data: Uint8Array;

  constructor(nx: number, ny: number, nz: number, fill = 0) {
    this.nx = nx;
    this.ny = ny;
    this.nz = nz;
    this.data = new Uint8Array(nx * ny * nz);
    if (fill) this.data.fill(fill);
  }

  idx(x: number, y: number, z: number): number {
    return x + this.nx * (y + this.ny * z);
  }

  get(x: number, y: number, z: number): number {
    return this.data[x + this.nx * (y + this.ny * z)];
  }

  set(x: number, y: number, z: number, v: number): void {
    this.data[x + this.nx * (y + this.ny * z)] = v;
  }

  clone(): GridU8 {
    const g = new GridU8(this.nx, this.ny, this.nz);
    g.data.set(this.data);
    return g;
  }
}

export class GridF32 {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly data: Float32Array;

  constructor(nx: number, ny: number, nz: number, fill = 0) {
    this.nx = nx;
    this.ny = ny;
    this.nz = nz;
    this.data = new Float32Array(nx * ny * nz);
    if (fill) this.data.fill(fill);
  }

  idx(x: number, y: number, z: number): number {
    return x + this.nx * (y + this.ny * z);
  }

  get(x: number, y: number, z: number): number {
    return this.data[x + this.nx * (y + this.ny * z)];
  }

  set(x: number, y: number, z: number, v: number): void {
    this.data[x + this.nx * (y + this.ny * z)] = v;
  }
}

export type Vec3i = [number, number, number];

export interface Solid {
  offset: Vec3i;
  vox: GridU8;
}

export interface Occupancy {
  offset: Vec3i;
  dx: number;
  vox: GridU8;
}

export function cropOccupancy(occ: Occupancy, lo: Vec3i, hi: Vec3i, outsideFill = 1): GridU8 {
  const nx = Math.max(0, hi[0] - lo[0]);
  const ny = Math.max(0, hi[1] - lo[1]);
  const nz = Math.max(0, hi[2] - lo[2]);
  const out = new GridU8(nx, ny, nz, outsideFill);
  const g = occ.vox;
  const xStart = Math.max(0, occ.offset[0] - lo[0]);
  const xEnd = Math.min(nx, occ.offset[0] + g.nx - lo[0]);
  const yStart = Math.max(0, occ.offset[1] - lo[1]);
  const yEnd = Math.min(ny, occ.offset[1] + g.ny - lo[1]);
  const zStart = Math.max(0, occ.offset[2] - lo[2]);
  const zEnd = Math.min(nz, occ.offset[2] + g.nz - lo[2]);

  for (let z = zStart; z < zEnd; z++) {
    const gz = lo[2] + z - occ.offset[2];
    for (let y = yStart; y < yEnd; y++) {
      const gy = lo[1] + y - occ.offset[1];
      let dst = out.idx(xStart, y, z);
      let src = g.idx(lo[0] + xStart - occ.offset[0], gy, gz);
      for (let x = xStart; x < xEnd; x++) out.data[dst++] = g.data[src++];
    }
  }
  return out;
}

export function stampOccupancy(occ: Occupancy, s: Solid, shift: Vec3i = [0, 0, 0]): void {
  const g = occ.vox;
  const f = s.vox;
  const ox = s.offset[0] + shift[0] - occ.offset[0];
  const oy = s.offset[1] + shift[1] - occ.offset[1];
  const oz = s.offset[2] + shift[2] - occ.offset[2];
  for (let z = 0; z < f.nz; z++) {
    const gz = oz + z;
    if (gz < 0 || gz >= g.nz) continue;
    for (let y = 0; y < f.ny; y++) {
      const gy = oy + y;
      if (gy < 0 || gy >= g.ny) continue;
      for (let x = 0; x < f.nx; x++) {
        const gx = ox + x;
        if (gx < 0 || gx >= g.nx) continue;
        if (f.get(x, y, z)) g.set(gx, gy, gz, 1);
      }
    }
  }
}
