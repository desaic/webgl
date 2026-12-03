#pragma once
#include "Collision.h"
#include "Nudge.h"
#include "PackFile.h"
#include "Search.h"
#include <vector>

struct PlanParams {
  float cellCm = 20.0f;          // edge of the search boxes the container is split into
  unsigned maxCount = 1000000;   // stop after this many placements
  float minGain = -1e30f;        // candidates with gain below this fraction of the body's cells are never placed
  unsigned maxPasses = 1000;
  SearchParams search;
  bool nudge = true;
  NudgeParams nudgeParams;
  float nudgeHullCm = 0.0f;      // shrinkwrap radius for Nudge DepthField (0 => 0.5 * search.usableCm)
  unsigned nudgeSamples = 200;
  unsigned closeLayers = 2;      // see VoxelizeSolid
  unsigned erode = 0;            // layers removed from placed bodies before they block the grid (slack for tight fits)
};

// Places bodies one pass at a time: every pass scores the poses of each search box whose surroundings changed,
// ranks all candidates by gain and places the best set of candidates that cannot affect one another.
class Packer {
public:
  Packer(Occupancy occ, std::vector<RigidBody> bodies) : occ_(std::move(occ)), bodies_(std::move(bodies)) {
    for (RigidBody &b : bodies_) b.BuildGrid();
  }

  // adds an already placed body to the occupancy
  void AddExisting(const RigidBody &body, const Placement &pl, unsigned erode, unsigned closeLayers);

  // keeps a second occupancy of the bodies that are in the container at the start (no container, none of the
  // bodies placed by Run), needed when search.hullCm > 0: the pockets are the voids of the pack as it was before this
  // round. call before AddExisting.
  void UseHull();

  // a mesh that is part of the scene and never moves (container, exclusion zone)
  void AddStatic(const TrigGrid &grid) { colliders_.Add(MakeStaticCollider(grid)); }

  // runs until no candidate is left, returns the new placements.
  const std::vector<Placement> &Run(const PlanParams &params);

  const Occupancy &Occ() const { return occ_; }
  const Occupancy &BodiesOcc() const { return bodiesOcc_; }
  const std::vector<float> &GainRatios() const { return gains_; }
  // nudge poses of each placement, from the FFT pose to the final pose
  const std::vector<std::vector<Pose>> &Trails() const { return trails_; }
  const std::vector<RigidBody> &Bodies() const { return bodies_; }

private:
  struct Box {
    Vec3i lo, hi;
    std::vector<Candidate> cands;
    bool dirty = true;
  };
  Occupancy occ_;
  Occupancy bodiesOcc_;  // placed bodies only, empty unless UseHull() was called
  std::vector<RigidBody> bodies_;
  std::vector<Box> boxes_;
  std::vector<Placement> placed_;
  ColliderSet colliders_;
  std::vector<float> gains_;  // gain / shape cells of each placement
  std::vector<std::vector<Pose>> trails_;

  void MakeBoxes(const PlanParams &params);
  Pose Settle(const Candidate &c, const PlanParams &params, std::vector<Pose> &trail) const;
  void Place(const Candidate &c, const Pose &pose, std::vector<Pose> trail, const PlanParams &params);
  void MarkDirty(const Vec3i &lo, const Vec3i &hi, const PlanParams &params);
};
