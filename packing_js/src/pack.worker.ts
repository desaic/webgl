import * as THREE from "three";
import { stampOccupancy } from "./array3d";
import { Packer, Placement, PlanParams } from "./packer";
import { RigidBody, buildOrientations, spreadRotations } from "./search";
import { makeContainerOccupancy, voxelizeSolid } from "./voxelize";
import { initWasm } from "./wasm";

export interface SerializedMesh {
  pos: Float32Array;
  index: Uint32Array | null;
}

export interface SerializedPlacement {
  name: string;
  p: [number, number, number];
  R: number[];
}

export interface WorkerRunRequest {
  type: "run";
  envKey: string;
  container: SerializedMesh;
  exclusions: SerializedMesh[];
  items: { name: string; mesh: SerializedMesh }[];
  bodyNames: string[];
  existing: SerializedPlacement[];
  config: {
    dx: number;
    rotations: number;
    hullCm: number;
    nudgeHullCm: number;
    minGain: number;
    outsidePenalty: number;
    erode: number;
    maxX: number;
    cellCm: number;
    maxCount: number;
    maxPasses: number;
    nudge: boolean;
    nudgeMoveCm: number;
    nudgeRotDeg: number;
    nudgeSteps: number;
    closeLayers: number;
    order?: "best" | "leftFirst";
    bodyPick?: "best" | "roundRobin";
    nudgeIgnoreContainer?: boolean;
  };
}

