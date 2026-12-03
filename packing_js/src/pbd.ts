import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { DepthField } from "./shrinkwrap";

export interface StaticCollider {
  geo: THREE.BufferGeometry;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  mat: THREE.Matrix4;
  inv: THREE.Matrix4;
  box: THREE.Box3;
  radius: number;
  isContainer?: boolean;
}

export interface Pose {
  p: THREE.Vector3;
  R: THREE.Matrix4;
}

const bvhs = new WeakMap<THREE.BufferGeometry, MeshBVH>();
const sampleCache = new WeakMap<THREE.BufferGeometry, THREE.Vector3[]>();

export function bvhOf(g: THREE.BufferGeometry): MeshBVH {
  let b = bvhs.get(g);
  if (!b) {
    b = new MeshBVH(g);
    bvhs.set(g, b);
  }
  return b;
}

// Curvature-adaptive surface sampling (ridge/fin vertices + area-weighted fill)
export function adaptiveSamples(g: THREE.BufferGeometry, nRidge = 140, nArea = 60): THREE.Vector3[] {
  let s = sampleCache.get(g);
  if (s) return s;
  const pos = g.getAttribute("position");
  if (!g.getAttribute("normal")) g.computeVertexNormals();
  const norm = g.getAttribute("normal");
  const idx = g.getIndex();
  const nt = (idx ? idx.count : pos.count) / 3;
  const vi = (t: number, k: number) => (idx ? idx.getX(t * 3 + k) : t * 3 + k);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const fn = new THREE.Vector3();
  const vn = new THREE.Vector3();
  const sharp = new Float32Array(pos.count);
  const cum = new Float64Array(nt);
  let total = 0;

  for (let t = 0; t < nt; t++) {
    const i0 = vi(t, 0), i1 = vi(t, 1), i2 = vi(t, 2);
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1).sub(a);
    c.fromBufferAttribute(pos, i2).sub(a);
    fn.crossVectors(b, c);
    const area2 = fn.length();
    total += area2 * 0.5;
    cum[t] = total;
    if (area2 > 1e-10) {
      fn.divideScalar(area2);
      for (const id of [i0, i1, i2]) {
        vn.fromBufferAttribute(norm, id);
        const curv = 1 - Math.abs(fn.dot(vn));
        if (curv > sharp[id]) sharp[id] = curv;
      }
    }
  }

  const order = Array.from({ length: pos.count }, (_, i) => i).sort((i, j) => sharp[j] - sharp[i]);
  s = [];
  for (let i = 0; i < Math.min(pos.count, nRidge); i++) {
    s.push(new THREE.Vector3().fromBufferAttribute(pos, order[i]));
  }

  let seed = 13374242;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < nArea && total > 0; i++) {
    const target = rnd() * total;
    let lo = 0, hi = nt - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    a.fromBufferAttribute(pos, vi(lo, 0));
    b.fromBufferAttribute(pos, vi(lo, 1));
    c.fromBufferAttribute(pos, vi(lo, 2));
    let u = rnd(), v = rnd();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    s.push(a.clone().addScaledVector(b.clone().sub(a), u).addScaledVector(c.clone().sub(a), v));
  }
  sampleCache.set(g, s);
  return s;
}

const _ray = new THREE.Ray();
const RAY_DIRS = [
  new THREE.Vector3(1, 0.1234, 0.0567).normalize(),
  new THREE.Vector3(0.0789, 1, 0.1357).normalize(),
  new THREE.Vector3(0.0246, 0.0913, 1).normalize(),
];
function insideByRays(bvh: MeshBVH, p: THREE.Vector3): boolean {
  let votes = 0;
  for (const d of RAY_DIRS) {
    _ray.set(p, d);
    if (bvh.raycast(_ray, THREE.DoubleSide).length % 2 === 1) votes++;
  }
  return votes >= 2;
}

const _hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
const _wp = new THREE.Vector3();
const _p = new THREE.Vector3();
const _ra = new THREE.Vector3();
const _c1 = new THREE.Vector3();
const _dp = new THREE.Vector3();
const _dq = new THREE.Quaternion();
const _mat = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _grad = new THREE.Vector3();
const _probe = new THREE.Vector3();

