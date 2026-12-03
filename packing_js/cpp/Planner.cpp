#include "Planner.h"
#include "Parallel.h"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <iostream>
#include <unordered_map>

void Packer::UseHull() {
  bodiesOcc_.offset = occ_.offset;
  bodiesOcc_.dx = occ_.dx;
  bodiesOcc_.vox.Allocate(occ_.vox.GetSize(), 0);
}

void Packer::AddExisting(const RigidBody &body, const Placement &pl, unsigned erode, unsigned closeLayers) {
  Solid s = VoxelizeSolid(Posed(body.mesh, pl.R, pl.p), occ_.dx, closeLayers);
  Erode(s, erode);
  Stamp(occ_, s, Vec3i(0, 0, 0));
  if (!bodiesOcc_.vox.GetData().empty()) Stamp(bodiesOcc_, s, Vec3i(0, 0, 0));
  if (!bodiesOcc_.vox.GetData().empty()) Stamp(bodiesOcc_, s, Vec3i(0, 0, 0));
  colliders_.Add(MakeCollider(body.grid, pl.R, pl.p, pl.p, body.maxRadius));
}

void Packer::MakeBoxes(const PlanParams &params) {
  boxes_.clear();
  const int step = std::max(1, int(params.cellCm / occ_.dx));
  const Vec3u size = occ_.vox.GetSize();
  for (int z = 0; z < int(size[2]); z += step)
    for (int y = 0; y < int(size[1]); y += step)
      for (int x = 0; x < int(size[0]); x += step) {
        Box b;
        b.lo = Vec3i(occ_.offset[0] + x, occ_.offset[1] + y, occ_.offset[2] + z);
        b.hi = Vec3i(std::min(b.lo[0] + step, occ_.offset[0] + int(size[0])),
                     std::min(b.lo[1] + step, occ_.offset[1] + int(size[1])),
                     std::min(b.lo[2] + step, occ_.offset[2] + int(size[2])));
        if (float(b.lo[0]) * occ_.dx >= params.search.maxX) continue;
        boxes_.push_back(b);
      }
}

void Packer::MarkDirty(const Vec3i &lo, const Vec3i &hi, const PlanParams &params) {
  // a box's candidates depend on its surroundings out to the search margin plus the usable/hull radius
  const float r = std::max(params.search.usableCm, params.search.hullCm);
  const int reach = int(SearchMargin(bodies_)) + int(std::ceil(r / occ_.dx)) + 1;
  for (Box &b : boxes_) {
    bool hit = true;
    for (int d = 0; d < 3; d++) hit = hit && lo[d] - reach < b.hi[d] && hi[d] + reach > b.lo[d];
    if (hit) b.dirty = true;
  }
}

Pose Packer::Settle(const Candidate &c, const PlanParams &params, std::vector<Pose> &trail) const {
  const RigidBody &body = bodies_[c.body];
  Pose start;
  start.R = body.orientations[c.orient].R;
  start.p = Vec3f(c.shift[0] * occ_.dx, c.shift[1] * occ_.dx, c.shift[2] * occ_.dx);
  if (!params.nudge) {
    trail.push_back(start);
    return start;
  }
  const std::vector<Collider> near =
      colliders_.Near(start.p, body.maxRadius, params.nudgeParams.maxMoveCm + params.nudgeParams.reachCm);
  const std::vector<Vec3f> samples = SurfaceSamples(body.mesh, params.nudgeSamples);
  // depth is measured in a crop around the body; the margin keeps the crop edge out of the closing
  DepthField depth;
  if (!bodiesOcc_.vox.GetData().empty()) {
    float minR = 1e30f;
    for (const RigidBody &k : bodies_) minR = std::min(minR, k.maxRadius);
    const float hull = params.nudgeHullCm > 0.0f ? params.nudgeHullCm : 0.5f * minR;
    if (hull > 0.0f) {
      const float rad = body.maxRadius + params.nudgeParams.maxMoveCm + params.nudgeParams.reachCm + 3.0f * hull + 2.0f;
      Vec3i lo, hi;
      for (int d = 0; d < 3; d++) {
        lo[d] = int(std::floor((start.p[d] - rad) / occ_.dx));
        hi[d] = int(std::ceil((start.p[d] + rad) / occ_.dx));
      }
      const Array3D8u occCrop = Crop(occ_, lo, hi);
      depth = MakeDepthField(Crop(bodiesOcc_, lo, hi), lo, occ_.dx, hull, &occCrop);
    }
  }
  return Nudge(near, samples, start, params.nudgeParams, depth, &trail);
}

