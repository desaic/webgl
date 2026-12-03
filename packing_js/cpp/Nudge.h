#pragma once
#include "Collision.h"
#include "Matrix3f.h"
#include "Shrinkwrap.h"
#include "TrigMesh.h"
#include <vector>

struct Pose {
  Matrix3f R;
  Vec3f p;
};

struct NudgeParams {
  float maxMoveCm = 0.6f;   // total translation allowed from the start pose
  float maxRotDeg = 10.0f;  // total rotation allowed from the start pose
  float gapCm = 0.05f;      // samples are pushed away from any surface closer than this
  float reachCm = 1.0f;     // how far from the body a neighbor surface still counts
  unsigned iters = 80;
};

// deterministic points spread over the mesh surface, area weighted.
std::vector<Vec3f> SurfaceSamples(const TrigMesh &mesh, unsigned n);

// moves a body deeper into the pack: hill climbs the 6 pose parameters to maximize the mean depth of its surface
// samples (DepthField, distance from the open space outside the shrinkwrap), with a stiff penalty for samples closer
// than gapCm to any neighbor surface (exact mesh distances). The pose stays within maxMoveCm / maxRotDeg of start.
// `near` are the colliders within reach of the body. If `trail` is given it receives the start pose and every accepted
// pose after it.
Pose Nudge(const std::vector<Collider> &near, const std::vector<Vec3f> &samples, const Pose &start,
           const NudgeParams &params, const DepthField &depth, std::vector<Pose> *trail = nullptr);

// smallest distance from any sample of the body to a collider surface, cm (at most 1)
float MinClearance(const std::vector<Collider> &near, const std::vector<Vec3f> &samples, const Pose &pose);
