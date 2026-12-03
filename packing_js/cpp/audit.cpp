// pack_audit config.cfg pack.txt firstBody
// For every body from index firstBody on: how many other bodies it touches (surface within 0.1 cm) and whether it
// touches the container wall. Exact unsigned mesh distances. Overlap is not measured: the meshes are not always
// closed, so inside cannot be told from outside by distance alone.
#include "Config.h"
#include "Nudge.h"
#include "PackFile.h"
#include "RigidBody.h"
#include <iostream>
#include <map>

int main(int argc, char **argv) {
  if (argc < 4) {
    std::cout << "usage: pack_audit config.cfg pack.txt firstBody\n";
    return 1;
  }
  Config cfg;
  cfg.Load(argv[1]);
  const std::vector<Placement> pack = ReadPack(argv[2]);
  const size_t first = size_t(std::atoi(argv[3]));
  std::map<std::string, RigidBody> bodies;
  for (const Placement &pl : pack) {
    if (bodies.count(pl.name)) continue;
    RigidBody b;
    if (!LoadRigidBody(cfg.Str("meshDir"), pl.name, b)) continue;
    auto it = bodies.emplace(pl.name, std::move(b)).first;
    it->second.BuildGrid();
  }
  TrigMesh container;
  container.LoadStl(cfg.Str("container"));
  TrigGrid containerGrid;
  containerGrid.Build(container, 1.0f);
  const Collider wall = MakeStaticCollider(containerGrid);

  std::vector<Collider> all;
  for (const Placement &pl : pack) {
    const RigidBody &b = bodies.at(pl.name);
    all.push_back(MakeCollider(b.grid, pl.R, pl.p, pl.p, b.maxRadius));
  }
  const float touch = 0.1f;
  std::map<int, int> touchHist;
  std::map<int, int> gapHist, baseHist;
  int wallTouch = 0, count = 0, listed = 0;
  for (size_t i = first; i < pack.size(); i++) {
    const RigidBody &b = bodies.at(pack[i].name);
    const std::vector<Vec3f> samples = SurfaceSamples(b.mesh, 300);
    int touching = 0, touchingBase = 0;
    float nearestAny = 1.0f;
    for (size_t j = 0; j < pack.size(); j++) {
      if (j == i || (all[j].center - all[i].center).norm() > all[i].radius + all[j].radius + 1.0f) continue;
      float nearest = 1.0f;
      for (const Vec3f &x : samples) nearest = std::min(nearest, all[j].Distance(pack[i].R * x + pack[i].p, 1.0f));
      if (nearest <= touch) {
        touching++;
        if (j < first) touchingBase++;
      }
      nearestAny = std::min(nearestAny, nearest);
    }
    bool onWall = false;
    for (const Vec3f &x : samples) onWall = onWall || wall.Distance(pack[i].R * x + pack[i].p, touch + 0.01f) < touch;
    wallTouch += onWall;
    touchHist[touching]++;
    baseHist[touchingBase + (onWall ? 100 : 0)]++;
    if (getenv("AUDIT_LIST") && touchingBase <= 1 && !onWall && listed++ < 40)
      std::cout << "  single-support " << pack[i].name << " row " << i << " at " << pack[i].p[0] << " " << pack[i].p[1] << " "
                << pack[i].p[2] << "\n";
    gapHist[std::min(10, int(nearestAny / 0.1f))]++;
    count++;
  }
  std::cout << count << " bodies audited\ntouching other bodies (within " << touch << " cm):";
  for (auto &kv : touchHist) std::cout << "  " << kv.first << ": " << kv.second;
  std::cout << "\ndistance to the nearest other body (0.1 cm buckets, 10 = 1 cm or more):";
  for (auto &kv : gapHist) std::cout << "  " << kv.first << ": " << kv.second;
  std::cout << "\ntouching bodies that were there before (+100 if also on the wall):";
  for (auto &kv : baseHist) std::cout << "  " << kv.first << ": " << kv.second;
  std::cout << "\ntouching the container wall: " << wallTouch << "\n";
  return 0;
}
