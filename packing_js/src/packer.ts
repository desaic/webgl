import * as THREE from "three";
import { Occupancy, Vec3i, cropOccupancy, stampOccupancy } from "./array3d";
import { Pose, StaticCollider, pbdNudge } from "./pbd";
import { Candidate, RigidBody, SearchParams, searchBox, searchFirstFitBox, searchMargin } from "./search";
import { makeDepthField } from "./shrinkwrap";
import { erodeSolid, voxelizeSolid } from "./voxelize";

export interface Placement {
  name: string;
  R: THREE.Matrix4;
  p: THREE.Vector3;
}

export interface PlanParams {
  cellCm: number;
  maxCount: number;
  minGain: number;
  maxPasses: number;
  search: SearchParams;
  nudge: boolean;
  nudgeHullCm: number;
  nudgeMoveCm: number;
  nudgeRotDeg: number;
  nudgeSteps: number;
  closeLayers: number;
  erode: number;
  order?: "best" | "leftFirst";
  bodyPick?: "best" | "roundRobin";
  nudgeIgnoreContainer?: boolean;
}

interface SubBox {
  lo: Vec3i;
  hi: Vec3i;
  cands: Candidate[];
  dirty: boolean;
}

export class Packer {
  occ: Occupancy;
  bodiesOcc: Occupancy;
  bodies: RigidBody[];
  colliders: StaticCollider[] = [];
  placed: Placement[] = [];
  trails: Pose[][] = [];
  gains: number[] = [];
  private boxes: SubBox[] = [];

  constructor(occ: Occupancy, bodies: RigidBody[]) {
    this.occ = occ;
    this.bodies = bodies;
    this.bodiesOcc = {
      offset: [...occ.offset] as Vec3i,
      dx: occ.dx,
      vox: occ.vox.clone(),
    };
    this.bodiesOcc.vox.data.fill(0);
  }

  addExisting(geo: THREE.BufferGeometry, radius: number, pl: Placement, erode: number, closeLayers: number): void {
    const mat = pl.R.clone().setPosition(pl.p);
    const s = voxelizeSolid(geo, mat, this.occ.dx, closeLayers);
    erodeSolid(s, erode);
    stampOccupancy(this.occ, s);
    stampOccupancy(this.bodiesOcc, s);
    this.addStatic(geo, radius, pl.R, pl.p);
  }

  addStatic(geo: THREE.BufferGeometry, radius: number, R = new THREE.Matrix4(), p = new THREE.Vector3(), isContainer = false): void {
    const mat = R.clone().setPosition(p);
    const inv = mat.clone().invert();
    const quat = new THREE.Quaternion().setFromRotationMatrix(R);
    const box = new THREE.Box3().setFromCenterAndSize(p, new THREE.Vector3(radius * 2, radius * 2, radius * 2));
    if (radius >= 1e6) {
      geo.computeBoundingBox();
      box.copy(geo.boundingBox!).applyMatrix4(mat);
    }
    this.colliders.push({ geo, pos: p.clone(), quat, mat, inv, box, radius, isContainer });
  }

  private makeBoxes(params: PlanParams): void {
    this.boxes = [];
    const step = Math.max(1, Math.floor(params.cellCm / this.occ.dx));
    const { nx, ny, nz } = this.occ.vox;
    for (let z = 0; z < nz; z += step)
      for (let y = 0; y < ny; y += step)
        for (let x = 0; x < nx; x += step) {
          const lo: Vec3i = [this.occ.offset[0] + x, this.occ.offset[1] + y, this.occ.offset[2] + z];
          const hi: Vec3i = [
            Math.min(lo[0] + step, this.occ.offset[0] + nx),
            Math.min(lo[1] + step, this.occ.offset[1] + ny),
            Math.min(lo[2] + step, this.occ.offset[2] + nz),
          ];
          if (lo[0] * this.occ.dx >= params.search.maxX) continue;
          this.boxes.push({ lo, hi, cands: [], dirty: true });
        }
  }

  private markDirty(lo: Vec3i, hi: Vec3i, params: PlanParams): void {
    const r = Math.max(params.search.usableCm, params.search.hullCm);
    const reach = searchMargin(this.bodies) + Math.ceil(r / this.occ.dx) + 1;
    for (const b of this.boxes) {
      if (
        lo[0] - reach < b.hi[0] && hi[0] + reach > b.lo[0] &&
        lo[1] - reach < b.hi[1] && hi[1] + reach > b.lo[1] &&
        lo[2] - reach < b.hi[2] && hi[2] + reach > b.lo[2]
      ) {
        b.dirty = true;
      }
    }
  }

