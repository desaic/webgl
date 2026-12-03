# Packing algorithm

Fills a container with rigid bodies, one size group at a time. Input: container mesh, optional exclusion mesh, the meshes
of the bodies to place, optionally a pack file of bodies that are already in the container. Output: a pack file with the
old and the new bodies. Nothing in the code knows about fruit; any closed-ish triangle mesh works.

Everything lives on one voxel lattice (cell edge `dx`, 0.3 cm). Cell `c` covers `[c*dx, (c+1)*dx)` in world space. A
voxelized mesh stores the absolute lattice index of its first cell, so putting a body on the grid is an integer shift
and nothing is rounded (`Grid.h`).

Meshes are used as stored in their files. A pose is `world = R * v + p`, the same convention as the pack file, so
existing packs load without any frame change.

## 1. Occupancy (`Grid.cpp`)

`Occupancy` holds one byte per cell, 1 = blocked.

- Container: voxelize the surface, flood the outside. Interior cells are free; wall and outside are blocked.
- Exclusion mesh: stamped as blocked.
- Placed bodies: voxelize at the pose and stamp. The voxelization is conservative (every cell the surface touches is
  filled) and the inside is filled by a flood. Meshes that are not closed get a morphological closing of
  `closeLayers` first (holes up to twice that wide are sealed). `erode` removes layers from placed bodies before
  they block the grid; 0 keeps the guarantee below, 1 allows tighter fits.

A pose that hits no blocked cell cannot intersect anything, because both the body and what it is tested against are
conservative. Only the lattice position is quantized (under one cell).

## 2. Orientations (`RigidBody.cpp`)

For every body, a fixed set of rotations (identity plus seeded random ones). Each rotation is voxelized with the mesh
origin on a lattice point:

- `shape`: the body cells.
- `halo`: cells closer than the usable radius `r` to the shape (the shape dilated by `r`). Same array size as `shape`.
- the radius and center of the largest ball inside the shape, and cell lists of shape and halo.

## 3. Search (`Search.cpp`, `Correlator.cpp`)

The container is cut into boxes of `cellCm` (20 cm). For one box the crop is the box grown by the largest kernel size.
For every orientation, over the whole crop at once:

    collision(s) = sum_x blocked(x + s) * shape(x)
    destroyed(s) = sum_x usable(x + s)  * halo(x)

`collision(s) == 0` is the complete test for a legal pose; nothing that passes it is rejected later. Two ways to get
the two sums, with identical results:

- FFT cross-correlation (`Correlator`), used when the orientation has many plausible origins.
- Direct evaluation, used when few origins are plausible. An origin is plausible only if the cell under the center of
  the largest inscribed ball has enough clearance to the nearest blocked cell, which any legal pose must satisfy. Each
  origin tests the shape cells and stops at the first blocked cell. In a dense pack this is far cheaper than an FFT.

## 4. Score: usable space

Goal: pack the current body while leaving as much room as possible for future bodies.

Let `r` be the radius of the smallest body still to be packed (default: half of the smallest bounding box edge in the
current group). A free cell is *usable* if a ball of radius `r` centered there fits without hitting any obstacle—i.e.,
its exact Euclidean distance to the nearest blocked surface (`DistanceTransform.cpp`) is at least `r`.

When we place a body, any usable cell within distance `r` of it loses that clearance and stops being usable. Those
lost cells are `destroyed(s)` (the usable cells inside the body dilated by `r`), so the net space gained is:

    gain(s) = shape cells - destroyed(s)

Higher `gain(s)` means less usable space wasted:
- **Tight pockets & crevices** (narrower than `r`) are already unusable (`usable = 0`), so filling them destroys almost
  nothing (`gain` ≈ full body volume).
- **Walls & neighbor contacts** overlap part of the `r`-shell with existing obstacles, saving usable space compared to
  **open space**, where the full `r`-shell is destroyed (`gain < 0`).
