#pragma once
#include "RigidBody.h"
#include "Grid.h"
#include <vector>

// a free pose: the mesh origin sits on lattice point `shift`, rotated by bodies[body].orientations[orient].
struct Candidate {
  float gain = 0.0f;
  Vec3i shift;
  unsigned body = 0;
  unsigned orient = 0;
};

struct SearchParams {
  float usableCm = 1.0f;     // radius of the smallest body still to come, see algorithms.md
  unsigned perCell = 64;     // candidates kept per search box
  float nmsCm = 1.0f;        // kept candidates of one search box are at least this far apart
  size_t directMax = 20000;  // an orientation with at most this many plausible origins is tested directly, not by FFT
  float maxX = 1e9f;         // origin must have x < maxX (cm)
  float hullCm = 0.0f;       // if > 0, shrinkwrap radius (cm) for pockets of placed bodies
  bool attract = false;      // if true, score by overlap of body shape with shrinkwrap pockets (instead of usable*halo)
  float outsidePenalty = 0.05f; // tie-break penalty per shape cell outside pockets when attract=true
};

// largest halo grid edge over all bodies, in cells. search boxes are padded by this much.
unsigned SearchMargin(const std::vector<RigidBody> &bodies);

// all collision free poses whose origin lies in the lattice box [lo, hi), scored by
//   gain = shape cells - (cells of "usable space" the halo covers)
// then thinned to the best `perCell` that are `nmsCm` apart.
// `bodiesOnly` is the occupancy of the placed bodies without the container; it is only read when params.hullCm > 0.
std::vector<Candidate> SearchBox(const Occupancy &occ, const Occupancy *bodiesOnly, const std::vector<RigidBody> &bodies,
                                 const Vec3i &lo, const Vec3i &hi, const SearchParams &params);
