#pragma once
#include "Array3D.h"
#include <complex>
#include <vector>

// Cross-correlation of a volume with small kernels by FFT. For a volume V and kernel K,
//   out(s) = sum_x V(x + s) * K(x)    for every shift s where K lies entirely inside V.
// The transform size is just large enough to hold V, so no wrap-around reaches a valid shift.
class Correlator {
public:
  explicit Correlator(const Vec3u &volSize);

  struct Spectrum {
    std::vector<std::complex<float>> c;
  };

  Spectrum Transform(const Array3D8u &vol) const;
  Spectrum Transform(const Array3Df &vol) const;

  // out has size volSize - kernelSize + 1 per axis.
  Array3Df Correlate(const Spectrum &vol, const Array3D8u &kernel) const;

private:
  Vec3u volSize_;
  Vec3u n_;  // transform size per axis
  template <typename T> Spectrum Forward(const Array3D<T> &a) const;
};
