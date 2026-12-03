#pragma once
#include "Grid.h"
#include "TrigGrid.h"
#include "Matrix3f.h"
#include <string>
#include <vector>

// one rotation of a rigid body, voxelized on the lattice with its mesh origin on a lattice point.
struct Orientation {
  Matrix3f R;
  Vec3i offset;        // lattice index of shape(0,0,0) relative to the mesh origin
  Array3D8u shape;      // 1 = body cell
  Array3D8u halo;      // 1 = cell within the usable radius of the body (includes the shape), same size as shape
  unsigned shapeCells = 0;
  float inscribed = 0.0f;  // radius in cells of the largest ball inside the shape
  Vec3i inscribedCell;     // shape array index of the center of that ball
  std::vector<Vec3i> shapeList, haloList;  // array indices of the shape / halo cells, for direct evaluation
};

struct RigidBody {
  std::string name;
  TrigMesh mesh;
  float maxRadius = 0.0f;  // cm, farthest vertex from the mesh origin
  std::vector<Orientation> orientations;
  TrigGrid grid;  // exact distance queries, in the mesh frame. built by BuildGrid once the body has its final address

  void BuildGrid(float voxelCm = 0.5f) {
    mesh.ComputeTrigNormals();
    mesh.ComputeVertNormals();
    grid.Build(mesh, voxelCm);
  }
};

bool LoadRigidBody(const std::string &dir, const std::string &name, RigidBody &body);

// n rotations spread over SO(3) from a fixed seed. the first is the identity.
std::vector<Matrix3f> SpreadRotations(unsigned n, unsigned seed);

// voxelizes the body at each rotation. halo is the shape dilated by haloCm.
void BuildOrientations(RigidBody &body, const std::vector<Matrix3f> &rotations, float dx, float haloCm,
                       unsigned closeLayers);
