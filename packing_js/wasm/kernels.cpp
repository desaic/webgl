#include "pocketfft_hdronly.h"
#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
#include <vector>

namespace {
constexpr float kInf = 1e12f;

void Transform1D(float *f, int n, std::vector<int> &v, std::vector<float> &z, std::vector<float> &out) {
  int k = 0;
  v[0] = 0;
  z[0] = -kInf;
  z[1] = kInf;
  for (int q = 1; q < n; q++) {
    float s;
    while (true) {
      const int p = v[k];
      s = ((f[q] + float(q) * q) - (f[p] + float(p) * p)) / (2.0f * float(q - p));
      if (s <= z[k] && k > 0) k--;
      else break;
    }
    if (s <= z[k]) {
      v[k] = q;
    } else {
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = kInf;
    }
  }
  k = 0;
  for (int q = 0; q < n; q++) {
    while (z[k + 1] < float(q)) k++;
    const float d = float(q - v[k]);
    out[q] = d * d + f[v[k]];
  }
  for (int q = 0; q < n; q++) f[q] = out[q];
}

void Edt3D(const uint8_t *mask, float *d, int nx, int ny, int nz) {
  const size_t total = size_t(nx) * ny * nz;
  for (size_t i = 0; i < total; i++) d[i] = mask[i] ? 0.0f : kInf;

  const int maxN = std::max({nx, ny, nz});
  std::vector<int> v(maxN);
  std::vector<float> z(maxN + 1), out(maxN), line(maxN);

  for (int zi = 0; zi < nz; zi++)
    for (int yi = 0; yi < ny; yi++) Transform1D(d + size_t(nx) * (yi + size_t(ny) * zi), nx, v, z, out);

  for (int zi = 0; zi < nz; zi++)
    for (int xi = 0; xi < nx; xi++) {
      for (int yi = 0; yi < ny; yi++) line[yi] = d[xi + size_t(nx) * (yi + size_t(ny) * zi)];
      Transform1D(line.data(), ny, v, z, out);
      for (int yi = 0; yi < ny; yi++) d[xi + size_t(nx) * (yi + size_t(ny) * zi)] = line[yi];
    }

  for (int yi = 0; yi < ny; yi++)
    for (int xi = 0; xi < nx; xi++) {
      for (int zi = 0; zi < nz; zi++) line[zi] = d[xi + size_t(nx) * (yi + size_t(ny) * zi)];
      Transform1D(line.data(), nz, v, z, out);
      for (int zi = 0; zi < nz; zi++) d[xi + size_t(nx) * (yi + size_t(ny) * zi)] = line[zi];
    }

  for (size_t i = 0; i < total; i++) d[i] = d[i] >= kInf * 0.5f ? 1e6f : std::sqrt(d[i]);
}

void EnclosedFree3D(const uint8_t *blocked, uint8_t *out, int nx, int ny, int nz, float radiusCells, int erode) {
  const int pad = int(std::ceil(radiusCells)) + 1;
  const int pnx = nx + 2 * pad, pny = ny + 2 * pad, pnz = nz + 2 * pad;
  const size_t pTotal = size_t(pnx) * pny * pnz;
  std::vector<uint8_t> padded(pTotal, 0);
  for (int z = 0; z < nz; z++)
    for (int y = 0; y < ny; y++)
      for (int x = 0; x < nx; x++)
        padded[(x + pad) + size_t(pnx) * ((y + pad) + size_t(pny) * (z + pad))] =
            blocked[x + size_t(nx) * (y + size_t(ny) * z)];

  std::vector<float> dist(pTotal);
  Edt3D(padded.data(), dist.data(), pnx, pny, pnz);
  for (size_t i = 0; i < pTotal; i++) padded[i] = dist[i] <= radiusCells ? 0 : 1;

  Edt3D(padded.data(), dist.data(), pnx, pny, pnz);
  const size_t total = size_t(nx) * ny * nz;
  std::vector<uint8_t> tmp(total, 0);
  for (int z = 0; z < nz; z++)
    for (int y = 0; y < ny; y++)
      for (int x = 0; x < nx; x++) {
        const size_t si = x + size_t(nx) * (y + size_t(ny) * z);
        const size_t pi = (x + pad) + size_t(pnx) * ((y + pad) + size_t(pny) * (z + pad));
        tmp[si] = (!blocked[si] && dist[pi] > radiusCells) ? 1 : 0;
      }

  if (!erode) {
    std::copy(tmp.begin(), tmp.end(), out);
    return;
  }
  std::fill(out, out + total, 0);
  for (int z = 1; z + 1 < nz; z++)
    for (int y = 1; y + 1 < ny; y++)
      for (int x = 1; x + 1 < nx; x++) {
        const size_t i = x + size_t(nx) * (y + size_t(ny) * z);
        if (tmp[i] && tmp[i - 1] && tmp[i + 1] && tmp[i - nx] && tmp[i + nx] &&
            tmp[i - size_t(nx) * ny] && tmp[i + size_t(nx) * ny]) {
          out[i] = 1;
        }
      }
}

int NextFast(int n) {
  for (;; n++) {
    int m = n;
    for (int p : {2, 3, 5})
      while (m % p == 0) m /= p;
    if (m == 1) return n;
  }
}
} // namespace