  private async placeCandidate(
    c: Candidate,
    minR: number,
    params: PlanParams,
    onLog?: (msg: string) => void,
    onYield?: () => Promise<void>,
    onPlaced?: (pl: Placement) => void,
    onActivePose?: (name: string, pose: Pose | null) => void
  ): Promise<void> {
    const body = this.bodies[c.body];
    const normGain = c.gain / body.orientations[c.orient].shapeCells;
    const start: Pose = {
      R: body.orientations[c.orient].R.clone(),
      p: new THREE.Vector3(c.shift[0] * this.occ.dx, c.shift[1] * this.occ.dx, c.shift[2] * this.occ.dx),
    };
    let finalPose = start;
    let trail: Pose[] = [start];

    if (params.nudge) {
      onLog?.(`  nudging ${body.name} from (${start.p.x.toFixed(1)}, ${start.p.y.toFixed(1)}, ${start.p.z.toFixed(1)})...`);
      onActivePose?.(body.name, start);
      if (onYield) await onYield();
      const near = this.colliders.filter(
        (col) =>
          (!col.isContainer || !params.nudgeIgnoreContainer) &&
          (col.radius >= 1e5 || col.pos.distanceTo(start.p) < col.radius + body.maxRadius + params.nudgeMoveCm + 1)
      );
      const hull = params.nudgeHullCm > 0 ? params.nudgeHullCm : 0.5 * minR;
      const rad = body.maxRadius + params.nudgeMoveCm + 3 * hull + 2;
      const lo: Vec3i = [
        Math.floor((start.p.x - rad) / this.occ.dx),
        Math.floor((start.p.y - rad) / this.occ.dx),
        Math.floor((start.p.z - rad) / this.occ.dx),
      ];
      const hi: Vec3i = [
        Math.ceil((start.p.x + rad) / this.occ.dx),
        Math.ceil((start.p.y + rad) / this.occ.dx),
        Math.ceil((start.p.z + rad) / this.occ.dx),
      ];
      const occCrop = cropOccupancy(this.occ, lo, hi, 1);
      const depth = makeDepthField(cropOccupancy(this.bodiesOcc, lo, hi, 0), lo, this.occ.dx, hull, occCrop);
      const res = pbdNudge(
        body.geo,
        body.maxRadius,
        near,
        start,
        depth,
        params.nudgeMoveCm,
        params.nudgeRotDeg,
        params.nudgeSteps,
        (pose) => onActivePose?.(body.name, pose)
      );
      finalPose = res.pose;
      trail = res.trail;
    }

    const mat = finalPose.R.clone().setPosition(finalPose.p);
    const s = voxelizeSolid(body.geo, mat, this.occ.dx, params.closeLayers);
    erodeSolid(s, params.erode);
    stampOccupancy(this.occ, s);
    stampOccupancy(this.bodiesOcc, s);
    this.addStatic(body.geo, body.maxRadius, finalPose.R, finalPose.p);
    const pl: Placement = { name: body.name, R: finalPose.R, p: finalPose.p };
    this.placed.push(pl);
    this.trails.push(trail);
    this.gains.push(normGain);
    onActivePose?.(body.name, null);
    onPlaced?.(pl);
    onLog?.(
      `  placed #${this.placed.length} ${body.name} at (${finalPose.p.x.toFixed(1)}, ${finalPose.p.y.toFixed(1)}, ${finalPose.p.z.toFixed(1)}) gain=${normGain.toFixed(3)}`
    );
    this.markDirty(s.offset, [s.offset[0] + s.vox.nx, s.offset[1] + s.vox.ny, s.offset[2] + s.vox.nz], params);
    if (onYield) await onYield();
  }

