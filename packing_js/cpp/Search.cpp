#include "Search.h"
#include "Correlator.h"
#include "DistanceTransform.h"
#include "Shrinkwrap.h"
#include <algorithm>
#include <cmath>

unsigned SearchMargin(const std::vector<RigidBody> &bodies) {
  unsigned m = 0;
  for (const RigidBody &k : bodies)
    for (const Orientation &o : k.orientations) {
      const Vec3u s = o.shape.GetSize();
      m = std::max({m, s[0], s[1], s[2]});
    }
  return m;
}

namespace {

// everything the scoring of one search box needs
struct BoxContext {
  Vec3i lo, hi;      // lattice box of allowed origins
  Vec3i cropLo;      // lattice index of crop (0,0,0)
  float dx;
  float maxX;
  Array3D8u blocked;
  Array3Df clearance;  // distance in cells to the nearest blocked cell
  Array3D8u usable;
  Array3D8u pockets;   // empty unless the shrinkwrap gate/attraction is on
  bool attract = false;
  float outsidePenalty = 0.05f;
  size_t pocketCells = 0;
  float deepest = 0.0f;
  size_t freeCells = 0;
};

BoxContext MakeContext(const Occupancy &occ, const Occupancy *bodiesOnly, const Vec3i &lo, const Vec3i &hi,
                       unsigned margin, const SearchParams &params) {
  BoxContext c;
  c.lo = lo;
  c.hi = hi;
  c.dx = occ.dx;
  c.maxX = params.maxX;
  c.attract = params.attract && params.hullCm > 0.0f && bodiesOnly != nullptr;
  c.outsidePenalty = params.outsidePenalty;
  for (int d = 0; d < 3; d++) c.cropLo[d] = lo[d] - int(margin);
  const Vec3i cropHi(hi[0] + int(margin), hi[1] + int(margin), hi[2] + int(margin));
  c.blocked = Crop(occ, c.cropLo, cropHi);
  for (uint8_t v : c.blocked.GetData()) c.freeCells += v ? 0 : 1;
  if (c.freeCells == 0) return c;
  c.clearance = DistanceToSet(c.blocked);
  if (params.hullCm > 0.0f && bodiesOnly) {
    c.pockets = EnclosedFree(Crop(*bodiesOnly, c.cropLo, cropHi), params.hullCm / c.dx);
    if (c.attract) {
      auto &pd = c.pockets.GetData();
      const auto &bd = c.blocked.GetData();
      for (size_t i = 0; i < pd.size(); i++) {
        if (bd[i]) pd[i] = 0;
        if (pd[i]) c.pocketCells++;
      }
      if (c.pocketCells == 0) return c;
    }
  }
  if (!c.attract) {
    // usable space: free cells where a ball of the usable radius fits (distance to the blocking cell surface)
    c.usable.Allocate(c.blocked.GetSize(), 0);
    const float need = params.usableCm / c.dx + 0.5f;
    for (size_t i = 0; i < c.usable.GetData().size(); i++) {
      const float d = c.clearance.GetData()[i];
      c.usable.GetData()[i] = d >= need ? 1 : 0;
      c.deepest = std::max(c.deepest, d);
    }
  } else {
    for (float d : c.clearance.GetData()) c.deepest = std::max(c.deepest, d);
  }
  return c;
}

bool InBox(const BoxContext &c, const Vec3i &s) {
  for (int d = 0; d < 3; d++)
    if (s[d] < c.lo[d] || s[d] >= c.hi[d]) return false;
  if (float(s[0]) * c.dx >= c.maxX) return false;
  if (!c.attract && !c.pockets.GetData().empty() &&
      !c.pockets(unsigned(s[0] - c.cropLo[0]), unsigned(s[1] - c.cropLo[1]), unsigned(s[2] - c.cropLo[2])))
    return false;
  return true;
}

Candidate Make(const BoxContext &c, const Orientation &o, unsigned k, unsigned oi, const Vec3i &s, float destroyed) {
  Candidate cand;
  cand.gain = float(o.shapeCells) - destroyed;
  cand.shift = s;
  cand.body = k;
  cand.orient = oi;
  (void)c;
  return cand;
}

// poses whose inscribed ball sits in a cell with enough clearance. any legal pose has its ball in such a cell.
std::vector<Vec3i> AllowedOrigins(const BoxContext &c, const Orientation &o, size_t limit) {
  std::vector<Vec3i> out;
  const float need = o.inscribed - 0.5f;
  const Vec3u cs = c.blocked.GetSize();
  for (int z = c.lo[2]; z < c.hi[2]; z++)
    for (int y = c.lo[1]; y < c.hi[1]; y++)
      for (int x = c.lo[0]; x < c.hi[0]; x++) {
        const Vec3i s(x, y, z);
        if (!InBox(c, s)) continue;
        const int cx = x + o.offset[0] + o.inscribedCell[0] - c.cropLo[0];
        const int cy = y + o.offset[1] + o.inscribedCell[1] - c.cropLo[1];
        const int cz = z + o.offset[2] + o.inscribedCell[2] - c.cropLo[2];
        if (cx < 0 || cy < 0 || cz < 0 || cx >= int(cs[0]) || cy >= int(cs[1]) || cz >= int(cs[2])) continue;
        if (c.clearance(cx, cy, cz) < need) continue;
        out.push_back(s);
        if (out.size() > limit) return out;
      }
  return out;
}

// direct evaluation: test the shape cells of every allowed pose, early out on the first blocked cell
void ScoreDirect(const BoxContext &c, const Orientation &o, unsigned k, unsigned oi, const std::vector<Vec3i> &origins,
                 std::vector<Candidate> &out) {
  const Vec3u cs = c.blocked.GetSize();
  for (const Vec3i &s : origins) {
    const int bx = s[0] + o.offset[0] - c.cropLo[0], by = s[1] + o.offset[1] - c.cropLo[1],
              bz = s[2] + o.offset[2] - c.cropLo[2];
    bool hit = false;
    for (const Vec3i &v : o.shapeList) {
      const int x = bx + v[0], y = by + v[1], z = bz + v[2];
      if (x < 0 || y < 0 || z < 0 || x >= int(cs[0]) || y >= int(cs[1]) || z >= int(cs[2]) || c.blocked(x, y, z)) {
        hit = true;
        break;
      }
    }
    if (hit) continue;
    if (c.attract) {
      unsigned hits = 0;
      for (const Vec3i &v : o.shapeList) {
        const int x = bx + v[0], y = by + v[1], z = bz + v[2];
        if (x >= 0 && y >= 0 && z >= 0 && x < int(cs[0]) && y < int(cs[1]) && z < int(cs[2])) hits += c.pockets(x, y, z);
      }
      if (hits == 0) continue;
      Candidate cand;
      cand.gain = float(hits) - c.outsidePenalty * float(o.shapeCells - hits);
      cand.shift = s;
      cand.body = k;
      cand.orient = oi;
      out.push_back(cand);
    } else {
      unsigned destroyed = 0;
      for (const Vec3i &v : o.haloList) {
        const int x = bx + v[0], y = by + v[1], z = bz + v[2];
        if (x >= 0 && y >= 0 && z >= 0 && x < int(cs[0]) && y < int(cs[1]) && z < int(cs[2])) destroyed += c.usable(x, y, z);
      }
      out.push_back(Make(c, o, k, oi, s, float(destroyed)));
    }
  }
}

// FFT evaluation of every pose of the box at once
void ScoreFft(const BoxContext &c, const Correlator &corr, const Correlator::Spectrum &blockedSpec,
              const Correlator::Spectrum &scoreSpec, const Orientation &o, unsigned k, unsigned oi,
              std::vector<Candidate> &out) {
  const Array3Df collide = corr.Correlate(blockedSpec, o.shape);
  const Vec3u os = collide.GetSize();
  if (os[0] == 0 || os[1] == 0 || os[2] == 0) return;
  const Array3Df field = corr.Correlate(scoreSpec, c.attract ? o.shape : o.halo);
  for (unsigned z = 0; z < os[2]; z++)
    for (unsigned y = 0; y < os[1]; y++)
      for (unsigned x = 0; x < os[0]; x++) {
        if (collide(x, y, z) > 0.5f) continue;
        const Vec3i s(c.cropLo[0] + int(x) - o.offset[0], c.cropLo[1] + int(y) - o.offset[1],
                      c.cropLo[2] + int(z) - o.offset[2]);
        if (!InBox(c, s)) continue;
        if (c.attract) {
          const float hits = field(x, y, z);
          if (hits <= 0.5f) continue;
          Candidate cand;
          cand.gain = hits - c.outsidePenalty * std::max(0.0f, float(o.shapeCells) - hits);
          cand.shift = s;
          cand.body = k;
          cand.orient = oi;
          out.push_back(cand);
        } else {
          out.push_back(Make(c, o, k, oi, s, field(x, y, z)));
        }
      }
}

// best candidates by gain that are at least nmsCm apart
std::vector<Candidate> Thin(std::vector<Candidate> all, const SearchParams &params, float dx) {
  std::sort(all.begin(), all.end(), [](const Candidate &a, const Candidate &b) { return a.gain > b.gain; });
  std::vector<Candidate> kept;
  const float nms = params.nmsCm / dx;
  for (const Candidate &c : all) {
    if (kept.size() >= params.perCell) break;
    bool near = false;
    for (const Candidate &q : kept) {
      const float a = float(c.shift[0] - q.shift[0]), b = float(c.shift[1] - q.shift[1]),
                  d = float(c.shift[2] - q.shift[2]);
      if (a * a + b * b + d * d < nms * nms) {
        near = true;
        break;
      }
    }
    if (!near) kept.push_back(c);
  }
  return kept;
}

} // namespace

