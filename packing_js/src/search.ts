import * as THREE from "three";
import { GridU8, Occupancy, Vec3i, cropOccupancy } from "./array3d";
import { distanceToSet } from "./edt";
import { Correlator3D } from "./fft";
import { enclosedFree } from "./shrinkwrap";
import { voxelizeSolid } from "./voxelize";
import { hasWasm, wasmCorrelate3D } from "./wasm";

export interface Orientation {
  R: THREE.Matrix4;
  offset: Vec3i;
  shape: GridU8;
  halo: GridU8;
  shapeCells: number;
  inscribed: number;
  inscribedCell: Vec3i;
  shapeList: Vec3i[];
  haloList: Vec3i[];
}

export interface RigidBody {
  name: string;
  geo: THREE.BufferGeometry;
  maxRadius: number;
  orientations: Orientation[];
}

export interface Candidate {
  gain: number;
  shift: Vec3i;
  body: number;
  orient: number;
}

export interface SearchParams {
  usableCm: number;
  perCell: number;
  nmsCm: number;
  directMax: number;
  maxX: number;
  hullCm: number;
  attract: boolean;
  outsidePenalty: number;
}

export function spreadRotations(n: number, seed = 1): THREE.Matrix4[] {
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const out: THREE.Matrix4[] = [new THREE.Matrix4()];
  const q = new THREE.Quaternion();
  while (out.length < n) {
    const a = rnd(), b = rnd() * Math.PI * 2, c = rnd() * Math.PI * 2;
    const s1 = Math.sqrt(1 - a), s2 = Math.sqrt(a);
    q.set(s1 * Math.sin(b), s1 * Math.cos(b), s2 * Math.sin(c), s2 * Math.cos(c));
    out.push(new THREE.Matrix4().makeRotationFromQuaternion(q));
  }
  return out;
}

export function buildOrientations(
  body: RigidBody,
  rotations: THREE.Matrix4[],
  dx: number,
  haloCm: number,
  closeLayers = 2
): void {
  body.orientations = [];
  const pad = Math.ceil(haloCm / dx) + 1;
  const haloVox = haloCm / dx;
  for (const R of rotations) {
    const s = voxelizeSolid(body.geo, R, dx, closeLayers);
    const { nx: bx, ny: by, nz: bz } = s.vox;
    const offset: Vec3i = [s.offset[0] - pad, s.offset[1] - pad, s.offset[2] - pad];
    const hx = bx + 2 * pad, hy = by + 2 * pad, hz = bz + 2 * pad;
    const shape = new GridU8(hx, hy, hz, 0);
    let shapeCells = 0;
    for (let z = 0; z < bz; z++)
      for (let y = 0; y < by; y++)
        for (let x = 0; x < bx; x++) {
          if (s.vox.get(x, y, z)) {
            shape.set(x + pad, y + pad, z + pad, 1);
            shapeCells++;
          }
        }

    const outside = new GridU8(hx, hy, hz, 0);
    for (let i = 0; i < shape.data.length; i++) outside.data[i] = shape.data[i] ? 0 : 1;
    const depth = distanceToSet(outside);
    let deepest = 0;
    let inscribedCell: Vec3i = [0, 0, 0];
    for (let z = 0; z < hz; z++)
      for (let y = 0; y < hy; y++)
        for (let x = 0; x < hx; x++) {
          const d = depth.get(x, y, z);
          if (d > deepest) {
            deepest = d;
            inscribedCell = [x, y, z];
          }
        }
    const inscribed = deepest - 0.5;

    const dToShape = distanceToSet(shape);
    const halo = new GridU8(hx, hy, hz, 0);
    const shapeList: Vec3i[] = [];
    const haloList: Vec3i[] = [];
    for (let z = 0; z < hz; z++)
      for (let y = 0; y < hy; y++)
        for (let x = 0; x < hx; x++) {
          if (shape.get(x, y, z)) shapeList.push([x, y, z]);
          if (dToShape.get(x, y, z) < haloVox + 0.5) {
            halo.set(x, y, z, 1);
            haloList.push([x, y, z]);
          }
        }

    body.orientations.push({ R, offset, shape, halo, shapeCells, inscribed, inscribedCell, shapeList, haloList });
  }
}