void Packer::Place(const Candidate &c, const Pose &pose, std::vector<Pose> trail, const PlanParams &params) {
  const RigidBody &body = bodies_[c.body];
  Solid s = VoxelizeSolid(Posed(body.mesh, pose.R, pose.p), occ_.dx, params.closeLayers);
  Erode(s, params.erode);
  Stamp(occ_, s, Vec3i(0, 0, 0));
  if (!bodiesOcc_.vox.GetData().empty()) Stamp(bodiesOcc_, s, Vec3i(0, 0, 0));
  colliders_.Add(MakeCollider(body.grid, pose.R, pose.p, pose.p, body.maxRadius));
  placed_.push_back({body.name, pose.R, pose.p});
  trails_.push_back(std::move(trail));
  gains_.push_back(c.gain / float(body.orientations[c.orient].shapeCells));
  const Vec3u ss = s.vox.GetSize();
  MarkDirty(s.offset, Vec3i(s.offset[0] + int(ss[0]), s.offset[1] + int(ss[1]), s.offset[2] + int(ss[2])), params);
}

const std::vector<Placement> &Packer::Run(const PlanParams &params) {
  using Clock = std::chrono::steady_clock;
  MakeBoxes(params);
  float maxR = 0.0f;
  for (const RigidBody &k : bodies_) maxR = std::max(maxR, k.maxRadius);
  for (unsigned pass = 0; pass < params.maxPasses && placed_.size() < params.maxCount; pass++) {
    const auto t0 = Clock::now();
    std::vector<size_t> dirty;
    for (size_t i = 0; i < boxes_.size(); i++)
      if (boxes_[i].dirty) dirty.push_back(i);
    ParallelFor(dirty.size(), [&](size_t i) {
      Box &b = boxes_[dirty[i]];
      b.cands = SearchBox(occ_, bodiesOcc_.vox.GetData().empty() ? nullptr : &bodiesOcc_, bodies_, b.lo, b.hi, params.search);
      b.dirty = false;
    });

    std::vector<Candidate> all;
    for (const Box &b : boxes_)
      for (const Candidate &c : b.cands)
        if (c.gain >= params.minGain * float(bodies_[c.body].orientations[c.orient].shapeCells)) all.push_back(c);
    std::sort(all.begin(), all.end(), [](const Candidate &a, const Candidate &b) { return a.gain > b.gain; });

    // best first, skipping candidates close enough to an accepted one to interact with it
    const float sep = (2.0f * maxR + 2.0f * params.search.usableCm) / occ_.dx;
    std::unordered_map<uint64_t, std::vector<size_t>> hash;
    auto key = [&](int x, int y, int z) {
      return (uint64_t(uint32_t(x + 100000)) << 42) ^ (uint64_t(uint32_t(y + 100000)) << 21) ^ uint64_t(uint32_t(z + 100000));
    };
    const int bucket = std::max(1, int(sep));
    std::vector<Candidate> accepted;
    for (const Candidate &c : all) {
      if (placed_.size() + accepted.size() >= params.maxCount) break;
      const int bx = c.shift[0] / bucket - (c.shift[0] < 0), by = c.shift[1] / bucket - (c.shift[1] < 0),
                bz = c.shift[2] / bucket - (c.shift[2] < 0);
      bool clash = false;
      for (int dx = -1; dx <= 1 && !clash; dx++)
        for (int dy = -1; dy <= 1 && !clash; dy++)
          for (int dz = -1; dz <= 1 && !clash; dz++) {
            auto it = hash.find(key(bx + dx, by + dy, bz + dz));
            if (it == hash.end()) continue;
            for (size_t j : it->second) {
              const Vec3i d = c.shift - accepted[j].shift;
              if (float(d[0]) * d[0] + float(d[1]) * d[1] + float(d[2]) * d[2] < sep * sep) {
                clash = true;
                break;
              }
            }
          }
      if (clash) continue;
      hash[key(bx, by, bz)].push_back(accepted.size());
      accepted.push_back(c);
    }
    std::vector<Pose> poses(accepted.size());
    std::vector<std::vector<Pose>> trails(accepted.size());
    ParallelFor(accepted.size(), [&](size_t i) { poses[i] = Settle(accepted[i], params, trails[i]); });
    for (size_t i = 0; i < accepted.size(); i++) Place(accepted[i], poses[i], std::move(trails[i]), params);

    const double sec = std::chrono::duration<double>(Clock::now() - t0).count();
    std::cout << "pass " << pass << ": searched " << dirty.size() << " boxes, " << all.size() << " candidates, placed "
              << accepted.size() << ", total " << placed_.size() << ", " << sec << " s\n";
    if (accepted.empty()) break;
  }
  return placed_;
}
