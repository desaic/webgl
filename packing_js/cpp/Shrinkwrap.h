#pragma once
#include "Array3D.h"

// Shrinkwrap of the blocked cells: the morphological closing with a ball of radiusCells. Free cells that lie inside
// the closed hull (pockets and crevices whose mouths are narrower than the ball) are returned as 1, all others 0.
Array3D8u EnclosedFree(const Array3D8u &blocked, float radiusCells, bool erode = false);

// How deep a point lies inside the pack: distance in cm to the open space outside the shrinkwrap (0 outside, growing
// toward the inner end of a pocket). Built over a lattice crop.
struct DepthField {
  Vec3i lo;  // lattice index of depth(0,0,0)
  float dx = 0.3f;
  Array3Df depth;
  bool Empty() const { return depth.GetData().empty(); }
  float At(const Vec3f &x) const;  // trilinear, clamped to the crop
};

// blocked = occupancy of the bodies alone, crop = lattice box [lo, hi)
// if maskOut != nullptr, any cell nonzero in maskOut (container/exclusions) is cleared from pockets before computing SDF.
DepthField MakeDepthField(const Array3D8u &blocked, const Vec3i &lo, float dx, float hullCm,
                          const Array3D8u *maskOut = nullptr);
