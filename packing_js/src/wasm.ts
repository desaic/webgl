import { GridF32, GridU8 } from "./array3d";

interface WasmMod {
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  _malloc(bytes: number): number;
  _free(ptr: number): void;
  _wasm_edt(mask: number, out: number, nx: number, ny: number, nz: number): void;
  _wasm_enclosed_free(blocked: number, out: number, nx: number, ny: number, nz: number, r: number, erode: number): void;
  _wasm_depth_field(bodies: number, maskOut: number, out: number, nx: number, ny: number, nz: number, hull: number, dx: number): void;
  _wasm_correlate3d(vol: number, vx: number, vy: number, vz: number, ker: number, kx: number, ky: number, kz: number, out: number): void;
  _wasm_voxelize_finish(vox: number, nx: number, ny: number, nz: number, closeLayers: number): void;
}

let mod: WasmMod | null = null;
let loading: Promise<boolean> | null = null;

export function hasWasm(): boolean {
  return mod !== null;
}

export function initWasm(): Promise<boolean> {
  if (mod) return Promise.resolve(true);
  if (!loading) {
    loading = (async () => {
      try {
        const loader = new Function("u", "return import(u)") as (u: string) => Promise<{ default: () => Promise<WasmMod> }>;
        const url = globalThis.location ? new URL("/packing_kernels.js", globalThis.location.origin).href : "/packing_kernels.js";
        const factory = (await loader(url)).default;
        mod = await factory();
        return true;
      } catch {
        return false;
      }
    })();
  }
  return loading;
}

export function wasmEdt(mask: GridU8): GridF32 | null {
  if (!mod) return null;
  const n = mask.data.length;
  const pIn = mod._malloc(n);
  const pOut = mod._malloc(n * 4);
  mod.HEAPU8.set(mask.data, pIn);
  mod._wasm_edt(pIn, pOut, mask.nx, mask.ny, mask.nz);
  const res = new GridF32(mask.nx, mask.ny, mask.nz);
  res.data.set(mod.HEAPF32.subarray(pOut >> 2, (pOut >> 2) + n));
  mod._free(pIn);
  mod._free(pOut);
  return res;
}

export function wasmEnclosedFree(blocked: GridU8, radiusCells: number, erode: boolean): GridU8 | null {
  if (!mod) return null;
  const n = blocked.data.length;
  const pIn = mod._malloc(n);
  const pOut = mod._malloc(n);
  mod.HEAPU8.set(blocked.data, pIn);
  mod._wasm_enclosed_free(pIn, pOut, blocked.nx, blocked.ny, blocked.nz, radiusCells, erode ? 1 : 0);
  const res = new GridU8(blocked.nx, blocked.ny, blocked.nz);
  res.data.set(mod.HEAPU8.subarray(pOut, pOut + n));
  mod._free(pIn);
  mod._free(pOut);
  return res;
}

export function wasmDepthField(bodies: GridU8, hullCells: number, dx: number, maskOut?: GridU8): GridF32 | null {
  if (!mod) return null;
  const n = bodies.data.length;
  const pB = mod._malloc(n);
  const pM = maskOut ? mod._malloc(n) : 0;
  const pOut = mod._malloc(n * 4);
  mod.HEAPU8.set(bodies.data, pB);
  if (maskOut && pM) mod.HEAPU8.set(maskOut.data, pM);
  mod._wasm_depth_field(pB, pM, pOut, bodies.nx, bodies.ny, bodies.nz, hullCells, dx);
  const res = new GridF32(bodies.nx, bodies.ny, bodies.nz);
  res.data.set(mod.HEAPF32.subarray(pOut >> 2, (pOut >> 2) + n));
  mod._free(pB);
  if (pM) mod._free(pM);
  mod._free(pOut);
  return res;
}

export function wasmCorrelate3D(vol: GridU8, kernel: GridU8): GridF32 | null {
  if (!mod) return null;
  const ox = vol.nx >= kernel.nx ? vol.nx - kernel.nx + 1 : 0;
  const oy = vol.ny >= kernel.ny ? vol.ny - kernel.ny + 1 : 0;
  const oz = vol.nz >= kernel.nz ? vol.nz - kernel.nz + 1 : 0;
  const res = new GridF32(ox, oy, oz);
  if (ox === 0 || oy === 0 || oz === 0) return res;
  const outN = ox * oy * oz;
  const pV = mod._malloc(vol.data.length);
  const pK = mod._malloc(kernel.data.length);
  const pOut = mod._malloc(outN * 4);
  mod.HEAPU8.set(vol.data, pV);
  mod.HEAPU8.set(kernel.data, pK);
  mod._wasm_correlate3d(pV, vol.nx, vol.ny, vol.nz, pK, kernel.nx, kernel.ny, kernel.nz, pOut);
  res.data.set(mod.HEAPF32.subarray(pOut >> 2, (pOut >> 2) + outN));
  mod._free(pV);
  mod._free(pK);
  mod._free(pOut);
  return res;
}

export function wasmVoxelizeFinish(vox: GridU8, closeLayers: number): boolean {
  if (!mod) return false;
  const n = vox.data.length;
  const p = mod._malloc(n);
  mod.HEAPU8.set(vox.data, p);
  mod._wasm_voxelize_finish(p, vox.nx, vox.ny, vox.nz, closeLayers);
  vox.data.set(mod.HEAPU8.subarray(p, p + n));
  mod._free(p);
  return true;
}
