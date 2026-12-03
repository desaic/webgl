#pragma once
#include "Matrix3f.h"
#include "Vec3.h"
#include <string>
#include <vector>

// one placed body: mesh file name and the pose that takes the mesh as stored in its file into the world.
struct Placement {
  std::string name;
  Matrix3f R;
  Vec3f p;
};

// count line, then "name pos x y z rot r00 r01 r02 r10 r11 r12 r20 r21 r22 scale s" per body.
std::vector<Placement> ReadPack(const std::string &file);
void WritePack(const std::string &file, const std::vector<Placement> &placements);
