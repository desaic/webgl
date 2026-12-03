#include "RigidBody.h"
#include "DistanceTransform.h"
#include <cmath>
#include <filesystem>
#include <random>

bool LoadRigidBody(const std::string &dir, const std::string &name, RigidBody &body) {
  namespace fs = std::filesystem;
  fs::path p = fs::path(dir) / (name + ".obj");
  int ret = -1;
  if (fs::exists(p)) {
    ret = body.mesh.LoadObj(p.string());
  } else {
    p.replace_extension(".stl");
    if (fs::exists(p)) ret = body.mesh.LoadStl(p.string());
  }
  if (ret != 0) return false;
  body.name = name;
  float r2 = 0.0f;
  for (size_t i = 0; i + 2 < body.mesh.v.size(); i += 3) {
    r2 = std::max(r2, body.mesh.v[i] * body.mesh.v[i] + body.mesh.v[i + 1] * body.mesh.v[i + 1] +
                          body.mesh.v[i + 2] * body.mesh.v[i + 2]);
  }
  body.maxRadius = std::sqrt(r2);
  return true;
}

std::vector<Matrix3f> SpreadRotations(unsigned n, unsigned seed) {
  std::mt19937 rng(seed);
  std::uniform_real_distribution<float> u(0.0f, 1.0f);
  std::vector<Matrix3f> out;
  out.push_back(Matrix3f::identity());
  while (out.size() < n) {
    // uniform random rotation from a random unit quaternion
    const float a = u(rng), b = u(rng) * 6.2831853f, c = u(rng) * 6.2831853f;
    const float s1 = std::sqrt(1.0f - a), s2 = std::sqrt(a);
    const float x = s1 * std::sin(b), y = s1 * std::cos(b), z = s2 * std::sin(c), w = s2 * std::cos(c);
    out.push_back(Matrix3f(1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
                           2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
                           2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)));
  }
  return out;
}

void BuildOrientations(RigidBody &body, const std::vector<Matrix3f> &rotations, float dx, float haloCm,
                       unsigned closeLayers) {
  body.orientations.clear();
  const unsigned pad = unsigned(std::ceil(haloCm / dx)) + 1;
  const float haloVox = haloCm / dx;
  for (const Matrix3f &R : rotations) {
    const Solid s = VoxelizeSolid(Rotated(body.mesh, R), dx, closeLayers);
    const Vec3u bs = s.vox.GetSize();
    Orientation o;
    o.R = R;
    o.offset = Vec3i(s.offset[0] - int(pad), s.offset[1] - int(pad), s.offset[2] - int(pad));
    const Vec3u hs(bs[0] + 2 * pad, bs[1] + 2 * pad, bs[2] + 2 * pad);
    o.shape.Allocate(hs, 0);
    for (unsigned z = 0; z < bs[2]; z++)
      for (unsigned y = 0; y < bs[1]; y++)
        for (unsigned x = 0; x < bs[0]; x++)
          if (s.vox(x, y, z)) {
            o.shape(x + pad, y + pad, z + pad) = 1;
            o.shapeCells++;
          }
    {
      Array3D8u outside(hs, 0);
      for (size_t i = 0; i < outside.GetData().size(); i++) outside.GetData()[i] = o.shape.GetData()[i] ? 0 : 1;
      float deepest = 0.0f;
      const Array3Df depth = DistanceToSet(outside);
      for (unsigned z = 0; z < hs[2]; z++)
        for (unsigned y = 0; y < hs[1]; y++)
          for (unsigned x = 0; x < hs[0]; x++)
            if (depth(x, y, z) > deepest) {
              deepest = depth(x, y, z);
              o.inscribedCell = Vec3i(int(x), int(y), int(z));
            }
      o.inscribed = deepest - 0.5f;
    }
    const Array3Df d = DistanceToSet(o.shape);
    o.halo.Allocate(hs, 0);
    for (size_t i = 0; i < d.GetData().size(); i++) o.halo.GetData()[i] = d.GetData()[i] < haloVox + 0.5f ? 1 : 0;
    for (unsigned z = 0; z < hs[2]; z++)
      for (unsigned y = 0; y < hs[1]; y++)
        for (unsigned x = 0; x < hs[0]; x++) {
          if (o.shape(x, y, z)) o.shapeList.push_back(Vec3i(int(x), int(y), int(z)));
          if (o.halo(x, y, z)) o.haloList.push_back(Vec3i(int(x), int(y), int(z)));
        }
    body.orientations.push_back(std::move(o));
  }
}