function applyRotDelta(q: THREE.Quaternion, dw: THREE.Vector3) {
  const len = dw.length();
  if (len < 1e-8) return;
  _dq.setFromAxisAngle(dw.clone().divideScalar(len), len);
  q.premultiply(_dq).normalize();
}

// XPBD rigid-body nudge: pulls surface samples toward DepthField pocket SDF while resolving BVH collisions
export function pbdNudge(
  geo: THREE.BufferGeometry,
  radius: number,
  near: StaticCollider[],
  start: Pose,
  depth: DepthField,
  maxMoveCm = 2.5,
  maxRotDeg = 20,
  steps = 20,
  onStep?: (pose: Pose, step: number) => void
): { pose: Pose; trail: Pose[] } {
  const pos = start.p.clone();
  const startQuat = new THREE.Quaternion().setFromRotationMatrix(start.R);
  const quat = startQuat.clone();
  const prevPos = pos.clone();
  const prevQuat = quat.clone();
  const vel = new THREE.Vector3();
  const angVel = new THREE.Vector3();
  const m = Math.max(0.1, radius * radius * radius * 0.01);
  const invMass = 1 / m;
  const invI = 1 / (0.4 * m * radius * radius);
  const samples = adaptiveSamples(geo);
  const bvhA = bvhOf(geo);
  const boxA = new THREE.Box3();
  const maxRotRad = (maxRotDeg * Math.PI) / 180;
  const dt = 1 / 60;
  const eps = depth.dx * 0.5;
  const trail: Pose[] = [{ p: pos.clone(), R: new THREE.Matrix4().makeRotationFromQuaternion(quat) }];
  onStep?.(trail[0], -1);

  for (let step = 0; step < steps; step++) {
    prevPos.copy(pos);
    prevQuat.copy(quat);

    // 1. Pocket SDF gradient pull on surface samples
    if (!depth.empty) {
      _mat.makeRotationFromQuaternion(quat).setPosition(pos);
      for (let i = 0; i < samples.length; i += 4) {
        _wp.copy(samples[i]).applyMatrix4(_mat);
        const gx = (depth.at(_probe.set(_wp.x + eps, _wp.y, _wp.z)) - depth.at(_probe.set(_wp.x - eps, _wp.y, _wp.z))) / (2 * eps);
        const gy = (depth.at(_probe.set(_wp.x, _wp.y + eps, _wp.z)) - depth.at(_probe.set(_wp.x, _wp.y - eps, _wp.z))) / (2 * eps);
        const gz = (depth.at(_probe.set(_wp.x, _wp.y, _wp.z + eps)) - depth.at(_probe.set(_wp.x, _wp.y, _wp.z - eps))) / (2 * eps);
        _grad.set(gx, gy, gz).multiplyScalar(15 / Math.max(1, samples.length / 4));
        _ra.copy(_wp).sub(pos);
        vel.addScaledVector(_grad, invMass * dt);
        angVel.addScaledVector(_c1.crossVectors(_ra, _grad), invI * dt);
      }
    }

    vel.multiplyScalar(0.92);
    angVel.multiplyScalar(0.90);
    pos.addScaledVector(vel, dt);
    applyRotDelta(quat, _c1.copy(angVel).multiplyScalar(dt));

    // 2. BVH contact resolution against nearby static colliders
    for (let it = 0; it < 2; it++) {
      boxA.min.set(pos.x - radius, pos.y - radius, pos.z - radius);
      boxA.max.set(pos.x + radius, pos.y + radius, pos.z + radius);
      _mat.makeRotationFromQuaternion(quat).setPosition(pos);
      _inv.copy(_mat).invert();

      for (const obs of near) {
        if (!boxA.intersectsBox(obs.box)) continue;
        const bvhObs = bvhOf(obs.geo);
        let bestDepth = 0;
        const bestWp = new THREE.Vector3();
        const bestWn = new THREE.Vector3();

        if (obs.isContainer) {
          // Keep fruit inside the enclosing container: push any protruding sample inward
          for (const lp of samples) {
            _wp.copy(lp).applyMatrix4(_mat);
            _p.copy(_wp).applyMatrix4(obs.inv);
            if (insideByRays(bvhObs, _p)) continue;
            const hit = bvhObs.closestPointToPoint(_p, _hit, 0, radius * 2);
            if (!hit) continue;
            if (hit.distance > bestDepth) {
              bestDepth = hit.distance;
              bestWp.copy(_wp);
              bestWn.copy(hit.point).sub(_p);
              if (bestWn.lengthSq() > 1e-10) bestWn.transformDirection(obs.mat).normalize();
            }
          }
        } else {
          for (const lp of samples) {
            _wp.copy(lp).applyMatrix4(_mat);
            if (!obs.box.containsPoint(_wp)) continue;
            _p.copy(_wp).applyMatrix4(obs.inv);
            const hit = bvhObs.closestPointToPoint(_p, _hit, 0, radius);
            if (!hit || !insideByRays(bvhObs, _p)) continue;
            if (hit.distance > bestDepth) {
              bestDepth = hit.distance;
              bestWp.copy(_wp);
              bestWn.copy(hit.point).sub(_p);
              if (bestWn.lengthSq() < 1e-10) bestWn.copy(pos).sub(obs.pos);
              else bestWn.transformDirection(obs.mat);
              bestWn.normalize();
            }
          }
          for (const lp of adaptiveSamples(obs.geo)) {
            _wp.copy(lp).applyMatrix4(obs.mat);
            if (!boxA.containsPoint(_wp)) continue;
            _p.copy(_wp).applyMatrix4(_inv);
            const hit = bvhA.closestPointToPoint(_p, _hit, 0, obs.radius);
            if (!hit || !insideByRays(bvhA, _p)) continue;
            if (hit.distance > bestDepth) {
              bestDepth = hit.distance;
              bestWp.copy(_wp);
              bestWn.copy(_p).sub(hit.point);
              if (bestWn.lengthSq() < 1e-10) bestWn.copy(pos).sub(obs.pos);
              else bestWn.transformDirection(_mat);
              bestWn.normalize();
            }
          }
        }

        if (bestDepth > 1e-4) {
          _ra.copy(bestWp).sub(pos);
          _c1.crossVectors(_ra, bestWn);
          const wA = invMass + invI * _c1.lengthSq();
          if (wA > 1e-10) {
            _dp.copy(bestWn).multiplyScalar(bestDepth / wA);
            pos.addScaledVector(_dp, invMass);
            applyRotDelta(quat, _c1.crossVectors(_ra, _dp).multiplyScalar(invI));
          }
        }
      }
    }

    // Clamp translation and rotation to budget
    _dp.copy(pos).sub(start.p);
    const dMove = _dp.length();
    if (dMove > maxMoveCm) pos.copy(start.p).addScaledVector(_dp, maxMoveCm / dMove);
    const ang = quat.angleTo(startQuat);
    if (ang > maxRotRad) quat.slerpQuaternions(startQuat, quat, maxRotRad / ang);

    vel.copy(pos).sub(prevPos).multiplyScalar(1 / dt);
    const dq = quat.clone().multiply(prevQuat.clone().invert());
    if (dq.w < 0) dq.set(-dq.x, -dq.y, -dq.z, -dq.w);
    const a2 = 2 * Math.acos(Math.min(1, Math.max(-1, dq.w)));
    const sh = Math.sqrt(Math.max(0, 1 - dq.w * dq.w));
    if (sh > 1e-6) angVel.set(dq.x / sh, dq.y / sh, dq.z / sh).multiplyScalar(a2 / dt);
    else angVel.set(0, 0, 0);

    const stepPose: Pose = { p: pos.clone(), R: new THREE.Matrix4().makeRotationFromQuaternion(quat) };
    trail.push(stepPose);
    onStep?.(stepPose, step);
  }

  return { pose: { p: pos, R: new THREE.Matrix4().makeRotationFromQuaternion(quat) }, trail };
}
