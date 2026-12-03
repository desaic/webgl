#pragma once
#include "Array3D.h"

// Euclidean distance in voxels from every cell to the nearest cell where mask != 0 (0 on the set itself).
// If the mask is empty every cell gets a large value.
Array3Df DistanceToSet(const Array3D8u &mask);