std::vector<Candidate> SearchBox(const Occupancy &occ, const Occupancy *bodiesOnly, const std::vector<RigidBody> &bodies,
                                 const Vec3i &lo, const Vec3i &hi, const SearchParams &params) {
  const BoxContext c = MakeContext(occ, bodiesOnly, lo, hi, SearchMargin(bodies), params);
  if (c.freeCells == 0 || (c.attract && c.pocketCells == 0)) return {};

  // the FFT transforms of the crop are made on first use: a box where every orientation is sparse never needs them
  const Correlator corr(c.blocked.GetSize());
  Correlator::Spectrum blockedSpec, scoreSpec;
  bool haveSpectra = false;

  std::vector<Candidate> all;
  const size_t keepPerOrient = size_t(params.perCell) * 8;
  for (unsigned k = 0; k < bodies.size(); k++) {
    for (unsigned oi = 0; oi < bodies[k].orientations.size(); oi++) {
      const Orientation &o = bodies[k].orientations[oi];
      // the ball inscribed in the shape has to fit somewhere
      if (c.freeCells < o.shapeCells || c.deepest - 0.5f + 1.0f < o.inscribed) continue;
      std::vector<Candidate> local;
      const std::vector<Vec3i> origins = AllowedOrigins(c, o, params.directMax);
      if (origins.size() <= params.directMax) {
        ScoreDirect(c, o, k, oi, origins, local);
      } else {
        if (!haveSpectra) {
          blockedSpec = corr.Transform(c.blocked);
          scoreSpec = corr.Transform(c.attract ? c.pockets : c.usable);
          haveSpectra = true;
        }
        ScoreFft(c, corr, blockedSpec, scoreSpec, o, k, oi, local);
      }
      if (local.size() > keepPerOrient) {
        std::nth_element(local.begin(), local.begin() + keepPerOrient, local.end(),
                         [](const Candidate &a, const Candidate &b) { return a.gain > b.gain; });
        local.resize(keepPerOrient);
      }
      all.insert(all.end(), local.begin(), local.end());
    }
  }
  return Thin(std::move(all), params, c.dx);
}
