#include "Nudge.h"
#include <algorithm>
#include <cmath>

std::vector<Vec3f> SurfaceSamples(const TrigMesh &mesh, unsigned n) {
  const size_t nt = mesh.t.size() / 3;
  std::vector<double> cum(nt);
  double total = 0.0;
  for (size_t i = 0; i < nt; i++) {
    const Vec3f a = mesh.GetTriangleVertex(i, 0), b = mesh.GetTriangleVertex(i, 1), c = mesh.GetTriangleVertex(i, 2);
    total += 0.5 * double((b - a).cross(c - a).norm());
    cum[i] = total;
  }
  std::vector<Vec3f> out;
  if (nt == 0) return out;
  // low discrepancy sequence over (triangle, barycentric)
  for (unsigned k = 0; k < n; k++) {
    const double u = (k + 0.5) / n;
    const size_t t = size_t(std::lower_bound(cum.begin(), cum.end(), u * total) - cum.begin());
    const double f1 = std::fmod(k * 0.7548776662466927, 1.0), f2 = std::fmod(k * 0.5698402909980532, 1.0);
    const float s = float(std::sqrt(f1));
    const Vec3f a = mesh.GetTriangleVertex(std::min(t, nt - 1), 0), b = mesh.GetTriangleVertex(std::min(t, nt - 1), 1),
                c = mesh.GetTriangleVertex(std::min(t, nt - 1), 2);
    out.push_back(a * (1.0f - s) + b * (s * (1.0f - float(f2))) + c * (s * float(f2)));
  }
  return out;
}

namespace {
Matrix3f AxisRotation(int axis, float a) {
  const float c = std::cos(a), s = std::sin(a);
  if (axis == 0) return Matrix3f(1, 0, 0, 0, c, -s, 0, s, c);
  if (axis == 1) return Matrix3f(c, 0, s, 0, 1, 0, -s, 0, c);
  return Matrix3f(c, -s, 0, s, c, 0, 0, 0, 1);
}

float Energy(const std::vector<Collider> &near, const std::vector<Vec3f> &samples, const DepthField &depth,
             const Pose &pose, const NudgeParams &prm) {
  float dSum = 0.0f;
  float contactSum = 0.0f;
  float penSum = 0.0f;
  for (const Vec3f &x : samples) {
    const Vec3f wx = pose.R * x + pose.p;
    dSum += depth.At(wx);
    const float d = Distance(near, wx, prm.reachCm);
    contactSum += std::sqrt(d);
    const float pen = prm.gapCm - d;
    if (pen > 0.0f) penSum += 1000.0f * pen * pen;
  }
  const float invN = samples.empty() ? 0.0f : 1.0f / float(samples.size());
  return (-dSum + 0.25f * contactSum) * invN + penSum;
}
} // namespace

float MinClearance(const std::vector<Collider> &near, const std::vector<Vec3f> &samples, const Pose &pose) {
  float best = 1.0f;
  for (const Vec3f &x : samples) best = std::min(best, Distance(near, pose.R * x + pose.p, 1.0f));
  return best;
}

Pose Nudge(const std::vector<Collider> &near, const std::vector<Vec3f> &samples, const Pose &start,
           const NudgeParams &prm, const DepthField &depth, std::vector<Pose> *trail) {
  Pose cur = start;
  if (trail) trail->push_back(cur);
  float best = Energy(near, samples, depth, cur, prm);
  // steps stay below the gap penalty zone so that no sample can jump across a surface (distances are unsigned)
  float stepT = 0.04f, stepR = 1.5f * 3.14159265f / 180.0f;
  const float maxRot = prm.maxRotDeg * 3.14159265f / 180.0f;
  for (unsigned it = 0; it < prm.iters && stepT > 0.004f; it++) {
    bool improved = false;
    for (int move = 0; move < 12; move++) {
      Pose trial = cur;
      const int axis = move / 2;
      const float sign = (move % 2) ? -1.0f : 1.0f;
      if (axis < 3) {
        trial.p[axis] += sign * stepT;
        if ((trial.p - start.p).norm() > prm.maxMoveCm) continue;
      } else {
        trial.R = AxisRotation(axis - 3, sign * stepR) * cur.R;
        const Matrix3f rel = trial.R * start.R.transposed();
        const float c = std::clamp(0.5f * (rel.trace() - 1.0f), -1.0f, 1.0f);
        if (std::acos(c) > maxRot) continue;
      }
      const float e = Energy(near, samples, depth, trial, prm);
      if (e < best - 1e-6f) {
        best = e;
        cur = trial;
        improved = true;
        if (trail) trail->push_back(cur);
      }
    }
    if (!improved) {
      stepT *= 0.5f;
      stepR *= 0.5f;
    }
  }
  return cur;
}