  async run(
    params: PlanParams,
    onLog?: (msg: string) => void,
    onYield?: () => Promise<void>,
    onPlaced?: (pl: Placement) => void,
    onActivePose?: (name: string, pose: Pose | null) => void
  ): Promise<Placement[]> {
    this.makeBoxes(params);
    let maxR = 0, minR = Infinity;
    for (const b of this.bodies) {
      maxR = Math.max(maxR, b.maxRadius);
      minR = Math.min(minR, b.maxRadius);
    }

    if (params.order === "leftFirst") {
      this.boxes.sort((a, b) => a.lo[0] - b.lo[0] || a.lo[1] - b.lo[1] || a.lo[2] - b.lo[2]);
      onLog?.(`Greedy left-first: ${this.boxes.length} boxes`);
      let lastReport = performance.now();
      for (let i = 0; i < this.boxes.length && this.placed.length < params.maxCount; ) {
        const b = this.boxes[i];
        if (!b.dirty) {
          i++;
          continue;
        }
        b.cands = [];
        const bodyOrder =
          params.bodyPick === "roundRobin"
            ? Array.from({ length: this.bodies.length }, (_, k) => (this.placed.length + k) % this.bodies.length)
            : undefined;
        const cand = searchFirstFitBox(this.occ, this.bodies, b.lo, b.hi, params.search, params.minGain, bodyOrder);
        b.dirty = false;
        if (cand) {
          await this.placeCandidate(cand, minR, params, onLog, onYield, onPlaced, onActivePose);
          // Re-check from earliest dirty box in case neighbors reopened, else stay on current box
          const firstDirty = this.boxes.findIndex((bx) => bx.dirty);
          i = firstDirty >= 0 && firstDirty < i ? firstDirty : i;
          continue;
        }
        if (performance.now() - lastReport > 1500) {
          onLog?.(`  scanned box ${i + 1}/${this.boxes.length} (placed ${this.placed.length})...`);
          lastReport = performance.now();
        }
        if (onYield) await onYield();
        i++;
      }
      return this.placed;
    }

    for (let pass = 0; pass < params.maxPasses && this.placed.length < params.maxCount; pass++) {
      const t0 = performance.now();
      const dirtyTotal = this.boxes.reduce((n, b) => n + (b.dirty ? 1 : 0), 0);
      if (dirtyTotal === 0) break;
      onLog?.(`pass ${pass}: searching ${dirtyTotal} boxes...`);
      let searched = 0;
      let lastReport = performance.now();
      for (const b of this.boxes) {
        if (!b.dirty) continue;
        b.cands = searchBox(this.occ, this.bodiesOcc, this.bodies, b.lo, b.hi, params.search);
        b.dirty = false;
        searched++;
        if (performance.now() - lastReport > 1500) {
          onLog?.(`  pass ${pass}: searched ${searched}/${dirtyTotal} boxes...`);
          lastReport = performance.now();
        }
        if (onYield) await onYield();
      }

      const all: Candidate[] = [];
      let rawCands = 0;
      let bestRawNorm = -Infinity;
      for (const b of this.boxes) {
        rawCands += b.cands.length;
        for (const c of b.cands) {
          const norm = c.gain / this.bodies[c.body].orientations[c.orient].shapeCells;
          if (norm > bestRawNorm) bestRawNorm = norm;
          if (c.gain >= params.minGain * this.bodies[c.body].orientations[c.orient].shapeCells) all.push(c);
        }
      }
      if (all.length === 0) {
        onLog?.(
          rawCands === 0
            ? `pass ${pass}: 0 valid placements fit inside maxX < ${params.search.maxX}`
            : `pass ${pass}: ${rawCands} raw candidates, 0 >= minGain (${params.minGain}); best score = ${bestRawNorm.toFixed(3)}`
        );
      }
      all.sort((a, b) => b.gain - a.gain);

      const sep = (2 * maxR + 2 * params.search.usableCm) / this.occ.dx;
      const bucket = Math.max(1, Math.floor(sep));
      const hash = new Map<string, Vec3i[]>();
      const accepted: Candidate[] = [];
      for (const c of all) {
        if (this.placed.length + accepted.length >= params.maxCount) break;
        const bx = Math.floor(c.shift[0] / bucket);
        const by = Math.floor(c.shift[1] / bucket);
        const bz = Math.floor(c.shift[2] / bucket);
        let clash = false;
        for (let dx = -1; dx <= 1 && !clash; dx++)
          for (let dy = -1; dy <= 1 && !clash; dy++)
            for (let dz = -1; dz <= 1 && !clash; dz++) {
              const list = hash.get(`${bx + dx},${by + dy},${bz + dz}`);
              if (!list) continue;
              for (const p of list) {
                if (Math.hypot(c.shift[0] - p[0], c.shift[1] - p[1], c.shift[2] - p[2]) < sep) {
                  clash = true;
                  break;
                }
              }
            }
        if (clash) continue;
        const k = `${bx},${by},${bz}`;
        if (!hash.has(k)) hash.set(k, []);
        hash.get(k)!.push(c.shift);
        accepted.push(c);
      }

      onLog?.(`pass ${pass}: ${accepted.length} candidate(s) accepted from ${all.length} above minGain`);

      for (const c of accepted) {
        await this.placeCandidate(c, minR, params, onLog, onYield, onPlaced, onActivePose);
      }

      const sec = ((performance.now() - t0) / 1000).toFixed(2);
      onLog?.(`pass ${pass}: ${searched} boxes, ${accepted.length} placed (total ${this.placed.length}), ${sec}s`);
      await new Promise((r) => setTimeout(r, 0));
      if (accepted.length === 0) break;
    }
    return this.placed;
  }
}
