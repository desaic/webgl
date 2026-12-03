#include "BBox.h"
#include "Config.h"
#include "Planner.h"
#include <algorithm>
#include <chrono>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>

namespace fs = std::filesystem;

static bool LoadMeshFile(const std::string &path, TrigMesh &mesh) {
  return fs::path(path).extension() == ".stl" ? mesh.LoadStl(path) == 0 : mesh.LoadObj(path) == 0;
}

// writes only boundary faces of nonzero voxels in world coordinates (cm) as an OBJ mesh
static void WriteVoxelObj(const Array3D8u &mask, const Vec3i &lo, float dx, const std::string &path) {
  std::ofstream out(path);
  const Vec3u s = mask.GetSize();
  auto at = [&](int x, int y, int z) -> bool {
    if (x < 0 || y < 0 || z < 0 || x >= int(s[0]) || y >= int(s[1]) || z >= int(s[2])) return false;
    return mask(unsigned(x), unsigned(y), unsigned(z)) != 0;
  };
  static const int dirs[6][3] = {{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}};
  static const int fv[6][4][3] = {
    {{1, 0, 0}, {1, 1, 0}, {1, 1, 1}, {1, 0, 1}},
    {{0, 0, 1}, {0, 1, 1}, {0, 1, 0}, {0, 0, 0}},
    {{0, 1, 0}, {0, 1, 1}, {1, 1, 1}, {1, 1, 0}},
    {{0, 0, 1}, {0, 0, 0}, {1, 0, 0}, {1, 0, 1}},
    {{0, 0, 1}, {1, 0, 1}, {1, 1, 1}, {0, 1, 1}},
    {{1, 0, 0}, {0, 0, 0}, {0, 1, 0}, {1, 1, 0}},
  };
  size_t vIdx = 1;
  for (int z = 0; z < int(s[2]); z++)
    for (int y = 0; y < int(s[1]); y++)
      for (int x = 0; x < int(s[0]); x++) {
        if (!at(x, y, z)) continue;
        for (int f = 0; f < 6; f++) {
          if (at(x + dirs[f][0], y + dirs[f][1], z + dirs[f][2])) continue;
          for (int k = 0; k < 4; k++) {
            out << "v " << (lo[0] + x + fv[f][k][0]) * dx << " "
                << (lo[1] + y + fv[f][k][1]) * dx << " "
                << (lo[2] + z + fv[f][k][2]) * dx << "\n";
          }
          out << "f " << vIdx << " " << vIdx + 1 << " " << vIdx + 2 << " " << vIdx + 3 << "\n";
          vIdx += 4;
        }
      }
}

