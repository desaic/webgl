#include "DistanceTransform.h"
#include <cmath>
#include <vector>

namespace {
const float kInf = 1e12f;

// exact 1D squared distance transform of samples f[0..n) (Felzenszwalb and Huttenlocher), in place.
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
      if (s <= z[k] && k > 0) {
        k--;
      } else {
        break;
      }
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
} // namespace

Array3Df DistanceToSet(const Array3D8u &mask) {
  const Vec3u size = mask.GetSize();
  Array3Df d(size, 0.0f);
  const auto &m = mask.GetData();
  auto &f = d.GetData();
  for (size_t i = 0; i < f.size(); i++) f[i] = m[i] ? 0.0f : kInf;

  const unsigned maxN = std::max({size[0], size[1], size[2]});
  std::vector<int> v(maxN);
  std::vector<float> z(maxN + 1), out(maxN), line(maxN);
  // x rows are contiguous
  for (unsigned zi = 0; zi < size[2]; zi++)
    for (unsigned y = 0; y < size[1]; y++) Transform1D(&d(0, y, zi), int(size[0]), v, z, out);
  for (unsigned zi = 0; zi < size[2]; zi++)
    for (unsigned x = 0; x < size[0]; x++) {
      for (unsigned y = 0; y < size[1]; y++) line[y] = d(x, y, zi);
      Transform1D(line.data(), int(size[1]), v, z, out);
      for (unsigned y = 0; y < size[1]; y++) d(x, y, zi) = line[y];
    }
  for (unsigned y = 0; y < size[1]; y++)
    for (unsigned x = 0; x < size[0]; x++) {
      for (unsigned zi = 0; zi < size[2]; zi++) line[zi] = d(x, y, zi);
      Transform1D(line.data(), int(size[2]), v, z, out);
      for (unsigned zi = 0; zi < size[2]; zi++) d(x, y, zi) = line[zi];
    }
  for (auto &val : f) val = val >= kInf * 0.5f ? 1e6f : std::sqrt(val);
  return d;
}
