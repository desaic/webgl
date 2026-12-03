import * as THREE from "three";
import { GridF32, GridU8, Vec3i } from "./array3d";
import { distanceToSet } from "./edt";
import { wasmDepthField, wasmEnclosedFree } from "./wasm";

export function enclosedFree(blocked: GridU8, radiusCells: number, erode = false): GridU8 {
  const w = wasmEnclosedFree(blocked, radiusCells, erode);
  if (w) return w;
  const { nx, ny, nz } = blocked;
  const pad = Math.ceil(radiusCells) + 1;
  const pnx = nx + 2 * pad;
  const pny = ny + 2 * pad;
  const pnz = nz + 2 * pad;
  const padded = new GridU8(pnx, pny, pnz, 0);
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) padded.set(x + pad, y + pad, z + pad, blocked.get(x, y, z));

  const toBlocked = distanceToSet(padded);
  const notDilated = new GridU8(pnx, pny, pnz, 0);
  for (let i = 0; i < padded.data.length; i++) {
    notDilated.data[i] = toBlocked.data[i] <= radiusCells ? 0 : 1;
  }

  const toOutside = distanceToSet(notDilated);
  const out = new GridU8(nx, ny, nz, 0);
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        if (!blocked.get(x, y, z) && toOutside.get(x + pad, y + pad, z + pad) > radiusCells) {
          out.set(x, y, z, 1);
        }
      }

  if (!erode) return out;
  const eroded = new GridU8(nx, ny, nz, 0);
  for (let z = 1; z + 1 < nz; z++)
    for (let y = 1; y + 1 < ny; y++)
      for (let x = 1; x + 1 < nx; x++) {
        if (
          out.get(x, y, z) &&
          out.get(x - 1, y, z) &&
          out.get(x + 1, y, z) &&
          out.get(x, y - 1, z) &&
          out.get(x, y + 1, z) &&
          out.get(x, y, z - 1) &&
          out.get(x, y, z + 1)
        ) {
          eroded.set(x, y, z, 1);
        }
      }
  return eroded;
}

export class DepthField {
  lo: Vec3i = [0, 0, 0];
  dx = 0.3;
  depth: GridF32 | null = null;

  get empty(): boolean {
    return !this.depth || this.depth.data.length === 0;
  }

  at(p: THREE.Vector3): number {
    if (!this.depth) return 0;
    const g = this.depth;
    const ux = Math.min(Math.max(p.x / this.dx - 0.5 - this.lo[0], 0), g.nx - 1.001);
    const uy = Math.min(Math.max(p.y / this.dx - 0.5 - this.lo[1], 0), g.ny - 1.001);
    const uz = Math.min(Math.max(p.z / this.dx - 0.5 - this.lo[2], 0), g.nz - 1.001);
    const ix = Math.floor(ux), iy = Math.floor(uy), iz = Math.floor(uz);
    const tx = ux - ix, ty = uy - iy, tz = uz - iz;

    let v = 0;
    for (let c = 0; c < 8; c++) {
      const dx = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1;
      const w = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty) * (dz ? tz : 1 - tz);
      v += w * g.get(ix + dx, iy + dy, iz + dz);
    }
    return v;
  }
}

export function makeDepthField(
  bodiesBlocked: GridU8,
  lo: Vec3i,
  dx: number,
  hullCm: number,
  maskOut?: GridU8
): DepthField {
  const f = new DepthField();
  f.lo = lo;
  f.dx = dx;
  const wd = wasmDepthField(bodiesBlocked, hullCm / dx, dx, maskOut);
  if (wd) {
    f.depth = wd;
    return f;
  }
  const pockets = enclosedFree(bodiesBlocked, hullCm / dx, false);
  if (maskOut) {
    const m = maskOut.data;
    const p = pockets.data;
    for (let i = 0; i < p.length && i < m.length; i++) {
      if (m[i]) p[i] = 0;
    }
  }
  const notPockets = new GridU8(bodiesBlocked.nx, bodiesBlocked.ny, bodiesBlocked.nz, 0);
  for (let i = 0; i < notPockets.data.length; i++) notPockets.data[i] = pockets.data[i] ? 0 : 1;
  const toPockets = distanceToSet(pockets);
  const inPockets = distanceToSet(notPockets);
  const out = new GridF32(bodiesBlocked.nx, bodiesBlocked.ny, bodiesBlocked.nz);
  for (let i = 0; i < out.data.length; i++) {
    out.data[i] = (inPockets.data[i] - toPockets.data[i]) * dx;
  }
  f.depth = out;
  return f;
}