// half of the smallest bounding box edge over the bodies: the radius of the smallest sphere that stays inside one.
static float SmallestHalfExtent(const std::vector<RigidBody> &bodies) {
  float best = 1e30f;
  for (const RigidBody &k : bodies) {
    const Box3f b = ComputeBBox(k.mesh.v);
    const Vec3f e = b.vmax - b.vmin;
    best = std::min(best, 0.5f * std::min({e[0], e[1], e[2]}));
  }
  return best;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    std::cout << "usage: pack config.cfg\n";
    return 1;
  }
  std::cout.setf(std::ios::unitbuf);
  Config cfg;
  if (!cfg.Load(argv[1])) {
    std::cout << "cannot read " << argv[1] << "\n";
    return 1;
  }
  const float dx = cfg.Num("dx", 0.3f);
  const std::string meshDir = cfg.Str("meshDir");
  const auto t0 = std::chrono::steady_clock::now();
  auto lap = [&](const char *what) {
    std::cout << what << ": " << std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count() << " s\n";
  };

  TrigMesh container;
  if (!LoadMeshFile(cfg.Str("container"), container)) {
    std::cout << "cannot load container\n";
    return 1;
  }
  Occupancy occ = MakeContainerOccupancy(container, dx);
  lap("container voxelized");
  const unsigned closeLayers = unsigned(cfg.Num("closeLayers", 2));
  std::deque<TrigMesh> exclusionMeshes;
  std::deque<TrigGrid> exclusionGrids;
  if (cfg.Has("exclusion")) {
    for (const std::string &ep : cfg.List("exclusion")) {
      exclusionMeshes.emplace_back();
      if (!LoadMeshFile(ep, exclusionMeshes.back())) {
        std::cout << "cannot load exclusion " << ep << "\n";
        return 1;
      }
      Stamp(occ, VoxelizeSolid(exclusionMeshes.back(), dx, closeLayers), Vec3i(0, 0, 0));
      exclusionGrids.emplace_back();
      exclusionGrids.back().Build(exclusionMeshes.back(), 1.0f);
    }
  }
  TrigGrid containerGrid;
  containerGrid.Build(container, 1.0f);

  // bodies to pack
  std::vector<RigidBody> bodies;
  for (const std::string &name : cfg.List("bodies")) {
    RigidBody k;
    if (!LoadRigidBody(meshDir, name, k)) {
      std::cout << "cannot load body " << name << "\n";
      return 1;
    }
    bodies.push_back(std::move(k));
  }
  const float usable = cfg.Has("usableCm") ? cfg.Num("usableCm", 1.0f) : SmallestHalfExtent(bodies);
  const auto rotations = SpreadRotations(unsigned(cfg.Num("rotations", 12)), unsigned(cfg.Num("seed", 1)));
  for (RigidBody &k : bodies) BuildOrientations(k, rotations, dx, usable, closeLayers);
  std::cout << "usable radius " << usable << " cm, " << bodies.size() << " bodies, " << rotations.size() << " rotations\n";

  Packer packer(std::move(occ), std::move(bodies));
  if (cfg.Num("hullCm", 0.0f) > 0.0f) packer.UseHull();
  packer.AddStatic(containerGrid);
  for (const TrigGrid &eg : exclusionGrids) packer.AddStatic(eg);

  // body already in the container
  std::vector<Placement> existing;
  std::map<std::string, RigidBody> placedBodies;  // meshes and grids of the existing bodies, referenced by the packer
  if (cfg.Has("startPack")) {
    existing = ReadPack(cfg.Str("startPack"));
    const float maxX = cfg.Num("keepMaxX", 1e30f);
    std::vector<Placement> kept;
    for (const Placement &pl : existing) {
      if (pl.p[0] >= maxX) continue;
      auto it = placedBodies.find(pl.name);
      if (it == placedBodies.end()) {
        RigidBody k;
        if (!LoadRigidBody(meshDir, pl.name, k)) continue;
        it = placedBodies.emplace(pl.name, std::move(k)).first;
        it->second.BuildGrid();
      }
      packer.AddExisting(it->second, pl, unsigned(cfg.Num("erode", 0)), closeLayers);
      kept.push_back(pl);
    }
    existing = kept;
    std::cout << existing.size() << " existing body\n";
  }
  lap("background ready");

  if (cfg.Has("outPockets") && cfg.Num("hullCm", 0.0f) > 0.0f) {
    const Occupancy &bo = packer.BodiesOcc();
    const Occupancy &oc = packer.Occ();
    const Vec3u sz = bo.vox.GetSize();
    Vec3i lo = bo.offset;
    Vec3i hi(lo[0] + int(sz[0]), lo[1] + int(sz[1]), lo[2] + int(sz[2]));
    const float maxX = cfg.Num("maxX", 1e9f);
    if (maxX < 1e8f) hi[0] = std::min(hi[0], int(std::ceil((maxX + 10.0f) / dx)));
    Array3D8u pockets = EnclosedFree(Crop(bo, lo, hi), cfg.Num("hullCm", 0.0f) / dx);
    const Array3D8u blk = Crop(oc, lo, hi);
    for (size_t i = 0; i < pockets.GetData().size(); i++)
      if (blk.GetData()[i]) pockets.GetData()[i] = 0;
    const std::string pOut = cfg.Str("outPockets");
    fs::create_directories(fs::path(pOut).parent_path());
    WriteVoxelObj(pockets, lo, dx, pOut);
    std::cout << "wrote attraction pockets mesh to " << pOut << "\n";
  }

  PlanParams pp;
  pp.cellCm = cfg.Num("cellCm", 20.0f);
  pp.maxCount = unsigned(cfg.Num("maxCount", 1e9f));
  pp.minGain = cfg.Num("minGain", -1e30f);
  pp.maxPasses = unsigned(cfg.Num("maxPasses", 1000));
  pp.search.usableCm = usable;
  pp.search.perCell = unsigned(cfg.Num("perCell", 64));
  // candidates of one box that are this far apart cannot interact, so a whole set of them is placed per pass
  float maxR = 0.0f;
  for (const RigidBody &k : packer.Bodies()) maxR = std::max(maxR, k.maxRadius);
  pp.search.nmsCm = cfg.Num("nmsCm", 2.0f * maxR + 2.0f * usable);
  pp.search.directMax = size_t(cfg.Num("directMax", 20000));
  pp.search.maxX = cfg.Num("maxX", 1e9f);
  pp.search.hullCm = cfg.Num("hullCm", 0.0f);
  pp.search.attract = cfg.Num("attract", 0) != 0;
  pp.search.outsidePenalty = cfg.Num("outsidePenalty", 0.05f);
  pp.erode = unsigned(cfg.Num("erode", 0));
  pp.closeLayers = closeLayers;
  pp.nudge = cfg.Num("nudge", 1) != 0;
  pp.nudgeHullCm = cfg.Num("nudgeHullCm", 0.0f);
  pp.nudgeParams.maxMoveCm = cfg.Num("nudgeMoveCm", 0.6f);
  pp.nudgeParams.maxRotDeg = cfg.Num("nudgeRotDeg", 10.0f);
  pp.nudgeParams.gapCm = cfg.Num("nudgeGapCm", 0.05f);
  pp.nudgeParams.reachCm = cfg.Num("nudgeReachCm", 1.0f);
  pp.nudgeParams.iters = unsigned(cfg.Num("nudgeIters", 80));
  const std::vector<Placement> &placed = packer.Run(pp);
  lap("packing done");
  {
    std::vector<float> g = packer.GainRatios();
    std::sort(g.begin(), g.end());
    if (!g.empty())
      std::cout << "gain / shape cells of placements: min " << g.front() << ", 10% " << g[g.size() / 10] << ", median "
                << g[g.size() / 2] << ", 90% " << g[g.size() * 9 / 10] << ", max " << g.back() << "\n";
  }

  std::vector<Placement> all = existing;
  all.insert(all.end(), placed.begin(), placed.end());
  const std::string out = cfg.Str("outPack", "pack_out.txt");
  fs::create_directories(fs::path(out).parent_path());
  WritePack(out, all);
  {
    // out.traj: "row N" (index in the pack file, N poses), then N lines "pos x y z rot r00..r22 scale 1"
    std::ofstream tf(out + ".traj");
    const std::vector<std::vector<Pose>> &trails = packer.Trails();
    for (size_t i = 0; i < trails.size(); i++) {
      tf << "row " << existing.size() + i << " " << trails[i].size() << "\n";
      for (const Pose &q : trails[i]) {
        tf << "pos " << q.p[0] << " " << q.p[1] << " " << q.p[2] << " rot";
        for (int r = 0; r < 3; r++)
          for (int c = 0; c < 3; c++) tf << " " << q.R(r, c);
        tf << " scale 1\n";
      }
    }
  }
  std::cout << "wrote " << all.size() << " body (" << placed.size() << " new) to " << out << "\n";
  return 0;
}