- Because both terms are measured in cells, different body shapes compete on a single scale.

Candidates below `minGain` (a fraction of the body's cells; `0` forbids destroying more usable space than the body's
own volume, filtering out loose placements on top) are discarded. Per box, candidates are sorted by `gain` and thinned
to at most `perCell` entries separated by at least `nmsCm`.

## 5. Passes (`Planner.cpp`)

1. Search every box whose surroundings changed since its last search (all boxes in the first pass).
2. Sort all candidates by gain.
3. Walk down the list and accept a candidate unless it is closer to an accepted one than `2*R_max + 2*r`
   (`R_max` = largest distance from a mesh origin to its farthest vertex). Candidates farther apart than that cannot
   collide or change each other's score, so every accepted candidate is still exact when the others are placed.
4. Nudge the accepted set in parallel (section 6), then stamp it into the occupancy and mark the boxes near the new
   bodies as changed.
5. Repeat until a pass accepts nothing, `maxCount` is reached, or all gains are below `minGain`.

## 6. Nudge (`Nudge.cpp`, `Collision.cpp`)

The lattice pose and the conservative voxels leave gaps of up to a few tenths of a centimeter. Nudge closes them using
exact distances to the neighbor meshes (`TrigGrid`), not voxels.

1. About 200 points are spread over the body surface. The neighbors are the placed bodies, the container and the
   exclusion mesh whose bounding spheres are within reach.
2. Energy = sum over points of `sqrt(distance to the nearest surface)` (concave, so the pull grows as the gap closes
   and a body settles into contact with one side instead of floating between two) + a stiff penalty for points closer
   than `gapCm` to any surface.
3. Hill climb the 6 pose parameters (3 translations, 3 rotations) with steps smaller than `gapCm`, so that no point can
   jump across a surface: distances are unsigned on purpose, because the meshes are not always closed and inside
   cannot be told from outside by distance alone. Total travel is limited to `nudgeMoveCm` and `nudgeRotDeg`, so the
   pose stays in the pocket that the score chose.

## 7. Shrinkwrap (`Shrinkwrap.cpp`)

The morphological closing (dilate, then erode) with a ball of radius `hullCm` of the bodies that are in the container
at the start of the round, without the container wall and without the bodies placed during the round. A free cell
inside the closed hull lies in a pocket between bodies whose mouth is narrower than the ball; the free space between a
body and the container wall, and the open surface of the pack, are outside it. With `hullCm > 0` only origins in
pockets are candidates. This is what keeps small bodies from being laid in a layer along the wall or on top of a large
body: the score alone does not (section 4 note). Off by default.

Note on the score: space next to the wall or hugging one large body is dead space (no ball of radius `r` fits), so a
body placed there destroys almost nothing and gains close to its whole volume. A real cavity larger than `r` scores
lower, because the first body placed in it destroys usable space around itself. The score therefore ranks slivers above
cavities; `hullCm` is the filter that restores the intended target.

## Tools

- `pack config.cfg`: runs the packer.
- `pack_audit config.cfg pack.txt firstBody`: for bodies from `firstBody` on, how many other bodies each touches
  (surface within 0.1 cm), the distance to the nearest body, and wall contact. Exact mesh distances.

## Config keys (`configs/*.cfg`)

`container`, `exclusion`, `meshDir`, `bodies` (comma list of mesh names), `startPack`, `outPack`, `dx`, `rotations`,
`seed`, `usableCm` (default: automatic, section 4), `cellCm`, `perCell`, `nmsCm`, `directMax`, `maxCount`, `minGain`,
`maxPasses`, `maxX` (only origins with x below this), `keepMaxX` (drop start pack bodies at or beyond this x),
`hullCm`, `closeLayers`, `erode`, `nudge` (0 or 1), `nudgeMoveCm`, `nudgeRotDeg`, `nudgeGapCm`, `nudgeReachCm`,
`nudgeIters`.
