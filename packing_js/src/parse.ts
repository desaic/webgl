import * as THREE from "three";

export interface Pose {
  pos: [number, number, number];
  rot: number[]; // row-major 3x3
  scale: number;
}

export interface Inst {
  id: number;
  name: string;
  meshPath: string | null;
  poses: Pose[]; // 1 for static pack, N for trajectory (last = final)
}

function parsePose(t: string[]): Pose | null {
  const ip = t.indexOf("pos");
  const ir = t.indexOf("rot");
  if (ip < 0 || ir < 0) return null;
  const pos: [number, number, number] = [+t[ip + 1], +t[ip + 2], +t[ip + 3]];
  const rot: number[] = [];
  for (let i = 0; i < 9; i++) rot.push(+t[ir + 1 + i]);
  const is = t.indexOf("scale");
  const scale = is >= 0 ? +t[is + 1] : 1;
  if (pos.some(Number.isNaN) || rot.some(Number.isNaN) || Number.isNaN(scale)) return null;
  return { pos, rot, scale };
}

export function isTraj(text: string): boolean {
  return /^Instance\s/m.test(text);
}

export function isNudgeTraj(text: string): boolean {
  return /^row\s+\d+/m.test(text);
}

// Pack file: optional first line = count, then "name pos x y z rot r0..r8 [scale s]"
export function parsePack(text: string): Inst[] {
  const out: Inst[] = [];
  const lines = text.split(/\r?\n/);
  let start = 0;
  if (lines.length && /^\d+\s*$/.test(lines[0].trim())) start = 1;
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const t = trimmed.split(/\s+/);
    if (t.length < 15) continue;
    const pose = parsePose(t);
    if (!pose) continue;
    out.push({ id: out.length, name: t[0], meshPath: null, poses: [pose] });
  }
  return out;
}

// Nudge trails written next to a pack: "row N count", then count pose lines ("pos ... rot ...")
export function parseNudge(text: string): Map<number, Pose[]> {
  const out = new Map<number, Pose[]>();
  let cur: Pose[] | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("row")) {
      cur = [];
      out.set(parseInt(line.split(/\s+/)[1], 10), cur);
    } else if (cur && line.startsWith("pos")) {
      const pose = parsePose(line.split(/\s+/));
      if (pose) cur.push(pose);
    }
  }
  return out;
}

// Trajectory file: "Instance N Mesh path" then Initial/Step/Final lines
export function parseTraj(text: string): Inst[] {
  const out: Inst[] = [];
  let cur: Inst | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("Instance")) {
      const t = line.split(/\s+/);
      const mi = t.indexOf("Mesh");
      const meshPath = mi >= 0 ? t.slice(mi + 1).join(" ") : "";
      const base = meshPath.split(/[\\/]/).pop() || "item";
      cur = {
        id: parseInt(t[1], 10),
        name: base.replace(/\.[^.]+$/, ""),
        meshPath: meshPath || null,
        poses: [],
      };
      out.push(cur);
    } else if (cur && (line.startsWith("Step") || line.startsWith("Final") || line.startsWith("Initial"))) {
      const pose = parsePose(line.split(/\s+/));
      if (pose) {
        if (line.startsWith("Initial")) cur.poses.unshift(pose);
        else cur.poses.push(pose);
      }
    }
  }
  return out.filter((i) => i.poses.length > 0);
}

const _mat = new THREE.Matrix4();

export function applyPoseToObject(obj: THREE.Object3D, p: Pose): void {
  const r = p.rot;
  _mat.set(
    r[0], r[1], r[2], p.pos[0],
    r[3], r[4], r[5], p.pos[1],
    r[6], r[7], r[8], p.pos[2],
    0, 0, 0, 1
  );
  _mat.decompose(obj.position, obj.quaternion, obj.scale);
  obj.scale.setScalar(p.scale);
}

export function placementToPose(p: THREE.Vector3, R: THREE.Matrix4, scale = 1): Pose {
  const e = R.elements;
  return {
    pos: [p.x, p.y, p.z],
    rot: [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]],
    scale,
  };
}

export function poseToRotationMatrix(p: Pose): THREE.Matrix4 {
  const r = p.rot;
  return new THREE.Matrix4().set(
    r[0], r[1], r[2], 0,
    r[3], r[4], r[5], 0,
    r[6], r[7], r[8], 0,
    0, 0, 0, 1
  );
}