export function searchMargin(bodies: RigidBody[]): number {
  let m = 0;
  for (const b of bodies) {
    for (const o of b.orientations) m = Math.max(m, o.shape.nx, o.shape.ny, o.shape.nz);
  }
  return m;
}

export function searchBox(
  occ: Occupancy,
  bodiesOnly: Occupancy | null,
  bodies: RigidBody[],
  lo: Vec3i,
  hi: Vec3i,
  params: SearchParams
): Candidate[] {
  const margin = searchMargin(bodies);
  const dx = occ.dx;
  const cropLo: Vec3i = [lo[0] - margin, lo[1] - margin, lo[2] - margin];
  const cropHi: Vec3i = [hi[0] + margin, hi[1] + margin, hi[2] + margin];
  const blocked = cropOccupancy(occ, cropLo, cropHi, 1);
  let freeCells = 0;
  for (let i = 0; i < blocked.data.length; i++) if (!blocked.data[i]) freeCells++;
  if (freeCells === 0) return [];

  const clearance = distanceToSet(blocked);
  const attract = params.attract && params.hullCm > 0 && bodiesOnly !== null;
  let pockets: GridU8 | null = null;
  let pocketCells = 0;
  if (params.hullCm > 0 && bodiesOnly) {
    pockets = enclosedFree(cropOccupancy(bodiesOnly, cropLo, cropHi, 0), params.hullCm / dx, false);
    if (attract) {
      for (let i = 0; i < pockets.data.length; i++) {
        if (blocked.data[i]) pockets.data[i] = 0;
        if (pockets.data[i]) pocketCells++;
      }
      if (pocketCells === 0) return [];
    }
  }

  let usable: GridU8 | null = null;
  let deepest = 0;
  if (!attract) {
    usable = new GridU8(blocked.nx, blocked.ny, blocked.nz, 0);
    const need = params.usableCm / dx + 0.5;
    for (let i = 0; i < clearance.data.length; i++) {
      const d = clearance.data[i];
      usable.data[i] = d >= need ? 1 : 0;
      if (d > deepest) deepest = d;
    }
  } else {
    for (let i = 0; i < clearance.data.length; i++) {
      if (clearance.data[i] > deepest) deepest = clearance.data[i];
    }
  }

  const inBox = (s: Vec3i) => {
    for (let d = 0; d < 3; d++) if (s[d] < lo[d] || s[d] >= hi[d]) return false;
    if (s[0] * dx >= params.maxX) return false;
    if (!attract && pockets && !pockets.get(s[0] - cropLo[0], s[1] - cropLo[1], s[2] - cropLo[2])) return false;
    return true;
  };

  const corr = new Correlator3D(blocked.nx, blocked.ny, blocked.nz);
  let blockedSpec: ReturnType<Correlator3D["transform"]> | null = null;
  let scoreSpec: ReturnType<Correlator3D["transform"]> | null = null;

  const all: Candidate[] = [];
  const keepPerOrient = params.perCell * 8;

  for (let k = 0; k < bodies.length; k++) {
    for (let oi = 0; oi < bodies[k].orientations.length; oi++) {
      const o = bodies[k].orientations[oi];
      if (freeCells < o.shapeCells || deepest - 0.5 + 1 < o.inscribed) continue;

      const origins: Vec3i[] = [];
      const need = o.inscribed - 0.5;
      for (let z = lo[2]; z < hi[2] && origins.length <= params.directMax; z++) {
        for (let y = lo[1]; y < hi[1] && origins.length <= params.directMax; y++) {
          for (let x = lo[0]; x < hi[0] && origins.length <= params.directMax; x++) {
            const s: Vec3i = [x, y, z];
            if (!inBox(s)) continue;
            const cx = x + o.offset[0] + o.inscribedCell[0] - cropLo[0];
            const cy = y + o.offset[1] + o.inscribedCell[1] - cropLo[1];
            const cz = z + o.offset[2] + o.inscribedCell[2] - cropLo[2];
            if (cx < 0 || cy < 0 || cz < 0 || cx >= blocked.nx || cy >= blocked.ny || cz >= blocked.nz) continue;
            if (clearance.get(cx, cy, cz) < need) continue;
            origins.push(s);
          }
        }
      }

      const local: Candidate[] = [];
      if (origins.length <= params.directMax) {
        for (const s of origins) {
          const bx = s[0] + o.offset[0] - cropLo[0];
          const by = s[1] + o.offset[1] - cropLo[1];
          const bz = s[2] + o.offset[2] - cropLo[2];
          let hit = false;
          for (const v of o.shapeList) {
            const x = bx + v[0], y = by + v[1], z = bz + v[2];
            if (x < 0 || y < 0 || z < 0 || x >= blocked.nx || y >= blocked.ny || z >= blocked.nz || blocked.get(x, y, z)) {
              hit = true;
              break;
            }
          }
          if (hit) continue;
          if (attract && pockets) {
            let hits = 0;
            for (const v of o.shapeList) {
              const x = bx + v[0], y = by + v[1], z = bz + v[2];
              if (x >= 0 && y >= 0 && z >= 0 && x < pockets.nx && y < pockets.ny && z < pockets.nz) hits += pockets.get(x, y, z);
            }
            if (hits === 0) continue;
            local.push({ gain: hits - params.outsidePenalty * (o.shapeCells - hits), shift: s, body: k, orient: oi });
          } else if (usable) {
            let destroyed = 0;
            for (const v of o.haloList) {
              const x = bx + v[0], y = by + v[1], z = bz + v[2];
              if (x >= 0 && y >= 0 && z >= 0 && x < usable.nx && y < usable.ny && z < usable.nz) destroyed += usable.get(x, y, z);
            }
            local.push({ gain: o.shapeCells - destroyed, shift: s, body: k, orient: oi });
          }
        }
      } else {
        let collide, field;
        if (hasWasm()) {
          collide = wasmCorrelate3D(blocked, o.shape)!;
          field = wasmCorrelate3D(attract && pockets ? pockets : usable!, attract ? o.shape : o.halo)!;
        } else {
          if (!blockedSpec || !scoreSpec) {
            blockedSpec = corr.transform(blocked);
            scoreSpec = corr.transform(attract && pockets ? pockets : usable!);
          }
          collide = corr.correlate(blockedSpec, o.shape);
          field = corr.correlate(scoreSpec, attract ? o.shape : o.halo);
        }
        for (let z = 0; z < collide.nz; z++)
          for (let y = 0; y < collide.ny; y++)
            for (let x = 0; x < collide.nx; x++) {
              if (collide.get(x, y, z) > 0.5) continue;
              const s: Vec3i = [cropLo[0] + x - o.offset[0], cropLo[1] + y - o.offset[1], cropLo[2] + z - o.offset[2]];
              if (!inBox(s)) continue;
              if (attract) {
                const hits = field.get(x, y, z);
                if (hits <= 0.5) continue;
                local.push({ gain: hits - params.outsidePenalty * Math.max(0, o.shapeCells - hits), shift: s, body: k, orient: oi });
              } else {
                local.push({ gain: o.shapeCells - field.get(x, y, z), shift: s, body: k, orient: oi });
              }
            }
      }

      if (local.length > keepPerOrient) {
        local.sort((a, b) => b.gain - a.gain);
        local.length = keepPerOrient;
      }
      for (const c of local) all.push(c);
    }
  }

  all.sort((a, b) => b.gain - a.gain);
  const kept: Candidate[] = [];
  const nms2 = (params.nmsCm / dx) ** 2;
  for (const c of all) {
    if (kept.length >= params.perCell) break;
    let near = false;
    for (const q of kept) {
      const dx0 = c.shift[0] - q.shift[0], dy0 = c.shift[1] - q.shift[1], dz0 = c.shift[2] - q.shift[2];
      if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 < nms2) {
        near = true;
        break;
      }
    }
    if (!near) kept.push(c);
  }
  return kept;
}