extern "C" {

void wasm_edt(const uint8_t *mask, float *out, int nx, int ny, int nz) {
  Edt3D(mask, out, nx, ny, nz);
}

void wasm_enclosed_free(const uint8_t *blocked, uint8_t *out, int nx, int ny, int nz, float radiusCells, int erode) {
  EnclosedFree3D(blocked, out, nx, ny, nz, radiusCells, erode);
}

void wasm_depth_field(const uint8_t *bodiesBlocked, const uint8_t *maskOut, float *outDepth, int nx, int ny, int nz,
                      float hullCells, float dx) {
  const size_t total = size_t(nx) * ny * nz;
  std::vector<uint8_t> pockets(total, 0);
  EnclosedFree3D(bodiesBlocked, pockets.data(), nx, ny, nz, hullCells, 0);
  if (maskOut) {
    for (size_t i = 0; i < total; i++)
      if (maskOut[i]) pockets[i] = 0;
  }
  std::vector<uint8_t> notPockets(total, 0);
  for (size_t i = 0; i < total; i++) notPockets[i] = pockets[i] ? 0 : 1;
  std::vector<float> toPockets(total), inPockets(total);
  Edt3D(pockets.data(), toPockets.data(), nx, ny, nz);
  Edt3D(notPockets.data(), inPockets.data(), nx, ny, nz);
  for (size_t i = 0; i < total; i++) outDepth[i] = (inPockets[i] - toPockets[i]) * dx;
}

// 3D r2c/c2r cross-correlation using pocketfft: out(s) = sum_x vol(x + s) * kernel(x)
void wasm_correlate3d(const uint8_t *vol, int vx, int vy, int vz, const uint8_t *kernel, int kx, int ky, int kz,
                      float *out) {
  const int ox = vx >= kx ? vx - kx + 1 : 0;
  const int oy = vy >= ky ? vy - ky + 1 : 0;
  const int oz = vz >= kz ? vz - kz + 1 : 0;
  if (ox <= 0 || oy <= 0 || oz <= 0) return;

  const int nx = NextFast(vx), ny = NextFast(vy), nz = NextFast(vz);
  const size_t N = size_t(nx) * ny * nz;
  const int xc = nx / 2 + 1;
  const size_t S = size_t(nz) * ny * xc;

  std::vector<float> buf(N, 0.0f);
  for (int z = 0; z < vz; z++)
    for (int y = 0; y < vy; y++)
      for (int x = 0; x < vx; x++) buf[x + size_t(nx) * (y + size_t(ny) * z)] = float(vol[x + size_t(vx) * (y + size_t(vy) * z)]);

  const pocketfft::shape_t shape = {size_t(nz), size_t(ny), size_t(nx)};
  const pocketfft::stride_t sr = {ptrdiff_t(sizeof(float) * nx * ny), ptrdiff_t(sizeof(float) * nx), ptrdiff_t(sizeof(float))};
  const size_t cs = sizeof(std::complex<float>);
  const pocketfft::stride_t sc = {ptrdiff_t(cs * xc * ny), ptrdiff_t(cs * xc), ptrdiff_t(cs)};

  std::vector<std::complex<float>> specV(S), specK(S);
  pocketfft::r2c(shape, sr, sc, {0, 1, 2}, true, buf.data(), specV.data(), 1.0f, 1);

  std::fill(buf.begin(), buf.end(), 0.0f);
  for (int z = 0; z < kz; z++)
    for (int y = 0; y < ky; y++)
      for (int x = 0; x < kx; x++) buf[x + size_t(nx) * (y + size_t(ny) * z)] = float(kernel[x + size_t(kx) * (y + size_t(ky) * z)]);
  pocketfft::r2c(shape, sr, sc, {0, 1, 2}, true, buf.data(), specK.data(), 1.0f, 1);

  for (size_t i = 0; i < S; i++) specK[i] = specV[i] * std::conj(specK[i]);
  pocketfft::c2r(shape, sc, sr, {0, 1, 2}, false, specK.data(), buf.data(), 1.0f / float(N), 1);

  for (int z = 0; z < oz; z++)
    for (int y = 0; y < oy; y++)
      for (int x = 0; x < ox; x++)
        out[x + size_t(ox) * (y + size_t(oy) * z)] = buf[x + size_t(nx) * (y + size_t(ny) * z)];
}

// Fast triangle-AABB voxelizer + closeLayers + 6-connected floodOutside in WASM
static void FloodOutsideWasm(uint8_t *data, int nx, int ny, int nz) {
  const size_t total = size_t(nx) * ny * nz;
  std::vector<size_t> q;
  q.reserve(total / 8);
  auto push = [&](int x, int y, int z) {
    const size_t i = x + size_t(nx) * (y + size_t(ny) * z);
    if (data[i] == 0) {
      data[i] = 2;
      q.push_back(i);
    }
  };
  for (int z = 0; z < nz; z++)
    for (int y = 0; y < ny; y++) { push(0, y, z); push(nx - 1, y, z); }
  for (int z = 0; z < nz; z++)
    for (int x = 0; x < nx; x++) { push(x, 0, z); push(x, ny - 1, z); }
  for (int y = 0; y < ny; y++)
    for (int x = 0; x < nx; x++) { push(x, y, 0); push(x, y, nz - 1); }

  const size_t nxy = size_t(nx) * ny;
  size_t head = 0;
  while (head < q.size()) {
    const size_t idx = q[head++];
    const int z = int(idx / nxy);
    const size_t rem = idx - size_t(z) * nxy;
    const int y = int(rem / nx);
    const int x = int(rem - size_t(y) * nx);
    if (x > 0 && data[idx - 1] == 0) { data[idx - 1] = 2; q.push_back(idx - 1); }
    if (x + 1 < nx && data[idx + 1] == 0) { data[idx + 1] = 2; q.push_back(idx + 1); }
    if (y > 0 && data[idx - nx] == 0) { data[idx - nx] = 2; q.push_back(idx - nx); }
    if (y + 1 < ny && data[idx + nx] == 0) { data[idx + nx] = 2; q.push_back(idx + nx); }
    if (z > 0 && data[idx - nxy] == 0) { data[idx - nxy] = 2; q.push_back(idx - nxy); }
    if (z + 1 < nz && data[idx + nxy] == 0) { data[idx + nxy] = 2; q.push_back(idx + nxy); }
  }
  for (size_t i = 0; i < total; i++) data[i] = (data[i] == 2) ? 0 : 1;
}

static void BoxMorphWasm(const uint8_t *in, uint8_t *out, int nx, int ny, int nz, bool grow) {
  std::fill(out, out + size_t(nx) * ny * nz, 0);
  const size_t nxy = size_t(nx) * ny;
  for (int z = 1; z + 1 < nz; z++)
    for (int y = 1; y + 1 < ny; y++)
      for (int x = 1; x + 1 < nx; x++) {
        const size_t i = x + size_t(nx) * (y + size_t(ny) * z);
        if (grow) {
          uint8_t any = 0;
          for (int dz = -1; dz <= 1 && !any; dz++)
            for (int dy = -1; dy <= 1 && !any; dy++)
              for (int dx = -1; dx <= 1; dx++)
                if (in[i + dx + dy * nx + dz * ptrdiff_t(nxy)]) { any = 1; break; }
          out[i] = any;
        } else {
          uint8_t all = 1;
          for (int dz = -1; dz <= 1 && all; dz++)
            for (int dy = -1; dy <= 1 && all; dy++)
              for (int dx = -1; dx <= 1; dx++)
                if (!in[i + dx + dy * nx + dz * ptrdiff_t(nxy)]) { all = 0; break; }
          out[i] = all;
        }
      }
}

void wasm_voxelize_finish(uint8_t *vox, int nx, int ny, int nz, int closeLayers) {
  const size_t total = size_t(nx) * ny * nz;
  if (closeLayers <= 0) {
    FloodOutsideWasm(vox, nx, ny, nz);
    return;
  }
  std::vector<uint8_t> a(vox, vox + total), b(total);
  for (int l = 0; l < closeLayers; l++) {
    BoxMorphWasm(a.data(), b.data(), nx, ny, nz, true);
    a.swap(b);
  }
  FloodOutsideWasm(a.data(), nx, ny, nz);
  for (int l = 0; l < closeLayers; l++) {
    BoxMorphWasm(a.data(), b.data(), nx, ny, nz, false);
    a.swap(b);
  }
  for (size_t i = 0; i < total; i++)
    if (!vox[i] && a[i]) vox[i] = 1;
}

} // extern "C"
