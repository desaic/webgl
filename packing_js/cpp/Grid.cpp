#include "Grid.h"
#include "BBox.h"
#include "FloodOutside.h"
#include "Matrix3f.h"
#include "cpu_voxelizer.h"
#include <cmath>

namespace {
// 3x3x3 box dilation (grow=true) or erosion (grow=false) of a 0/1 grid; the border is treated as empty.
Array3D8u BoxMorph(const Array3D8u &in, bool grow) {
  const Vec3u size = in.GetSize();
  Array3D8u out(size, 0);
  for (unsigned z = 1; z + 1 < size[2]; z++)
    for (unsigned y = 1; y + 1 < size[1]; y++)
      for (unsigned x = 1; x + 1 < size[0]; x++) {
        bool any = false, all = true;
        for (int dz = -1; dz <= 1; dz++)
          for (int dy = -1; dy <= 1; dy++)
            for (int dxx = -1; dxx <= 1; dxx++) {
              const bool v = in(x + dxx, y + dy, z + dz) != 0;
              any = any || v;
              all = all && v;
            }
        out(x, y, z) = (grow ? any : all) ? 1 : 0;
      }
  return out;
}
} // namespace

Solid VoxelizeSolid(const TrigMesh &mesh, float dx, unsigned closeLayers) {
  const Box3f box = ComputeBBox(mesh.v);
  Solid s;
  const unsigned pad = 1 + closeLayers;
  Vec3u size;
  for (int d = 0; d < 3; d++) {
    s.offset[d] = int(std::floor(box.vmin[d] / dx)) - int(pad);
    const int hi = int(std::floor(box.vmax[d] / dx)) + int(pad);
    size[d] = unsigned(hi - s.offset[d] + 1);
  }
  VoxConf conf;
  conf.origin = Vec3f(s.offset[0] * dx, s.offset[1] * dx, s.offset[2] * dx);
  conf.unit = Vec3f(dx, dx, dx);
  conf.gridSize = size;
  s.vox.Allocate(size, 0);
  cpu_voxelize_grid(conf, &mesh, s.vox);
  if (closeLayers == 0) {
    FloodOutside8u(s.vox, 1, 2);
    return s;
  }
  // closing: grow the surface cells, fill what the outside cannot reach, shrink back
  Array3D8u grown = s.vox;
  for (unsigned l = 0; l < closeLayers; l++) grown = BoxMorph(grown, true);
  FloodOutside8u(grown, 1, 2);
  for (auto &v : grown.GetData()) v = v ? 1 : 0;  // 1 = grown surface or enclosed inside
  // flood labels outside as 0, so everything left is solid
  for (unsigned l = 0; l < closeLayers; l++) grown = BoxMorph(grown, false);
  for (size_t i = 0; i < s.vox.GetData().size(); i++) {
    if (!s.vox.GetData()[i]) s.vox.GetData()[i] = grown.GetData()[i] ? 2 : 0;
  }
  return s;
}

bool Occupancy::Contains(const Vec3i &c) const {
  const Vec3u s = vox.GetSize();
  for (int d = 0; d < 3; d++) {
    const int i = c[d] - offset[d];
    if (i < 0 || i >= int(s[d])) return false;
  }
  return true;
}

void Stamp(Occupancy &occ, const Solid &s, const Vec3i &shift) {
  const Vec3u fs = s.vox.GetSize();
  const Vec3u gs = occ.vox.GetSize();
  const int ox = s.offset[0] + shift[0] - occ.offset[0];
  const int oy = s.offset[1] + shift[1] - occ.offset[1];
  const int oz = s.offset[2] + shift[2] - occ.offset[2];
  for (unsigned z = 0; z < fs[2]; z++) {
    const int gz = oz + int(z);
    if (gz < 0 || gz >= int(gs[2])) continue;
    for (unsigned y = 0; y < fs[1]; y++) {
      const int gy = oy + int(y);
      if (gy < 0 || gy >= int(gs[1])) continue;
      for (unsigned x = 0; x < fs[0]; x++) {
        const int gx = ox + int(x);
        if (gx < 0 || gx >= int(gs[0])) continue;
        if (s.vox(x, y, z)) occ.vox(gx, gy, gz) = 1;
      }
    }
  }
}

Occupancy MakeContainerOccupancy(const TrigMesh &container, float dx) {
  Solid s = VoxelizeSolid(container, dx);
  Occupancy occ;
  occ.offset = s.offset;
  occ.dx = dx;
  occ.vox.Allocate(s.vox.GetSize(), 1);
  auto &dst = occ.vox.GetData();
  const auto &src = s.vox.GetData();
  for (size_t i = 0; i < src.size(); i++) dst[i] = src[i] == 2 ? 0 : 1;
  return occ;
}

TrigMesh Rotated(const TrigMesh &mesh, const Matrix3f &R) { return Posed(mesh, R, Vec3f(0.0f)); }

TrigMesh Posed(const TrigMesh &mesh, const Matrix3f &R, const Vec3f &p) {
  TrigMesh out = mesh;
  for (size_t i = 0; i + 2 < mesh.v.size(); i += 3) {
    const Vec3f w = R * Vec3f(mesh.v[i], mesh.v[i + 1], mesh.v[i + 2]) + p;
    out.v[i] = w[0];
    out.v[i + 1] = w[1];
    out.v[i + 2] = w[2];
  }
  return out;
}

// copy of occ over the lattice box [lo, hi); cells outside the grid count as blocked.
Array3D8u Crop(const Occupancy &occ, const Vec3i &lo, const Vec3i &hi) {
  Vec3u size;
  for (int d = 0; d < 3; d++) size[d] = unsigned(hi[d] - lo[d]);
  Array3D8u out(size, 1);
  const Vec3u gs = occ.vox.GetSize();
  for (unsigned z = 0; z < size[2]; z++) {
    const int gz = lo[2] + int(z) - occ.offset[2];
    if (gz < 0 || gz >= int(gs[2])) continue;
    for (unsigned y = 0; y < size[1]; y++) {
      const int gy = lo[1] + int(y) - occ.offset[1];
      if (gy < 0 || gy >= int(gs[1])) continue;
      for (unsigned x = 0; x < size[0]; x++) {
        const int gx = lo[0] + int(x) - occ.offset[0];
        if (gx < 0 || gx >= int(gs[0])) continue;
        out(x, y, z) = occ.vox(gx, gy, gz);
      }
    }
  }
  return out;
}

void Erode(Solid &s, unsigned layers) {
  const Vec3u size = s.vox.GetSize();
  for (unsigned l = 0; l < layers; l++) {
    Array3D8u out(size, 0);
    for (unsigned z = 1; z + 1 < size[2]; z++)
      for (unsigned y = 1; y + 1 < size[1]; y++)
        for (unsigned x = 1; x + 1 < size[0]; x++)
          if (s.vox(x, y, z) && s.vox(x - 1, y, z) && s.vox(x + 1, y, z) && s.vox(x, y - 1, z) &&
              s.vox(x, y + 1, z) && s.vox(x, y, z - 1) && s.vox(x, y, z + 1))
            out(x, y, z) = 1;
    s.vox = std::move(out);
  }
}
