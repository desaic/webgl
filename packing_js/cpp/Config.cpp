#include "Config.h"
#include <cstdlib>
#include <fstream>
#include <sstream>

bool Config::Load(const std::string &file) {
  std::ifstream in(file);
  if (!in.good()) return false;
  std::string line;
  while (std::getline(in, line)) {
    const size_t hash = line.find('#');
    if (hash != std::string::npos) line.resize(hash);
    std::istringstream ss(line);
    std::string key, value;
    if (!(ss >> key)) continue;
    std::getline(ss, value);
    const size_t a = value.find_first_not_of(" \t\r");
    const size_t b = value.find_last_not_of(" \t\r");
    values_[key] = a == std::string::npos ? "" : value.substr(a, b - a + 1);
  }
  return true;
}

std::string Config::Str(const std::string &key, const std::string &def) const {
  auto it = values_.find(key);
  return it == values_.end() ? def : it->second;
}

float Config::Num(const std::string &key, float def) const {
  auto it = values_.find(key);
  return it == values_.end() ? def : float(std::atof(it->second.c_str()));
}

std::vector<std::string> Config::List(const std::string &key) const {
  std::vector<std::string> out;
  std::stringstream ss(Str(key));
  std::string item;
  while (std::getline(ss, item, ',')) {
    const size_t a = item.find_first_not_of(" \t");
    const size_t b = item.find_last_not_of(" \t");
    if (a != std::string::npos) out.push_back(item.substr(a, b - a + 1));
  }
  return out;
}
