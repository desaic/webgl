#include "Collision.h"
#include <algorithm>
#include <cmath>

float Collider::Distance(const Vec3f &w, float maxDist) const {
  const ContactInfo info = grid->NearestTriangle(Rinv * (w - p), maxDist);
  return info.dist >= maxDist ? maxDist : info.dist;
}

Collider MakeCollider(const TrigGrid &grid, const Matrix3f &R, const Vec3f &p, const Vec3f &center, float radius) {
  Collider c;
  c.grid = &grid;
  c.R = R;
  c.Rinv = R.transposed();
  c.p = p;
  c.center = center;
  c.radius = radius;
  return c;
}

Collider MakeStaticCollider(const TrigGrid &grid) {
  return MakeCollider(grid, Matrix3f::identity(), Vec3f(0.0f), Vec3f(0.0f), 1e9f);
}

std::vector<Collider> ColliderSet::Near(const Vec3f &center, float radius, float reach) const {
  std::vector<Collider> out;
  for (const Collider &c : items_) {
    if (c.radius >= 1e8f || (c.center - center).norm() < c.radius + radius + reach) out.push_back(c);
  }
  return out;
}

float Distance(const std::vector<Collider> &colliders, const Vec3f &w, float maxDist) {
  float best = maxDist;
  for (const Collider &c : colliders) best = std::min(best, c.Distance(w, maxDist));
  return best;
}
