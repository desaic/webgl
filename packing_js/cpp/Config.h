#pragma once
#include <map>
#include <string>
#include <vector>

// "key value..." lines, '#' starts a comment.
class Config {
public:
  bool Load(const std::string &file);
  std::string Str(const std::string &key, const std::string &def = "") const;
  float Num(const std::string &key, float def) const;
  // comma separated
  std::vector<std::string> List(const std::string &key) const;
  bool Has(const std::string &key) const { return values_.count(key) > 0; }

private:
  std::map<std::string, std::string> values_;
};
