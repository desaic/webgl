import { GridF32, GridU8 } from "./array3d";
import { wasmEdt } from "./wasm";

const INF = 1e12;

function transform1D(f: Float32Array, n: number, v: Int32Array, z: Float32Array, out: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = 0;
    while (true) {
      const p = v[k];
      s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * (q - p));
      if (s <= z[k] && k > 0) k--;
      else break;
    }
    if (s <= z[k]) {
      v[k] = q;
    } else {
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const d = q - v[k];
    out[q] = d * d + f[v[k]];
  }
  for (let q = 0; q < n; q++) f[q] = out[q];
}

// Exact 3D Euclidean distance transform (Felzenszwalb & Huttenlocher) in voxels.
export function distanceToSet(mask: GridU8): GridF32 {
  const w = wasmEdt(mask);
  if (w) return w;
  const { nx, ny, nz } = mask;
  const d = new GridF32(nx, ny, nz);
  const f = d.data;
  const m = mask.data;
  for (let i = 0; i < f.length; i++) f[i] = m[i] ? 0 : INF;

  const maxN = Math.max(nx, ny, nz);
  const v = new Int32Array(maxN);
  const z = new Float32Array(maxN + 1);
  const out = new Float32Array(maxN);
  const line = new Float32Array(maxN);

  // X pass
  for (let zi = 0; zi < nz; zi++) {
    for (let yi = 0; yi < ny; yi++) {
      const off = nx * (yi + ny * zi);
      const sub = f.subarray(off, off + nx);
      transform1D(sub, nx, v, z, out);
    }
  }
  // Y pass
  for (let zi = 0; zi < nz; zi++) {
    for (let xi = 0; xi < nx; xi++) {
      for (let yi = 0; yi < ny; yi++) line[yi] = f[xi + nx * (yi + ny * zi)];
      transform1D(line, ny, v, z, out);
      for (let yi = 0; yi < ny; yi++) f[xi + nx * (yi + ny * zi)] = line[yi];
    }
  }
  // Z pass
  for (let yi = 0; yi < ny; yi++) {
    for (let xi = 0; xi < nx; xi++) {
      for (let zi = 0; zi < nz; zi++) line[zi] = f[xi + nx * (yi + ny * zi)];
      transform1D(line, nz, v, z, out);
      for (let zi = 0; zi < nz; zi++) f[xi + nx * (yi + ny * zi)] = line[zi];
    }
  }

  for (let i = 0; i < f.length; i++) {
    f[i] = f[i] >= INF * 0.5 ? 1e6 : Math.sqrt(f[i]);
  }
  return d;
}
