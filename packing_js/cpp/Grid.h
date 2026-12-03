#pragma once
#include "Array3D.h"
#include "Matrix3f.h"
#include "TrigMesh.h"
#include "Vec3.h"
#include <cstdint>

// All voxel grids share one lattice: cell c covers [c*dx, (c+1)*dx) in world space (cm). A voxelized mesh keeps the
// absolute lattice index of its first cell, so placing it on a grid is an integer shift, never a rounding.

struct Solid {
  Vec3i offset;      // lattice index of vox(0,0,0)
  Array3D8u vox;     // 0 outside, 1 surface, 2 interior (as FloodOutside8u labels them)
  Vec3u Size() const { return vox.GetSize(); }
};

// voxelizes a closed mesh at its current pose, with one empty cell of padding on every side.
// A mesh that is not closed (small holes) would leave its inside empty, so closeLayers > 0 fills the inside after a
// morphological closing of that many layers: holes up to 2*closeLayers cells wide are sealed. Use 0 for a container,
// where closing would also fill the gaps between fingers.
Solid VoxelizeSolid(const TrigMesh &mesh, float dx, unsigned closeLayers = 0);

// occupancy grid over a box of lattice cells. 1 = blocked.
struct Occupancy {
  Vec3i offset;  // lattice index of vox(0,0,0)
  float dx = 0.3f;
  Array3D8u vox;
  Vec3u Size() const { return vox.GetSize(); }
  bool Contains(const Vec3i &c) const;
  // world position of the min corner of vox(0,0,0)
  Vec3f Origin() const { return Vec3f(offset[0] * dx, offset[1] * dx, offset[2] * dx); }
};

// removes the outermost layer of cells of a body (6-neighborhood), `layers` times. grid borders count as empty.
void Erode(Solid &s, unsigned layers);

// ors the solid's non-empty cells into the grid after moving it by `shift` lattice cells. cells outside are dropped.
void Stamp(Occupancy &occ, const Solid &s, const Vec3i &shift);

// free cells of a closed container become 0, its wall and everything outside it become 1.
Occupancy MakeContainerOccupancy(const TrigMesh &container, float dx);

// rotates mesh vertices by R (no translation) and returns the result.
TrigMesh Rotated(const TrigMesh &mesh, const Matrix3f &R);
// R * v + p
TrigMesh Posed(const TrigMesh &mesh, const Matrix3f &R, const Vec3f &p);

// copy of occ over the lattice box [lo, hi); cells outside the grid count as blocked.
Array3D8u Crop(const Occupancy &occ, const Vec3i &lo, const Vec3i &hi);