// Fast greedy left-first search: scans x ascending, returns best fitting (body, orient) at the first x where any fits.
export function searchFirstFitBox(
  occ: Occupancy,
  bodies: RigidBody[],
  lo: Vec3i,
  hi: Vec3i,
  params: SearchParams,
  minGain: number,
  bodyOrder?: number[]
): Candidate | null {
  const margin = searchMargin(bodies);
  const dx = occ.dx;
  const cropLo: Vec3i = [lo[0] - margin, lo[1] - margin, lo[2] - margin];
  const cropHi: Vec3i = [hi[0] + margin, hi[1] + margin, hi[2] + margin];
  const blocked = cropOccupancy(occ, cropLo, cropHi, 1);

  let freeCells = 0;
  for (let i = 0; i < blocked.data.length; i++) if (!blocked.data[i]) freeCells++;
  if (freeCells === 0) return null;

  let minInscribed = Infinity;
  let minShape = Infinity;
  for (const b of bodies) {
    for (const o of b.orientations) {
      if (o.inscribed < minInscribed) minInscribed = o.inscribed;
      if (o.shapeCells < minShape) minShape = o.shapeCells;
    }
  }
  if (freeCells < minShape) return null;

  const clearance = distanceToSet(blocked);
  let deepest = 0;
  const usable = new GridU8(blocked.nx, blocked.ny, blocked.nz, 0);
  const needUsable = params.usableCm / dx + 0.5;
  for (let i = 0; i < clearance.data.length; i++) {
    const d = clearance.data[i];
    if (d > deepest) deepest = d;
    if (d >= needUsable) usable.data[i] = 1;
  }
  if (deepest - 0.5 + 1 < minInscribed) return null;

  const xEnd = Math.min(hi[0], Math.ceil(params.maxX / dx));
  const groups: number[][] = bodyOrder
    ? bodyOrder.map((k) => [k])
    : [Array.from({ length: bodies.length }, (_, k) => k)];

  for (const group of groups) {
    let best: Candidate | null = null;
    for (let x = lo[0]; x < xEnd; x++) {
      for (let y = lo[1]; y < hi[1]; y++) {
        for (let z = lo[2]; z < hi[2]; z++) {
          for (const k of group) {
            const orients = bodies[k].orientations;
            for (let oi = 0; oi < orients.length; oi++) {
              const o = orients[oi];
              if (freeCells < o.shapeCells || deepest - 0.5 + 1 < o.inscribed) continue;
              const cx = x + o.offset[0] + o.inscribedCell[0] - cropLo[0];
              const cy = y + o.offset[1] + o.inscribedCell[1] - cropLo[1];
              const cz = z + o.offset[2] + o.inscribedCell[2] - cropLo[2];
              if (cx < 0 || cy < 0 || cz < 0 || cx >= blocked.nx || cy >= blocked.ny || cz >= blocked.nz) continue;
              if (clearance.get(cx, cy, cz) < o.inscribed - 0.5) continue;

              const bx = x + o.offset[0] - cropLo[0];
              const by = y + o.offset[1] - cropLo[1];
              const bz = z + o.offset[2] - cropLo[2];
              let hit = false;
              for (const v of o.shapeList) {
                const vx = bx + v[0], vy = by + v[1], vz = bz + v[2];
                if (vx < 0 || vy < 0 || vz < 0 || vx >= blocked.nx || vy >= blocked.ny || vz >= blocked.nz || blocked.get(vx, vy, vz)) {
                  hit = true;
                  break;
                }
              }
              if (hit) continue;

              let destroyed = 0;
              for (const v of o.haloList) {
                const vx = bx + v[0], vy = by + v[1], vz = bz + v[2];
                if (vx >= 0 && vy >= 0 && vz >= 0 && vx < usable.nx && vy < usable.ny && vz < usable.nz) {
                  destroyed += usable.get(vx, vy, vz);
                }
              }
              const gain = o.shapeCells - destroyed;
              if (gain < minGain * o.shapeCells) continue;
              if (!best || gain > best.gain) {
                best = { gain, shift: [x, y, z], body: k, orient: oi };
              }
            }
          }
        }
      }
      if (best) return best;
    }
  }
  return null;
}
