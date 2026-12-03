#include "Shrinkwrap.h"
#include "DistanceTransform.h"
#include <algorithm>
#include <cmath>

Array3D8u EnclosedFree(const Array3D8u &blocked, float radiusCells, bool erode) {
  const Vec3u sz = blocked.GetSize();
  const int pad = int(std::ceil(radiusCells)) + 1;
  const Vec3u psz(sz[0] + 2 * unsigned(pad), sz[1] + 2 * unsigned(pad), sz[2] + 2 * unsigned(pad));
  Array3D8u padded(psz, 0);
  for (unsigned z = 0; z < sz[2]; z++)
    for (unsigned y = 0; y < sz[1]; y++)
      for (unsigned x = 0; x < sz[0]; x++)
        padded(x + unsigned(pad), y + unsigned(pad), z + unsigned(pad)) = blocked(x, y, z);

  // dilate: cells within the radius of a blocked cell
  const Array3Df toBlocked = DistanceToSet(padded);
  Array3D8u notDilated(psz, 0);
  for (size_t i = 0; i < padded.GetData().size(); i++) {
    const bool in = toBlocked.GetData()[i] <= radiusCells;
    notDilated.GetData()[i] = in ? 0 : 1;
  }
  // erode: cells whose distance to the outside of the dilation exceeds the radius
  const Array3Df toOutside = DistanceToSet(notDilated);
  Array3D8u out(sz, 0);
  for (unsigned z = 0; z < sz[2]; z++)
    for (unsigned y = 0; y < sz[1]; y++)
      for (unsigned x = 0; x < sz[0]; x++) {
        const unsigned px = x + unsigned(pad), py = y + unsigned(pad), pz = z + unsigned(pad);
        out(x, y, z) = (!blocked(x, y, z) && toOutside(px, py, pz) > radiusCells) ? 1 : 0;
      }
  if (!erode) return out;
  // erode pockets by 1 voxel (6-connected) to trim outer layer and remove noisy specks
  Array3D8u eroded(sz, 0);
  for (unsigned z = 1; z + 1 < sz[2]; z++)
    for (unsigned y = 1; y + 1 < sz[1]; y++)
      for (unsigned x = 1; x + 1 < sz[0]; x++) {
        if (out(x, y, z) && out(x - 1, y, z) && out(x + 1, y, z) && out(x, y - 1, z) && out(x, y + 1, z) &&
            out(x, y, z - 1) && out(x, y, z + 1)) {
          eroded(x, y, z) = 1;
        }
      }
  return eroded;
}

DepthField MakeDepthField(const Array3D8u &blocked, const Vec3i &lo, float dx, float hullCm,
                          const Array3D8u *maskOut) {
  DepthField f;
  f.lo = lo;
  f.dx = dx;
  Array3D8u pockets = EnclosedFree(blocked, hullCm / dx, false);
  if (maskOut) {
    const auto &m = maskOut->GetData();
    auto &p = pockets.GetData();
    for (size_t i = 0; i < p.size() && i < m.size(); i++)
      if (m[i]) p[i] = 0;
  }
  Array3D8u notPockets(blocked.GetSize(), 0);
  for (size_t i = 0; i < notPockets.GetData().size(); i++) notPockets.GetData()[i] = pockets.GetData()[i] ? 0 : 1;
  const Array3Df toPockets = DistanceToSet(pockets);
  const Array3Df inPockets = DistanceToSet(notPockets);
  f.depth.Allocate(blocked.GetSize(), 0.0f);
  auto &out = f.depth.GetData();
  for (size_t i = 0; i < out.size(); i++) out[i] = (inPockets.GetData()[i] - toPockets.GetData()[i]) * dx;
  return f;
}

float DepthField::At(const Vec3f &x) const {
  if (Empty()) return 0.0f;
  const Vec3u size = depth.GetSize();
  int i0[3];
  float t[3];
  for (int d = 0; d < 3; d++) {
    // cell c covers [c*dx, (c+1)*dx), its center is at (c+0.5)*dx
    float u = x[d] / dx - 0.5f - float(lo[d]);
    u = std::min(std::max(u, 0.0f), float(size[d] - 1) - 1e-3f);
    i0[d] = int(u);
    t[d] = u - float(i0[d]);
  }
  float v = 0.0f;
  for (int c = 0; c < 8; c++) {
    const int dx_ = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1;
    const float w = (dx_ ? t[0] : 1 - t[0]) * (dy ? t[1] : 1 - t[1]) * (dz ? t[2] : 1 - t[2]);
    v += w * depth(unsigned(i0[0] + dx_), unsigned(i0[1] + dy), unsigned(i0[2] + dz));
  }
  return v;
}
