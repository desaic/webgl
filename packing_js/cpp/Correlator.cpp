#include "Correlator.h"
#include "pocketfft_hdronly.h"

namespace {
unsigned NextFast(unsigned n) {
  for (;; n++) {
    unsigned m = n;
    for (unsigned p : {2u, 3u, 5u})
      while (m % p == 0) m /= p;
    if (m == 1) return n;
  }
}
} // namespace

Correlator::Correlator(const Vec3u &volSize) : volSize_(volSize) {
  for (int d = 0; d < 3; d++) n_[d] = NextFast(volSize[d]);
}

template <typename T> Correlator::Spectrum Correlator::Forward(const Array3D<T> &a) const {
  const Vec3u s = a.GetSize();
  std::vector<float> padded(size_t(n_[0]) * n_[1] * n_[2], 0.0f);
  for (unsigned z = 0; z < s[2]; z++)
    for (unsigned y = 0; y < s[1]; y++)
      for (unsigned x = 0; x < s[0]; x++) padded[x + size_t(n_[0]) * (y + size_t(n_[1]) * z)] = float(a(x, y, z));
  const size_t zc = n_[2] / 2 + 1;
  Spectrum sp;
  sp.c.resize(size_t(n_[0]) * n_[1] * zc);
  const pocketfft::shape_t shape = {n_[0], n_[1], n_[2]};
  const pocketfft::stride_t si = {ptrdiff_t(sizeof(float)), ptrdiff_t(sizeof(float) * n_[0]),
                                  ptrdiff_t(sizeof(float) * n_[0] * n_[1])};
  const size_t cs = sizeof(std::complex<float>);
  const pocketfft::stride_t so = {ptrdiff_t(cs), ptrdiff_t(cs * n_[0]), ptrdiff_t(cs * n_[0] * n_[1])};
  pocketfft::r2c(shape, si, so, {0, 1, 2}, true, padded.data(), sp.c.data(), 1.0f, 1);
  return sp;
}

Correlator::Spectrum Correlator::Transform(const Array3D8u &vol) const { return Forward(vol); }
Correlator::Spectrum Correlator::Transform(const Array3Df &vol) const { return Forward(vol); }

Array3Df Correlator::Correlate(const Spectrum &vol, const Array3D8u &kernel) const {
  Spectrum k = Forward(kernel);
  for (size_t i = 0; i < k.c.size(); i++) k.c[i] = vol.c[i] * std::conj(k.c[i]);
  const size_t N = size_t(n_[0]) * n_[1] * n_[2];
  std::vector<float> real(N);
  const pocketfft::shape_t shape = {n_[0], n_[1], n_[2]};
  const size_t cs = sizeof(std::complex<float>);
  const pocketfft::stride_t si = {ptrdiff_t(cs), ptrdiff_t(cs * n_[0]), ptrdiff_t(cs * n_[0] * n_[1])};
  const pocketfft::stride_t so = {ptrdiff_t(sizeof(float)), ptrdiff_t(sizeof(float) * n_[0]),
                                  ptrdiff_t(sizeof(float) * n_[0] * n_[1])};
  pocketfft::c2r(shape, si, so, {0, 1, 2}, false, k.c.data(), real.data(), 1.0f / float(N), 1);
  const Vec3u ks = kernel.GetSize();
  Vec3u os;
  for (int d = 0; d < 3; d++) os[d] = volSize_[d] >= ks[d] ? volSize_[d] - ks[d] + 1 : 0;
  Array3Df out(os, 0.0f);
  for (unsigned z = 0; z < os[2]; z++)
    for (unsigned y = 0; y < os[1]; y++)
      for (unsigned x = 0; x < os[0]; x++) out(x, y, z) = real[x + size_t(n_[0]) * (y + size_t(n_[1]) * z)];
  return out;
}
