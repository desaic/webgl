import * as THREE from "three";
import { GridU8, Occupancy, Solid, Vec3i } from "./array3d";
import { wasmVoxelizeFinish } from "./wasm";

// 6-connected flood fill from the outer boundary (mark 0 -> outside=2, then 0->solid, 2->free)
function floodOutside(vox: GridU8): void {
  const { nx, ny, nz, data } = vox;
  const q = new Int32Array(nx * ny * nz);
  let head = 0, tail = 0;

  const push = (x: number, y: number, z: number) => {
    const i = x + nx * (y + ny * z);
    if (data[i] === 0) {
      data[i] = 2;
      q[tail++] = i;
    }
  };

  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++) {
      push(0, y, z);
      push(nx - 1, y, z);
    }
  for (let z = 0; z < nz; z++)
    for (let x = 0; x < nx; x++) {
      push(x, 0, z);
      push(x, ny - 1, z);
    }
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      push(x, y, 0);
      push(x, y, nz - 1);
    }

  const nxy = nx * ny;
  while (head < tail) {
    const idx = q[head++];
    const z = Math.floor(idx / nxy);
    const rem = idx - z * nxy;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;
    if (x > 0 && data[idx - 1] === 0) { data[idx - 1] = 2; q[tail++] = idx - 1; }
    if (x + 1 < nx && data[idx + 1] === 0) { data[idx + 1] = 2; q[tail++] = idx + 1; }
    if (y > 0 && data[idx - nx] === 0) { data[idx - nx] = 2; q[tail++] = idx - nx; }
    if (y + 1 < ny && data[idx + nx] === 0) { data[idx + nx] = 2; q[tail++] = idx + nx; }
    if (z > 0 && data[idx - nxy] === 0) { data[idx - nxy] = 2; q[tail++] = idx - nxy; }
    if (z + 1 < nz && data[idx + nxy] === 0) { data[idx + nxy] = 2; q[tail++] = idx + nxy; }
  }

  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0) data[i] = 1; // interior
    else if (data[i] === 2) data[i] = 0; // outside
  }
}

function boxMorph(inp: GridU8, grow: boolean): GridU8 {
  const { nx, ny, nz } = inp;
  const out = new GridU8(nx, ny, nz, 0);
  for (let z = 1; z + 1 < nz; z++)
    for (let y = 1; y + 1 < ny; y++)
      for (let x = 1; x + 1 < nx; x++) {
        let any = false, all = true;
        for (let dz = -1; dz <= 1; dz++)
          for (let dy = -1; dy <= 1; dy++)
            for (let dx = -1; dx <= 1; dx++) {
              const v = inp.get(x + dx, y + dy, z + dz) !== 0;
              any = any || v;
              all = all && v;
            }
        out.set(x, y, z, (grow ? any : all) ? 1 : 0);
      }
  return out;
}

export function erodeSolid(s: Solid, layers: number): void {
  for (let l = 0; l < layers; l++) s.vox = boxMorph(s.vox, false);
}

const _tri = new THREE.Triangle();
const _box = new THREE.Box3();
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();
const _vc = new THREE.Vector3();

export function voxelizeSolid(
  geo: THREE.BufferGeometry,
  mat: THREE.Matrix4 | null,
  dx: number,
  closeLayers = 2
): Solid {
  const pos = geo.getAttribute("position");
  const idx = geo.getIndex();
  const bb = new THREE.Box3();
  for (let i = 0; i < pos.count; i++) {
    _va.fromBufferAttribute(pos, i);
    if (mat) _va.applyMatrix4(mat);
    bb.expandByPoint(_va);
  }

  const pad = 1 + closeLayers;
  const offset: Vec3i = [
    Math.floor(bb.min.x / dx) - pad,
    Math.floor(bb.min.y / dx) - pad,
    Math.floor(bb.min.z / dx) - pad,
  ];
  const nx = Math.floor(bb.max.x / dx) + pad - offset[0] + 1;
  const ny = Math.floor(bb.max.y / dx) + pad - offset[1] + 1;
  const nz = Math.floor(bb.max.z / dx) + pad - offset[2] + 1;
  const vox = new GridU8(nx, ny, nz, 0);

  const nt = (idx ? idx.count : pos.count) / 3;
  for (let t = 0; t < nt; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    _va.fromBufferAttribute(pos, i0);
    _vb.fromBufferAttribute(pos, i1);
    _vc.fromBufferAttribute(pos, i2);
    if (mat) {
      _va.applyMatrix4(mat);
      _vb.applyMatrix4(mat);
      _vc.applyMatrix4(mat);
    }
    _tri.set(_va, _vb, _vc);
    const minX = Math.max(0, Math.floor(Math.min(_va.x, _vb.x, _vc.x) / dx) - offset[0]);
    const maxX = Math.min(nx - 1, Math.floor(Math.max(_va.x, _vb.x, _vc.x) / dx) - offset[0]);
    const minY = Math.max(0, Math.floor(Math.min(_va.y, _vb.y, _vc.y) / dx) - offset[1]);
    const maxY = Math.min(ny - 1, Math.floor(Math.max(_va.y, _vb.y, _vc.y) / dx) - offset[1]);
    const minZ = Math.max(0, Math.floor(Math.min(_va.z, _vb.z, _vc.z) / dx) - offset[2]);
    const maxZ = Math.min(nz - 1, Math.floor(Math.max(_va.z, _vb.z, _vc.z) / dx) - offset[2]);

    for (let z = minZ; z <= maxZ; z++) {
      _box.min.z = (offset[2] + z) * dx;
      _box.max.z = _box.min.z + dx;
      for (let y = minY; y <= maxY; y++) {
        _box.min.y = (offset[1] + y) * dx;
        _box.max.y = _box.min.y + dx;
        for (let x = minX; x <= maxX; x++) {
          if (vox.get(x, y, z)) continue;
          _box.min.x = (offset[0] + x) * dx;
          _box.max.x = _box.min.x + dx;
          if (_box.intersectsTriangle(_tri)) vox.set(x, y, z, 1);
        }
      }
    }
  }

  if (wasmVoxelizeFinish(vox, closeLayers)) {
    return { offset, vox };
  }

  if (closeLayers === 0) {
    floodOutside(vox);
    return { offset, vox };
  }

  let grown = vox.clone();
  for (let l = 0; l < closeLayers; l++) grown = boxMorph(grown, true);
  floodOutside(grown);
  for (let l = 0; l < closeLayers; l++) grown = boxMorph(grown, false);
  for (let i = 0; i < vox.data.length; i++) {
    if (!vox.data[i] && grown.data[i]) vox.data[i] = 1;
  }
  return { offset, vox };
}

export function makeContainerOccupancy(container: THREE.BufferGeometry, dx: number, closeLayers = 0): Occupancy {
  const s = voxelizeSolid(container, null, dx, closeLayers);
  const occVox = new GridU8(s.vox.nx, s.vox.ny, s.vox.nz, 1);
  // 1 inside solid => 0 free; 0 outside => 1 blocked
  for (let i = 0; i < s.vox.data.length; i++) occVox.data[i] = s.vox.data[i] ? 0 : 1;
  return { offset: s.offset, dx, vox: occVox };
}
