#include "PackFile.h"
#include <fstream>
#include <iomanip>
#include <sstream>

std::vector<Placement> ReadPack(const std::string &file) {
  std::vector<Placement> out;
  std::ifstream in(file);
  std::string line;
  std::getline(in, line);  // count
  while (std::getline(in, line)) {
    std::istringstream ss(line);
    std::string tag;
    Placement pl;
    float r[9], scale;
    ss >> pl.name >> tag >> pl.p[0] >> pl.p[1] >> pl.p[2] >> tag;
    for (float &v : r) ss >> v;
    ss >> tag >> scale;
    if (!ss) continue;
    pl.R = Matrix3f(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]);
    out.push_back(pl);
  }
  return out;
}

void WritePack(const std::string &file, const std::vector<Placement> &placements) {
  std::ofstream out(file);
  out << placements.size() << "\n" << std::setprecision(6);
  for (const Placement &pl : placements) {
    out << pl.name << " pos " << pl.p[0] << " " << pl.p[1] << " " << pl.p[2] << " rot";
    for (int i = 0; i < 3; i++)
      for (int j = 0; j < 3; j++) out << " " << pl.R(i, j);
    out << " scale 1\n";
  }
}
