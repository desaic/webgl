import { GridF32, GridU8 } from "./array3d";

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// In-place 1D radix-2 Cooley-Tukey FFT on separate Float32Array re/im buffers
function fft1d(re: Float32Array, im: Float32Array, n: number, inverse: boolean): void {
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wlenR = Math.cos(ang);
    const wlenI = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wR = 1, wI = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half;
        const tR = re[b] * wR - im[b] * wI;
        const tI = re[b] * wI + im[b] * wR;
        re[b] = re[a] - tR;
        im[b] = im[a] - tI;
        re[a] += tR;
        im[a] += tI;
        const nextR = wR * wlenR - wI * wlenI;
        wI = wR * wlenI + wI * wlenR;
        wR = nextR;
      }
    }
  }
  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

export interface Spectrum3D {
  re: Float32Array;
  im: Float32Array;
}

// 3D FFT cross-correlation: out(s) = sum_x V(x + s) * K(x)
export class Correlator3D {
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  private lineR: Float32Array;
  private lineI: Float32Array;

  constructor(vx: number, vy: number, vz: number) {
    this.vx = vx;
    this.vy = vy;
    this.vz = vz;
    this.nx = nextPow2(vx);
    this.ny = nextPow2(vy);
    this.nz = nextPow2(vz);
    const maxN = Math.max(this.nx, this.ny, this.nz);
    this.lineR = new Float32Array(maxN);
    this.lineI = new Float32Array(maxN);
  }

  private fft3d(re: Float32Array, im: Float32Array, inverse: boolean): void {
    const { nx, ny, nz, lineR, lineI } = this;
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        const off = nx * (y + ny * z);
        fft1d(re.subarray(off, off + nx), im.subarray(off, off + nx), nx, inverse);
      }
    }
    for (let z = 0; z < nz; z++) {
      for (let x = 0; x < nx; x++) {
        for (let y = 0; y < ny; y++) {
          const i = x + nx * (y + ny * z);
          lineR[y] = re[i];
          lineI[y] = im[i];
        }
        fft1d(lineR, lineI, ny, inverse);
        for (let y = 0; y < ny; y++) {
          const i = x + nx * (y + ny * z);
          re[i] = lineR[y];
          im[i] = lineI[y];
        }
      }
    }
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        for (let z = 0; z < nz; z++) {
          const i = x + nx * (y + ny * z);
          lineR[z] = re[i];
          lineI[z] = im[i];
        }
        fft1d(lineR, lineI, nz, inverse);
        for (let z = 0; z < nz; z++) {
          const i = x + nx * (y + ny * z);
          re[i] = lineR[z];
          im[i] = lineI[z];
        }
      }
    }
  }

  transform(vol: GridU8): Spectrum3D {
    const N = this.nx * this.ny * this.nz;
    const re = new Float32Array(N);
    const im = new Float32Array(N);
    for (let z = 0; z < vol.nz; z++)
      for (let y = 0; y < vol.ny; y++)
        for (let x = 0; x < vol.nx; x++) re[x + this.nx * (y + this.ny * z)] = vol.get(x, y, z);
    this.fft3d(re, im, false);
    return { re, im };
  }

  correlate(volSpec: Spectrum3D, kernel: GridU8): GridF32 {
    const kSpec = this.transform(kernel);
    const N = this.nx * this.ny * this.nz;
    const re = kSpec.re;
    const im = kSpec.im;
    const vr = volSpec.re;
    const vi = volSpec.im;
    // vol * conj(kernel)
    for (let i = 0; i < N; i++) {
      const kr = re[i], ki = -im[i];
      re[i] = vr[i] * kr - vi[i] * ki;
      im[i] = vr[i] * ki + vi[i] * kr;
    }
    this.fft3d(re, im, true);
    const ox = this.vx >= kernel.nx ? this.vx - kernel.nx + 1 : 0;
    const oy = this.vy >= kernel.ny ? this.vy - kernel.ny + 1 : 0;
    const oz = this.vz >= kernel.nz ? this.vz - kernel.nz + 1 : 0;
    const out = new GridF32(ox, oy, oz);
    for (let z = 0; z < oz; z++)
      for (let y = 0; y < oy; y++)
        for (let x = 0; x < ox; x++) out.set(x, y, z, re[x + this.nx * (y + this.ny * z)]);
    return out;
  }
}
