#pragma once
#include "Matrix3f.h"
#include "TrigGrid.h"
#include "TrigMesh.h"
#include <vector>

// A posed triangle mesh that answers exact distance queries (cm). Distances are unsigned on purpose: meshes in the
// data sets are not always closed, so inside and outside cannot be told apart reliably.
struct Collider {
  const TrigGrid *grid = nullptr;
  Matrix3f R, Rinv;
  Vec3f p;
  Vec3f center;         // world center of the bounding sphere
  float radius = 0.0f;  // bounding sphere radius, 1e9 for static colliders so they are always considered

  // distance of world point w to the surface of this mesh, or maxDist if the surface is farther than that
  float Distance(const Vec3f &w, float maxDist) const;
};

Collider MakeCollider(const TrigGrid &grid, const Matrix3f &R, const Vec3f &p, const Vec3f &center, float radius);
Collider MakeStaticCollider(const TrigGrid &grid);

class ColliderSet {
public:
  void Add(const Collider &c) { items_.push_back(c); }
  // colliders whose bounding sphere comes within `reach` of the sphere (center, radius)
  std::vector<Collider> Near(const Vec3f &center, float radius, float reach) const;
  size_t Size() const { return items_.size(); }

private:
  std::vector<Collider> items_;
};

// smallest distance over the colliders, maxDist if all are farther
float Distance(const std::vector<Collider> &colliders, const Vec3f &w, float maxDist);