function toGeo(m: SerializedMesh): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(m.pos, 3));
  if (m.index) g.setIndex(new THREE.BufferAttribute(m.index, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

let cachedEnvKey = "";
let cachedContGeo: THREE.BufferGeometry | null = null;
let cachedExGeos: THREE.BufferGeometry[] = [];
let cachedOcc: ReturnType<typeof makeContainerOccupancy> | null = null;

const postLog = (msg: string) => self.postMessage({ type: "log", msg });

let paused = false;
let resumeResolve: (() => void) | null = null;

async function waitIfPaused(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  while (paused) {
    await new Promise<void>((resolve) => {
      resumeResolve = resolve;
    });
  }
}

self.onmessage = async (e: MessageEvent<WorkerRunRequest | { type: "pause"; paused: boolean }>) => {
  const req = e.data;
  if (req.type === "pause") {
    paused = req.paused;
    if (!paused && resumeResolve) {
      const r = resumeResolve;
      resumeResolve = null;
      r();
    }
    return;
  }
  if (req.type !== "run") return;
  paused = false;

  try {
    const t0 = performance.now();
    const cfg = req.config;
    const wasmOk = await initWasm();
    postLog(`Worker: Kernels ${wasmOk ? "WASM (SIMD + pocketfft)" : "Pure JS fallback"}`);

    if (cachedOcc && cachedEnvKey === req.envKey && cachedContGeo) {
      postLog("Using cached container & exclusions occupancy");
    } else {
      postLog("Voxelizing container & exclusions...");
      cachedContGeo = toGeo(req.container);
      cachedOcc = makeContainerOccupancy(cachedContGeo, cfg.dx, 0);
      cachedExGeos = [];
      for (const ex of req.exclusions) {
        const eg = toGeo(ex);
        cachedExGeos.push(eg);
        stampOccupancy(cachedOcc, voxelizeSolid(eg, null, cfg.dx, 0));
      }
      cachedEnvKey = req.envKey;
      let freeVox = 0;
      for (let i = 0; i < cachedOcc.vox.data.length; i++) if (!cachedOcc.vox.data[i]) freeVox++;
      postLog(`Container + exclusions voxelized in ${((performance.now() - t0) / 1000).toFixed(2)}s (${freeVox} free voxels)`);
    }

    const occ = {
      offset: [...cachedOcc.offset] as [number, number, number],
      dx: cachedOcc.dx,
      vox: cachedOcc.vox.clone(),
    };

    const geoMap = new Map<string, { geo: THREE.BufferGeometry; maxRadius: number }>();
    for (const item of req.items) {
      const geo = toGeo(item.mesh);
      geoMap.set(item.name, { geo, maxRadius: geo.boundingSphere!.radius });
    }

    const bodies: RigidBody[] = [];
    let usable = Infinity;
    for (const name of req.bodyNames) {
      const entry = geoMap.get(name);
      if (!entry) throw new Error(`Missing geometry for body ${name}`);
      const sz = entry.geo.boundingBox!.getSize(new THREE.Vector3());
      usable = Math.min(usable, 0.5 * Math.min(sz.x, sz.y, sz.z));
      bodies.push({ name, geo: entry.geo, maxRadius: entry.maxRadius, orientations: [] });
    }

    const rots = spreadRotations(cfg.rotations, 1);
    for (const b of bodies) buildOrientations(b, rots, cfg.dx, usable, cfg.closeLayers);
    postLog(`Built ${bodies.length} bodies x ${cfg.rotations} rotations (usable=${usable.toFixed(2)}cm)`);

    const packer = new Packer(occ, bodies);
    packer.addStatic(cachedContGeo, 1e9, undefined, undefined, true);
    for (const eg of cachedExGeos) packer.addStatic(eg, 1e9);

    for (const ex of req.existing) {
      const entry = geoMap.get(ex.name);
      if (!entry) continue;
      const pl: Placement = {
        name: ex.name,
        p: new THREE.Vector3(ex.p[0], ex.p[1], ex.p[2]),
        R: new THREE.Matrix4().fromArray(ex.R),
      };
      packer.addExisting(entry.geo, entry.maxRadius, pl, cfg.erode, cfg.closeLayers);
    }
    if (req.existing.length > 0) {
      postLog(`Stamped ${req.existing.length} existing fruits`);
    }

    let maxR = 0;
    for (const b of bodies) maxR = Math.max(maxR, b.maxRadius);
    const params: PlanParams = {
      cellCm: cfg.cellCm,
      maxCount: cfg.maxCount,
      minGain: cfg.minGain,
      maxPasses: cfg.maxPasses,
      search: {
        usableCm: usable,
        perCell: 64,
        nmsCm: 2 * maxR + 2 * usable,
        directMax: 20000,
        maxX: cfg.maxX,
        hullCm: cfg.hullCm,
        attract: true,
        outsidePenalty: cfg.outsidePenalty,
      },
      nudge: cfg.nudge,
      nudgeHullCm: cfg.nudgeHullCm,
      nudgeMoveCm: cfg.nudgeMoveCm,
      nudgeRotDeg: cfg.nudgeRotDeg,
      nudgeSteps: cfg.nudgeSteps,
      closeLayers: cfg.closeLayers,
      erode: cfg.erode,
      order: cfg.order ?? "best",
      bodyPick: cfg.bodyPick ?? "best",
      nudgeIgnoreContainer: cfg.nudgeIgnoreContainer ?? false,
    };

    const placed = await packer.run(
      params,
      postLog,
      waitIfPaused,
      (pl) => {
        const sp: SerializedPlacement = {
          name: pl.name,
          p: [pl.p.x, pl.p.y, pl.p.z],
          R: pl.R.toArray(),
        };
        self.postMessage({ type: "placed", item: sp });
      },
      (name, pose) => {
        if (!pose) {
          self.postMessage({ type: "nudge", item: null });
        } else {
          const sp: SerializedPlacement = {
            name,
            p: [pose.p.x, pose.p.y, pose.p.z],
            R: pose.R.toArray(),
          };
          self.postMessage({ type: "nudge", item: sp });
        }
      }
    );
    const out: SerializedPlacement[] = placed.map((pl) => ({
      name: pl.name,
      p: [pl.p.x, pl.p.y, pl.p.z],
      R: pl.R.toArray(),
    }));
    self.postMessage({ type: "done", placed: out, elapsedSec: (performance.now() - t0) / 1000 });
  } catch (err: any) {
    self.postMessage({ type: "error", message: err?.message || String(err) });
  }
};
