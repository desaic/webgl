import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { Culler, decimate } from "./cull";
import { Placement } from "./packer";
import type { SerializedMesh, SerializedPlacement, WorkerRunRequest } from "./pack.worker";
import {
  Inst,
  Pose,
  applyPoseToObject,
  isNudgeTraj,
  isTraj,
  parseNudge,
  parsePack,
  parseTraj,
  placementToPose,
  poseToRotationMatrix,
} from "./parse";
import { ConfigEntry, DEFAULT_CONFIG, PackConfig, ProjectStore, loadLastDirHandle, normalizeConfig } from "./project";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const logEl = $("log");
function log(msg: string) {
  logEl.textContent += msg + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}

// ---- Three.js Scene (faded light mode) ----
const host = $("view");
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setClearColor(0xe7ebf0);
host.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100000);
camera.up.set(0, 0, 1);
camera.position.set(-280, -140, 40);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(-225, -40, -45);
controls.zoomToCursor = true;
controls.screenSpacePanning = true;
controls.zoomSpeed = 1.4;
controls.update();

scene.add(new THREE.HemisphereLight(0xf6f8fb, 0x9aa4b2, 1.35));
const dl = new THREE.DirectionalLight(0xffffff, 1.15);
camera.add(dl);
dl.position.set(0.4, 0.6, 1);
scene.add(camera);

const contGroup = new THREE.Group();
const existingGroup = new THREE.Group();
const packedGroup = new THREE.Group();
const nudgeMat = new THREE.MeshStandardMaterial({ color: 0xd9822b, roughness: 0.55 });
const nudgeMesh = new THREE.Mesh(new THREE.BufferGeometry(), nudgeMat);
nudgeMesh.visible = false;
scene.add(contGroup, existingGroup, packedGroup, nudgeMesh);

// ---- Scene Items, Culling & Mesh Simplification ----
interface SceneItem {
  id: number;
  name: string;
  group: "existing" | "packed";
  mesh: THREE.Mesh;
  fullGeo: THREE.BufferGeometry;
  radius: number;
  poses: Pose[]; // last pose is the final/resting pose
}

const sceneItems: SceneItem[] = [];
let selectedItem: SceneItem | null = null;
let selectedOrigMat: THREE.Material | THREE.Material[] | null = null;
let selectedHighlightMat: THREE.MeshStandardMaterial | null = null;

const culler = new Culler();
culler.cellSize = 20;
const lowGeoCache = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
const LOD_PX = 80;
const LOD_CELLS = 14;
const CULL_INTERVAL_MS = 150;

let cullOn = $<HTMLInputElement>("gridCullCb").checked;
let simplifyOn = $<HTMLInputElement>("simplifyCb").checked;
let cullForce = true;
let cullLast = 0;
let cullTimer = 0;

function requestCull(immediate = false) {
  if (immediate) {
    cullForce = true;
    clearTimeout(cullTimer);
    cullTimer = 0;
    runCullAndLod();
    return;
  }
  const now = performance.now();
  if (now - cullLast >= CULL_INTERVAL_MS) {
    cullForce = false;
    cullLast = now;
    clearTimeout(cullTimer);
    cullTimer = 0;
    runCullAndLod();
  } else if (!cullTimer) {
    cullTimer = window.setTimeout(() => {
      cullTimer = 0;
      cullForce = true;
      runCullAndLod();
    }, CULL_INTERVAL_MS - (now - cullLast) + 10);
  }
}

function getLowGeo(full: THREE.BufferGeometry): THREE.BufferGeometry {
  let lg = lowGeoCache.get(full);
  if (!lg) {
    lg = decimate(full, LOD_CELLS);
    lowGeoCache.set(full, lg);
  }
  return lg;
}

function runCullAndLod() {
  cullLast = performance.now();
  cullForce = false;

  const statsEl = $("viewStats");
  if (sceneItems.length === 0) {
    statsEl.hidden = true;
    return;
  }

  const activeItems = sceneItems.filter(
    (it) => (it.group === "existing" ? existingGroup.visible : packedGroup.visible)
  );

  const draw = culler.run(
    activeItems.map((it) => ({
      pos: it.mesh.position,
      radius: it.radius * it.mesh.scale.x,
      keep: it === selectedItem,
    })),
    camera,
    cullOn
  );

  const camPos = camera.position;
  const pxPerUnit =
    Math.max(1, renderer.domElement.clientHeight) /
    (2 * Math.tan((camera.fov * Math.PI) / 360));

  let drawn = 0;
  let simplified = 0;

  for (let i = 0; i < activeItems.length; i++) {
    const it = activeItems[i];
    const vis = draw[i];
    it.mesh.visible = vis;
    if (!vis) continue;
    drawn++;

    let targetGeo = it.fullGeo;
    if (simplifyOn && it !== selectedItem) {
      const dist = Math.max(1e-3, it.mesh.position.distanceTo(camPos));
      const screenRadius = (it.radius * it.mesh.scale.x * pxPerUnit) / dist;
      if (screenRadius < LOD_PX) {
        targetGeo = getLowGeo(it.fullGeo);
        simplified++;
      }
    }
    if (it.mesh.geometry !== targetGeo) {
      it.mesh.geometry = targetGeo;
    }
  }

  const parts: string[] = [];
  if (cullOn) parts.push(`${drawn} / ${activeItems.length} drawn`);
  else parts.push(`${activeItems.length} items`);
  if (simplifyOn) parts.push(`${simplified} simplified`);
  statsEl.textContent = parts.join(" · ");
  statsEl.hidden = false;
}

controls.addEventListener("change", () => requestCull(false));

$<HTMLInputElement>("showContainerCb").onchange = (e) => {
  contGroup.visible = (e.target as HTMLInputElement).checked;
};
$<HTMLInputElement>("showExistingCb").onchange = (e) => {
  existingGroup.visible = (e.target as HTMLInputElement).checked;
  requestCull(true);
};
$<HTMLInputElement>("showPackedCb").onchange = (e) => {
  packedGroup.visible = (e.target as HTMLInputElement).checked;
  requestCull(true);
};
$<HTMLInputElement>("gridCullCb").onchange = (e) => {
  cullOn = (e.target as HTMLInputElement).checked;
  requestCull(true);
};
$<HTMLInputElement>("simplifyCb").onchange = (e) => {
  simplifyOn = (e.target as HTMLInputElement).checked;
  requestCull(true);
};
$("toggleSidebarBtn").onclick = () => {
  $("panel").classList.toggle("hidden");
  $("panelResizer").classList.toggle("hidden");
};

function fitView() {
  const box = new THREE.Box3();
  if (contGroup.visible && contGroup.children.length) box.expandByObject(contGroup);
  for (const it of sceneItems) {
    const grpVis = it.group === "existing" ? existingGroup.visible : packedGroup.visible;
    if (!grpVis) continue;
    if (!it.fullGeo.boundingBox) it.fullGeo.computeBoundingBox();
    it.mesh.updateMatrixWorld(true);
    box.union(it.fullGeo.boundingBox!.clone().applyMatrix4(it.mesh.matrixWorld));
  }
  if (box.isEmpty()) return;
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const dist = Math.max(size.x, size.y, size.z, 10) * 1.3;
  controls.target.copy(center);
  camera.position.set(center.x - dist * 0.5, center.y - dist * 0.8, center.z + dist * 0.45);
  controls.update();
  requestCull(true);
}
$("fitViewBtn").onclick = fitView;

function resize() {
  const w = Math.max(1, host.clientWidth);
  const h = Math.max(1, host.clientHeight);
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  requestCull(false);
}
new ResizeObserver(resize).observe(host);
resize();
(function loop() {
  requestAnimationFrame(loop);
  if (cullForce) runCullAndLod();
  renderer.render(scene, camera);
})();

// ---- Materials ----
const existingMat = new THREE.MeshStandardMaterial({ color: 0x76899e, roughness: 0.7 });
const placedMat = new THREE.MeshStandardMaterial({ color: 0x549e6b, roughness: 0.65 });
const namedMatCache = new Map<string, THREE.MeshStandardMaterial>();

function hashHue(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 360) / 360;
}

function getNamedMat(name: string): THREE.MeshStandardMaterial {
  let m = namedMatCache.get(name);
  if (!m) {
    const color = new THREE.Color().setHSL(hashHue(name), 0.48, 0.54);
    m = new THREE.MeshStandardMaterial({ color, roughness: 0.62, metalness: 0.04 });
    namedMatCache.set(name, m);
  }
  return m;
}

function clearSceneItems() {
  selectItem(null);
  existingGroup.clear();
  packedGroup.clear();
  sceneItems.length = 0;
  $("viewStats").hidden = true;
}

function addSceneItem(
  id: number,
  name: string,
  group: "existing" | "packed",
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  poses: Pose[]
): SceneItem {
  if (!geo.boundingSphere) geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, mat);
  const finalPose = poses[poses.length - 1];
  applyPoseToObject(mesh, finalPose);
  const item: SceneItem = {
    id,
    name,
    group,
    mesh,
    fullGeo: geo,
    radius: geo.boundingSphere!.radius,
    poses,
  };
  mesh.userData.sceneItem = item;
  sceneItems.push(item);
  if (group === "existing") existingGroup.add(mesh);
  else packedGroup.add(mesh);
  return item;
}

// ---- Selection & Trajectory Playback ----
let trajTimer = 0;

function stopTrajPlayback() {
  if (trajTimer) {
    clearInterval(trajTimer);
    trajTimer = 0;
  }
  $("trajPlayBtn").textContent = "Play";
}

function getTrajMaxStep(): number {
  const playAll = $<HTMLInputElement>("trajAllCb").checked;
  if (playAll) {
    let m = 0;
    for (const it of sceneItems) m = Math.max(m, it.poses.length - 1);
    return m;
  }
  return selectedItem ? Math.max(0, selectedItem.poses.length - 1) : 0;
}

function applyTrajStep(step: number) {
  const maxStep = getTrajMaxStep();
  const s = Math.max(0, Math.min(maxStep, step));
  const playAll = $<HTMLInputElement>("trajAllCb").checked;

  if (playAll) {
    for (const it of sceneItems) {
      if (it.poses.length > 1) {
        const p = it.poses[Math.min(s, it.poses.length - 1)];
        applyPoseToObject(it.mesh, p);
      }
    }
  } else if (selectedItem && selectedItem.poses.length > 1) {
    const p = selectedItem.poses[Math.min(s, selectedItem.poses.length - 1)];
    applyPoseToObject(selectedItem.mesh, p);
  }

  $<HTMLInputElement>("trajSlider").value = String(s);
  $("trajStepLbl").textContent = `${s} / ${maxStep}`;
  requestCull(false);
}

function restoreFinalPoses() {
  for (const it of sceneItems) {
    if (it.poses.length > 0) {
      applyPoseToObject(it.mesh, it.poses[it.poses.length - 1]);
    }
  }
}

function syncTrajSliderRange() {
  const maxStep = getTrajMaxStep();
  const slider = $<HTMLInputElement>("trajSlider");
  slider.max = String(maxStep);
  slider.value = String(maxStep);
  $("trajStepLbl").textContent = `${maxStep} / ${maxStep}`;
}

function selectItem(item: SceneItem | null) {
  if (selectedItem === item) return;
  stopTrajPlayback();

  if (selectedItem) {
    if (selectedOrigMat) {
      selectedItem.mesh.material = selectedOrigMat;
      selectedOrigMat = null;
    }
    if (selectedHighlightMat) {
      selectedHighlightMat.dispose();
      selectedHighlightMat = null;
    }
    restoreFinalPoses();
  }

  selectedItem = item;

  const bar = $("selBar");
  const trajControls = $("trajControls");

  if (!item) {
    bar.hidden = true;
    trajControls.hidden = true;
    requestCull(true);
    return;
  }

  selectedOrigMat = item.mesh.material;
  const baseMat = Array.isArray(selectedOrigMat) ? selectedOrigMat[0] : selectedOrigMat;
  if (baseMat instanceof THREE.MeshStandardMaterial) {
    selectedHighlightMat = baseMat.clone();
    selectedHighlightMat.emissive.setHex(0x3a5a8c);
    item.mesh.material = selectedHighlightMat;
  }

  $("selName").textContent = `${item.name}_${item.id}`;
  bar.hidden = false;

  const hasTraj = item.poses.length > 1;
  trajControls.hidden = !hasTraj;
  if (hasTraj) {
    const multiTrajCount = sceneItems.filter((x) => x.poses.length > 1).length;
    const allWrap = $("trajAllWrap");
    allWrap.hidden = multiTrajCount <= 1;
    if (multiTrajCount <= 1) $<HTMLInputElement>("trajAllCb").checked = false;
    syncTrajSliderRange();
  }

  requestCull(true);
}

$("trajPlayBtn").onclick = () => {
  if (trajTimer) {
    stopTrajPlayback();
    return;
  }
  const maxStep = getTrajMaxStep();
  if (maxStep <= 0) return;

  let cur = parseInt($<HTMLInputElement>("trajSlider").value, 10);
  if (cur >= maxStep) cur = 0;
  applyTrajStep(cur);
  $("trajPlayBtn").textContent = "Pause";

  trajTimer = window.setInterval(() => {
    cur++;
    applyTrajStep(cur);
    if (cur >= maxStep) stopTrajPlayback();
  }, 40);
};

$<HTMLInputElement>("trajSlider").oninput = (e) => {
  stopTrajPlayback();
  applyTrajStep(parseInt((e.target as HTMLInputElement).value, 10));
};

$<HTMLInputElement>("trajAllCb").onchange = () => {
  stopTrajPlayback();
  restoreFinalPoses();
  syncTrajSliderRange();
};

$("selCloseBtn").onclick = () => selectItem(null);

// Click-to-select via raycasting
(() => {
  const dom = renderer.domElement;
  let downPos: [number, number] | null = null;
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  dom.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    downPos = [e.clientX, e.clientY];
  });

  dom.addEventListener("pointerup", (e) => {
    if (!downPos || e.button !== 0) return;
    const moved = Math.hypot(e.clientX - downPos[0], e.clientY - downPos[1]);
    downPos = null;
    if (moved > 4) return;

    const rect = dom.getBoundingClientRect();
    ndc.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(ndc, camera);

    const pickable: THREE.Mesh[] = [];
    for (const it of sceneItems) {
      const grpVis = it.group === "existing" ? existingGroup.visible : packedGroup.visible;
      if (grpVis && it.mesh.visible) pickable.push(it.mesh);
    }
    const hits = raycaster.intersectObjects(pickable, false);
    if (hits.length > 0) {
      const hitItem = hits[0].object.userData.sceneItem as SceneItem | undefined;
      selectItem(hitItem ?? null);
    } else {
      selectItem(null);
    }
  });
})();

window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (e.key === "Escape" && selectedItem) {
    selectItem(null);
  } else if (selectedItem && selectedItem.poses.length > 1) {
    const slider = $<HTMLInputElement>("trajSlider");
    const cur = parseInt(slider.value, 10);
    if (e.key === "ArrowRight") {
      stopTrajPlayback();
      applyTrajStep(cur + 1);
    } else if (e.key === "ArrowLeft") {
      stopTrajPlayback();
      applyTrajStep(cur - 1);
    } else if (e.key === " ") {
      e.preventDefault();
      $("trajPlayBtn").click();
    }
  }
});

// ---- Collapsible sections & resizable sidebar ----
document.querySelectorAll<HTMLElement>("#panel section > h3").forEach((h) => {
  h.onclick = () => h.parentElement?.classList.toggle("collapsed");
});

const resizer = $("panelResizer");
const panel = $("panel");
resizer.onpointerdown = (e) => {
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  resizer.classList.add("dragging");
};
resizer.onpointermove = (e) => {
  if (!resizer.hasPointerCapture(e.pointerId)) return;
  const w = Math.max(220, Math.min(window.innerWidth - 200, e.clientX));
  panel.style.width = w + "px";
};
resizer.onpointerup = resizer.onpointercancel = (e) => {
  if (resizer.hasPointerCapture(e.pointerId)) resizer.releasePointerCapture(e.pointerId);
  resizer.classList.remove("dragging");
};

// ---- Geometry Loaders ----
const objLoader = new OBJLoader();
const stlLoader = new STLLoader();

function parseMeshBuffer(path: string, buf: ArrayBuffer): THREE.BufferGeometry {
  if (/\.stl$/i.test(path)) {
    const g = stlLoader.parse(buf);
    if (!g.getAttribute("normal")) g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
  const text = new TextDecoder().decode(buf).replace(/^[lp][ \t].*$/gm, "");
  const obj = objLoader.parse(text);
  const parts: THREE.BufferGeometry[] = [];
  obj.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      const g = (o as THREE.Mesh).geometry.clone();
      g.applyMatrix4(o.matrixWorld);
      parts.push(g);
    }
  });
  if (parts.length === 1) {
    if (!parts[0].getAttribute("normal")) parts[0].computeVertexNormals();
    parts[0].computeBoundingBox();
    parts[0].computeBoundingSphere();
    return parts[0];
  }
  let n = 0;
  for (const p of parts) n += p.getAttribute("position").count;
  const pos = new Float32Array(n * 3);
  let off = 0;
  for (const p of parts) {
    const a = p.getAttribute("position");
    for (let i = 0; i < a.count; i++) {
      pos[off++] = a.getX(i);
      pos[off++] = a.getY(i);
      pos[off++] = a.getZ(i);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

// ---- Project & Config UI State ----
const project = new ProjectStore();
let activeIdx = -1;
let lastResult: Placement[] = [];
let lastTrails = new Map<number, Pose[]>();
let packWorker: Worker | null = null;
const meshGeoCache = new Map<string, THREE.BufferGeometry>();

function serializeGeo(geo: THREE.BufferGeometry): SerializedMesh {
  const posAttr = geo.getAttribute("position");
  const pos = new Float32Array(posAttr.count * 3);
  for (let i = 0; i < posAttr.count; i++) {
    pos[i * 3] = posAttr.getX(i);
    pos[i * 3 + 1] = posAttr.getY(i);
    pos[i * 3 + 2] = posAttr.getZ(i);
  }
  const idxAttr = geo.getIndex();
  const index = idxAttr ? new Uint32Array(idxAttr.array) : null;
  return { pos, index };
}

async function getProjectGeo(relPath: string): Promise<THREE.BufferGeometry> {
  let geo = meshGeoCache.get(relPath);
  if (!geo) {
    geo = parseMeshBuffer(relPath, await project.readBuffer(relPath));
    meshGeoCache.set(relPath, geo);
  }
  return geo;
}

const NUM_FIELDS: (keyof PackConfig)[] = [
  "dx",
  "rotations",
  "hullCm",
  "nudgeHullCm",
  "minGain",
  "outsidePenalty",
  "erode",
  "maxX",
  "keepMaxX",
  "cellCm",
  "maxCount",
  "maxPasses",
  "nudgeMoveCm",
  "nudgeRotDeg",
  "nudgeSteps",
  "closeLayers",
];

function activeEntry(): ConfigEntry | null {
  return activeIdx >= 0 && activeIdx < project.configs.length ? project.configs[activeIdx] : null;
}

function setControlsEnabled(enabled: boolean) {
  const ids = [
    "packViewSelect",
    "configSelect",
    "newCfgBtn",
    "saveCfgBtn",
    "dupCfgBtn",
    "cfgName",
    "cfgContainer",
    "cfgStartPack",
    "itemFilter",
    "bodiesAllBtn",
    "bodiesNoneBtn",
    "runBtn",
    "cfg_nudge",
    "cfg_nudgeIgnoreContainer",
    "cfg_order",
    "cfg_bodyPick",
    ...NUM_FIELDS.map((k) => `cfg_${k}`),
  ];
  for (const id of ids) {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLButtonElement | null;
    if (el) el.disabled = !enabled;
  }
}

function renderPackViewSelect(keepValue = true) {
  const sel = $<HTMLSelectElement>("packViewSelect");
  const prev = keepValue ? sel.value : "";
  sel.innerHTML = "";

  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = "(Config Preview)";
  sel.appendChild(defOpt);

  if (project.packFiles.length > 0) {
    const grp = document.createElement("optgroup");
    grp.label = "Pack Files (.txt)";
    for (const p of project.packFiles) {
      const opt = document.createElement("option");
      opt.value = p;
      opt.textContent = p;
      grp.appendChild(opt);
    }
    sel.appendChild(grp);
  }

  if (project.trajFiles.length > 0) {
    const grp = document.createElement("optgroup");
    grp.label = "Trajectory Files (.traj)";
    for (const t of project.trajFiles) {
      const opt = document.createElement("option");
      opt.value = t;
      opt.textContent = t;
      grp.appendChild(opt);
    }
    sel.appendChild(grp);
  }

  const hasPrev = Array.from(sel.options).some((o) => o.value === prev);
  sel.value = hasPrev ? prev : "";
}

function renderConfigSelect() {
  const sel = $<HTMLSelectElement>("configSelect");
  sel.innerHTML = "";
  project.configs.forEach((c, idx) => {
    const opt = document.createElement("option");
    opt.value = String(idx);
    opt.textContent = `${c.config.name}${c.dirty ? " *" : ""}`;
    sel.appendChild(opt);
  });
  if (activeIdx >= 0 && activeIdx < project.configs.length) sel.value = String(activeIdx);
}

function renderContainerAndPackSelectors(cfg: PackConfig) {
  const contSel = $<HTMLSelectElement>("cfgContainer");
  contSel.innerHTML = "";
  if (project.containers.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "(no meshes in containers/)";
    contSel.appendChild(opt);
  } else {
    for (const c of project.containers) {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c.replace(/^containers?\//i, "");
      contSel.appendChild(opt);
    }
  }
  contSel.value = cfg.container;

  const exHost = $("cfgExclusions");
  exHost.innerHTML = "";
  const exSet = new Set(cfg.exclusions);
  for (const c of project.containers) {
    const lbl = document.createElement("label");
    lbl.className = `chk-item${exSet.has(c) ? " checked" : ""}`;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.path = c;
    cb.checked = exSet.has(c);
    cb.onchange = () => {
      const entry = activeEntry();
      if (!entry) return;
      if (cb.checked) exSet.add(c);
      else exSet.delete(c);
      entry.config.exclusions = project.containers.filter((x) => exSet.has(x));
      lbl.classList.toggle("checked", cb.checked);
      markDirty();
    };
    const span = document.createElement("span");
    span.textContent = c.replace(/^containers?\//i, "");
    lbl.append(cb, span);
    exHost.appendChild(lbl);
  }

  const spSel = $<HTMLSelectElement>("cfgStartPack");
  spSel.innerHTML = "";
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = "(none)";
  spSel.appendChild(noneOpt);
  for (const p of project.packFiles) {
    const opt = document.createElement("option");
    opt.value = p;
    opt.textContent = p;
    spSel.appendChild(opt);
  }
  spSel.value = cfg.startPack;
}

function renderBodiesChecklist(cfg: PackConfig) {
  const filter = $<HTMLInputElement>("itemFilter").value.trim().toLowerCase();
  const hostEl = $("cfgBodies");
  hostEl.innerHTML = "";
  const selected = new Set(cfg.bodies);
  $("bodiesCount").textContent = String(selected.size);

  for (const item of project.items) {
    if (filter && !item.name.toLowerCase().includes(filter)) continue;
    const isChecked = selected.has(item.name);
    const lbl = document.createElement("label");
    lbl.className = `chk-item${isChecked ? " checked" : ""}`;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.name = item.name;
    cb.checked = isChecked;
    cb.onchange = () => {
      const entry = activeEntry();
      if (!entry) return;
      if (cb.checked) selected.add(item.name);
      else selected.delete(item.name);
      entry.config.bodies = project.items.map((x) => x.name).filter((n) => selected.has(n));
      lbl.classList.toggle("checked", cb.checked);
      $("bodiesCount").textContent = String(entry.config.bodies.length);
      markDirty();
    };
    const span = document.createElement("span");
    span.textContent = item.name;
    lbl.append(cb, span);
    hostEl.appendChild(lbl);
  }
}

function readConfigFromUI(base: PackConfig): PackConfig {
  const next: PackConfig = { ...base };
  next.name = $<HTMLInputElement>("cfgName").value.trim() || base.name;
  next.container = $<HTMLSelectElement>("cfgContainer").value;
  next.startPack = $<HTMLSelectElement>("cfgStartPack").value;
  next.exclusions = Array.from(
    document.querySelectorAll<HTMLInputElement>('#cfgExclusions input[type="checkbox"]:checked')
  )
    .map((cb) => cb.dataset.path || "")
    .filter(Boolean);

  const bodySet = new Set(base.bodies);
  document.querySelectorAll<HTMLInputElement>('#cfgBodies input[type="checkbox"]').forEach((cb) => {
    const name = cb.dataset.name;
    if (!name) return;
    if (cb.checked) bodySet.add(name);
    else bodySet.delete(name);
  });
  next.bodies = project.items.map((x) => x.name).filter((n) => bodySet.has(n));

  for (const k of NUM_FIELDS) {
    const v = parseFloat($<HTMLInputElement>(`cfg_${k}`).value);
    if (Number.isFinite(v)) (next as any)[k] = v;
  }
  next.nudge = $<HTMLInputElement>("cfg_nudge").checked;
  next.nudgeIgnoreContainer = $<HTMLInputElement>("cfg_nudgeIgnoreContainer").checked;
  next.order = $<HTMLSelectElement>("cfg_order").value === "leftFirst" ? "leftFirst" : "best";
  next.bodyPick = $<HTMLSelectElement>("cfg_bodyPick").value === "roundRobin" ? "roundRobin" : "best";
  return normalizeConfig(next, next.name);
}

let previewGen = 0;
let hasFramedOnce = false;

async function ensureContainerMesh(containerPath: string, gen: number) {
  contGroup.clear();
  contGroup.visible = $<HTMLInputElement>("showContainerCb").checked;
  if (!containerPath) return;
  try {
    const geo = await getProjectGeo(containerPath);
    if (gen !== previewGen) return;
    contGroup.add(
      new THREE.Mesh(
        geo,
        new THREE.MeshStandardMaterial({
          color: 0xc49c82,
          transparent: true,
          opacity: 0.25,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      )
    );
    if (!hasFramedOnce) {
      hasFramedOnce = true;
      fitView();
    }
  } catch (err: any) {
    log(`Preview container failed: ${err?.message || err}`);
  }
}

async function previewConfigMeshes(cfg: PackConfig) {
  const gen = ++previewGen;
  clearSceneItems();
  nudgeMesh.visible = false;
  existingGroup.visible = $<HTMLInputElement>("showExistingCb").checked;
  packedGroup.visible = $<HTMLInputElement>("showPackedCb").checked;

  await ensureContainerMesh(cfg.container, gen);
  if (gen !== previewGen) return;

  if (cfg.startPack) {
    try {
      const itemByName = new Map(project.items.map((it) => [it.name, it.relPath]));
      const text = await project.readText(cfg.startPack);
      const insts = isTraj(text) ? parseTraj(text) : parsePack(text);

      let trails = new Map<number, Pose[]>();
      if (!isTraj(text) && project.hasFile(cfg.startPack + ".traj")) {
        try {
          trails = parseNudge(await project.readText(cfg.startPack + ".traj"));
        } catch {
          // Ignore unreadable sidecar
        }
      }

      for (let i = 0; i < insts.length; i++) {
        if (gen !== previewGen) return;
        const inst = insts[i];
        const finalPose = inst.poses[inst.poses.length - 1];
        if (finalPose.pos[0] >= cfg.keepMaxX) continue;
        const relPath = itemByName.get(inst.name) ?? `items/${inst.name}.obj`;
        const geo = await getProjectGeo(relPath);
        if (gen !== previewGen) return;
        const poses = trails.get(i) ?? inst.poses;
        addSceneItem(inst.id, inst.name, "existing", geo, existingMat, poses);
      }
      requestCull(true);
    } catch (err: any) {
      log(`Preview startPack failed: ${err?.message || err}`);
    }
  }
}

async function loadPackOrTrajFile(relPath: string) {
  const gen = ++previewGen;
  clearSceneItems();
  nudgeMesh.visible = false;
  existingGroup.visible = $<HTMLInputElement>("showExistingCb").checked;
  packedGroup.visible = $<HTMLInputElement>("showPackedCb").checked;

  const cfg = activeEntry()?.config;
  if (cfg?.container) {
    await ensureContainerMesh(cfg.container, gen);
    if (gen !== previewGen) return;
  }

  try {
    const text = await project.readText(relPath);
    let insts: Inst[] = [];
    let trajCount = 0;

    if (isTraj(text)) {
      insts = parseTraj(text);
    } else if (isNudgeTraj(text)) {
      const basePath = relPath.replace(/\.traj$/i, "");
      if (!project.hasFile(basePath)) {
        log(`"${relPath}" is a nudge trail file, but matching pack "${basePath}" was not found.`);
        return;
      }
      const baseText = await project.readText(basePath);
      insts = parsePack(baseText);
      const trails = parseNudge(text);
      insts.forEach((inst, idx) => {
        const t = trails.get(idx);
        if (t && t.length > 0) inst.poses = t;
      });
    } else {
      insts = parsePack(text);
      if (project.hasFile(relPath + ".traj")) {
        try {
          const trails = parseNudge(await project.readText(relPath + ".traj"));
          insts.forEach((inst, idx) => {
            const t = trails.get(idx);
            if (t && t.length > 0) inst.poses = t;
          });
        } catch {
          // Ignore invalid sidecar
        }
      }
    }

    if (gen !== previewGen) return;

    const itemByName = new Map(project.items.map((it) => [it.name, it.relPath]));
    const missing = new Set<string>();
    const loadedPlacements: Placement[] = [];

    for (const inst of insts) {
      if (gen !== previewGen) return;
      const relMesh = itemByName.get(inst.name) ?? `items/${inst.name}.obj`;
      let geo: THREE.BufferGeometry;
      try {
        geo = await getProjectGeo(relMesh);
      } catch {
        missing.add(inst.name);
        continue;
      }
      if (gen !== previewGen) return;
      if (inst.poses.length > 1) trajCount++;
      addSceneItem(inst.id, inst.name, "packed", geo, getNamedMat(inst.name), inst.poses);
      const fp = inst.poses[inst.poses.length - 1];
      loadedPlacements.push({
        name: inst.name,
        p: new THREE.Vector3(fp.pos[0], fp.pos[1], fp.pos[2]),
        R: poseToRotationMatrix(fp),
      });
    }

    lastResult = loadedPlacements;
    lastTrails = new Map();
    sceneItems.forEach((it, idx) => {
      if (it.poses.length > 1) lastTrails.set(idx, it.poses);
    });
    $<HTMLButtonElement>("exportBtn").disabled = loadedPlacements.length === 0;

    if (!hasFramedOnce) {
      hasFramedOnce = true;
      fitView();
    }
    requestCull(true);

    const trajNote = trajCount > 0 ? ` (${trajCount} with trajectories — click a mesh to play)` : "";
    log(`Loaded ${relPath}: ${sceneItems.length} items${trajNote}`);
    if (missing.size > 0) {
      log(`Missing item meshes: ${Array.from(missing).join(", ")}`);
    }
  } catch (err: any) {
    log(`Failed to load ${relPath}: ${err?.message || err}`);
  }
}

function loadConfigIntoUI(idx: number) {
  activeIdx = idx;
  const entry = activeEntry();
  if (!entry) return;
  localStorage.setItem("packing_js_last_config", entry.id);
  const cfg = entry.config;
  renderConfigSelect();
  $<HTMLInputElement>("cfgName").value = cfg.name;
  for (const k of NUM_FIELDS) {
    $<HTMLInputElement>(`cfg_${k}`).value = String(cfg[k]);
  }
  $<HTMLInputElement>("cfg_nudge").checked = cfg.nudge;
  $<HTMLInputElement>("cfg_nudgeIgnoreContainer").checked = cfg.nudgeIgnoreContainer;
  $<HTMLSelectElement>("cfg_order").value = cfg.order;
  $<HTMLSelectElement>("cfg_bodyPick").value = cfg.bodyPick;
  renderContainerAndPackSelectors(cfg);
  renderBodiesChecklist(cfg);
  $<HTMLSelectElement>("packViewSelect").value = "";
  void previewConfigMeshes(cfg);
}

function markDirty() {
  const entry = activeEntry();
  if (!entry) return;
  entry.dirty = true;
  renderConfigSelect();
}

function onProjectLoaded() {
  meshGeoCache.clear();
  lowGeoCache.clear();
  hasFramedOnce = false;
  $<HTMLButtonElement>("reopenProjectBtn").hidden = true;
  setControlsEnabled(true);
  renderPackViewSelect(false);
  $("projectInfo").textContent =
    `${project.projectName} — ${project.containers.length} containers, ${project.items.length} items, ` +
    `${project.packFiles.length} packs, ${project.trajFiles.length} trajs` +
    (project.canWrite ? " (read/write)" : " (read-only)");
  const lastCfgId = localStorage.getItem("packing_js_last_config");
  const idx = lastCfgId ? project.configs.findIndex((c) => c.id === lastCfgId) : -1;
  loadConfigIntoUI(idx >= 0 ? idx : 0);
  log(`Opened project: ${project.projectName}`);
}

let pendingHandle: FileSystemDirectoryHandle | null = null;
(async () => {
  const handle = await loadLastDirHandle();
  if (!handle) return;
  try {
    const perm = await (handle as any).queryPermission({ mode: "readwrite" });
    if (perm === "granted") {
      await project.openHandle(handle);
      onProjectLoaded();
    } else if (perm === "prompt") {
      pendingHandle = handle;
      const btn = $<HTMLButtonElement>("reopenProjectBtn");
      btn.textContent = `Reopen "${handle.name}"`;
      btn.hidden = false;
      $("projectInfo").textContent = `Last project: ${handle.name} (click Reopen to grant access)`;
    }
  } catch {
    // Handle no longer valid
  }
})();

$("reopenProjectBtn").onclick = async () => {
  if (!pendingHandle) return;
  try {
    const perm = await (pendingHandle as any).requestPermission({ mode: "readwrite" });
    if (perm === "granted") {
      await project.openHandle(pendingHandle);
      pendingHandle = null;
      onProjectLoaded();
    }
  } catch (err: any) {
    log("Reopen failed: " + (err?.message || err));
  }
};

$("openProjectBtn").onclick = async () => {
  try {
    const usedPicker = await project.openWithDirectoryPicker();
    if (usedPicker) {
      onProjectLoaded();
    } else {
      $<HTMLInputElement>("dirFallback").click();
    }
  } catch (err: any) {
    if (err?.name !== "AbortError") log("Open project failed: " + (err?.message || err));
  }
};

$<HTMLInputElement>("dirFallback").onchange = async (e) => {
  const files = (e.target as HTMLInputElement).files;
  if (!files || files.length === 0) return;
  await project.openFromFileList(files);
  onProjectLoaded();
};

$<HTMLSelectElement>("packViewSelect").onchange = (e) => {
  const val = (e.target as HTMLSelectElement).value;
  if (!val) {
    const entry = activeEntry();
    if (entry) void previewConfigMeshes(entry.config);
  } else {
    void loadPackOrTrajFile(val);
  }
};

$<HTMLSelectElement>("configSelect").onchange = (e) => {
  loadConfigIntoUI(parseInt((e.target as HTMLSelectElement).value, 10));
};

$<HTMLInputElement>("cfgName").oninput = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.name = (e.target as HTMLInputElement).value;
  markDirty();
};

$<HTMLSelectElement>("cfgContainer").onchange = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.container = (e.target as HTMLSelectElement).value;
  markDirty();
  const packView = $<HTMLSelectElement>("packViewSelect").value;
  if (packView) void ensureContainerMesh(entry.config.container, ++previewGen);
  else void previewConfigMeshes(entry.config);
};

$<HTMLSelectElement>("cfgStartPack").onchange = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.startPack = (e.target as HTMLSelectElement).value;
  markDirty();
  if (!$<HTMLSelectElement>("packViewSelect").value) {
    void previewConfigMeshes(entry.config);
  }
};

$<HTMLInputElement>("itemFilter").oninput = () => {
  const entry = activeEntry();
  if (entry) renderBodiesChecklist(entry.config);
};

$("bodiesAllBtn").onclick = () => {
  const entry = activeEntry();
  if (!entry) return;
  const filter = $<HTMLInputElement>("itemFilter").value.trim().toLowerCase();
  const selected = new Set(entry.config.bodies);
  for (const item of project.items) {
    if (!filter || item.name.toLowerCase().includes(filter)) selected.add(item.name);
  }
  entry.config.bodies = project.items.map((x) => x.name).filter((n) => selected.has(n));
  renderBodiesChecklist(entry.config);
  markDirty();
};

$("bodiesNoneBtn").onclick = () => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.bodies = [];
  renderBodiesChecklist(entry.config);
  markDirty();
};

for (const k of NUM_FIELDS) {
  $<HTMLInputElement>(`cfg_${k}`).oninput = (e) => {
    const entry = activeEntry();
    if (!entry) return;
    const v = parseFloat((e.target as HTMLInputElement).value);
    if (!Number.isFinite(v)) return;
    (entry.config as any)[k] = v;
    markDirty();
  };
}

$<HTMLInputElement>("cfg_nudge").onchange = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.nudge = (e.target as HTMLInputElement).checked;
  markDirty();
};

$<HTMLInputElement>("cfg_nudgeIgnoreContainer").onchange = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.nudgeIgnoreContainer = (e.target as HTMLInputElement).checked;
  markDirty();
};

$<HTMLSelectElement>("cfg_order").onchange = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.order = (e.target as HTMLSelectElement).value === "leftFirst" ? "leftFirst" : "best";
  markDirty();
};

$<HTMLSelectElement>("cfg_bodyPick").onchange = (e) => {
  const entry = activeEntry();
  if (!entry) return;
  entry.config.bodyPick = (e.target as HTMLSelectElement).value === "roundRobin" ? "roundRobin" : "best";
  markDirty();
};

$("newCfgBtn").onclick = () => {
  const idx = project.configs.length + 1;
  const base = activeEntry()?.config ?? DEFAULT_CONFIG;
  const cfg = normalizeConfig({ ...base, name: `config_${idx}` }, `config_${idx}`);
  project.configs.push({
    id: `configs/${cfg.name}.json`,
    fileName: `${cfg.name}.json`,
    config: cfg,
    dirty: true,
  });
  loadConfigIntoUI(project.configs.length - 1);
};

$("dupCfgBtn").onclick = () => {
  const cur = activeEntry();
  if (!cur) return;
  const cfg = normalizeConfig(JSON.parse(JSON.stringify(cur.config)), `${cur.config.name}_copy`);
  cfg.name = `${cur.config.name}_copy`;
  project.configs.push({
    id: `configs/${cfg.name}.json`,
    fileName: `${cfg.name}.json`,
    config: cfg,
    dirty: true,
  });
  loadConfigIntoUI(project.configs.length - 1);
};

$("saveCfgBtn").onclick = async () => {
  const cur = activeEntry();
  if (!cur) return;
  cur.config = readConfigFromUI(cur.config);
  try {
    const wrote = await project.saveConfig(cur);
    renderConfigSelect();
    log(wrote ? `Saved ${cur.id}` : `Downloaded ${cur.fileName}`);
  } catch (err: any) {
    log("Save failed: " + (err?.message || err));
  }
};

// ---- Run Pack (Web Worker) ----
let isPaused = false;

function ensureWorker(): Worker {
  if (!packWorker) {
    packWorker = new Worker(new URL("./pack.worker.ts", import.meta.url), { type: "module" });
  }
  return packWorker;
}

$("pauseBtn").onclick = () => {
  if (!packWorker) return;
  isPaused = !isPaused;
  packWorker.postMessage({ type: "pause", paused: isPaused });
  $("pauseBtn").textContent = isPaused ? "Resume" : "Pause";
  log(isPaused ? "Paused." : "Resumed.");
};

$("stopBtn").onclick = () => {
  if (packWorker) {
    packWorker.terminate();
    packWorker = null;
    log("Stopped by user.");
  }
  isPaused = false;
  $<HTMLButtonElement>("runBtn").disabled = false;
  $<HTMLButtonElement>("pauseBtn").disabled = true;
  $("pauseBtn").textContent = "Pause";
  $<HTMLButtonElement>("stopBtn").hidden = true;
};

$("runBtn").onclick = async () => {
  const entry = activeEntry();
  if (!entry) return;
  const cfg = (entry.config = readConfigFromUI(entry.config));
  if (entry.dirty && project.canWrite) {
    try {
      await project.saveConfig(entry);
      localStorage.setItem("packing_js_last_config", entry.id);
      renderConfigSelect();
    } catch (err: any) {
      log("Auto-save failed: " + (err?.message || err));
    }
  }
  if (!cfg.container) {
    log("Select a container mesh first.");
    return;
  }
  if (cfg.bodies.length === 0) {
    log("Select at least one item in Meshes & Items.");
    return;
  }

  $<HTMLSelectElement>("packViewSelect").value = "";
  const runBtn = $<HTMLButtonElement>("runBtn");
  const pauseBtn = $<HTMLButtonElement>("pauseBtn");
  const stopBtn = $<HTMLButtonElement>("stopBtn");
  isPaused = false;
  runBtn.disabled = true;
  pauseBtn.disabled = false;
  pauseBtn.textContent = "Pause";
  stopBtn.hidden = false;
  $<HTMLButtonElement>("exportBtn").disabled = true;
  logEl.textContent = "";
  contGroup.clear();
  clearSceneItems();
  nudgeMesh.visible = false;
  contGroup.visible = $<HTMLInputElement>("showContainerCb").checked;
  existingGroup.visible = $<HTMLInputElement>("showExistingCb").checked;
  packedGroup.visible = $<HTMLInputElement>("showPackedCb").checked;

  try {
    log(`Loading meshes for "${cfg.name}"...`);
    const contGeo = await getProjectGeo(cfg.container);
    contGroup.add(
      new THREE.Mesh(
        contGeo,
        new THREE.MeshStandardMaterial({
          color: 0xc49c82,
          transparent: true,
          opacity: 0.25,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      )
    );

    const exGeos: THREE.BufferGeometry[] = [];
    for (const ep of cfg.exclusions) {
      if (ep === cfg.container) continue;
      exGeos.push(await getProjectGeo(ep));
    }

    const itemByName = new Map(project.items.map((it) => [it.name, it.relPath]));
    const neededNames = new Set<string>(cfg.bodies);
    const existing: Placement[] = [];

    if (cfg.startPack) {
      const startText = await project.readText(cfg.startPack);
      const startInsts = isTraj(startText) ? parseTraj(startText) : parsePack(startText);
      for (const inst of startInsts) {
        const fp = inst.poses[inst.poses.length - 1];
        if (fp.pos[0] >= cfg.keepMaxX) continue;
        existing.push({
          name: inst.name,
          p: new THREE.Vector3(fp.pos[0], fp.pos[1], fp.pos[2]),
          R: poseToRotationMatrix(fp),
        });
        neededNames.add(inst.name);
      }
    }

    const itemsPayload: { name: string; mesh: SerializedMesh }[] = [];
    for (const name of neededNames) {
      const relPath = itemByName.get(name) ?? `items/${name}.obj`;
      const geo = await getProjectGeo(relPath);
      itemsPayload.push({ name, mesh: serializeGeo(geo) });
    }

    for (let i = 0; i < existing.length; i++) {
      const pl = existing[i];
      const relPath = itemByName.get(pl.name) ?? `items/${pl.name}.obj`;
      const geo = await getProjectGeo(relPath);
      addSceneItem(i, pl.name, "existing", geo, existingMat, [placementToPose(pl.p, pl.R)]);
    }
    if (existing.length > 0) {
      log(`Loaded ${existing.length} existing fruits (x < ${cfg.keepMaxX})`);
    }
    requestCull(true);

    const req: WorkerRunRequest = {
      type: "run",
      envKey: `${project.projectName}|${cfg.container}|${cfg.exclusions.join(",")}|${cfg.dx}`,
      container: serializeGeo(contGeo),
      exclusions: exGeos.map(serializeGeo),
      items: itemsPayload,
      bodyNames: [...cfg.bodies],
      existing: existing.map((pl) => ({ name: pl.name, p: [pl.p.x, pl.p.y, pl.p.z], R: pl.R.toArray() })),
      config: {
        dx: cfg.dx,
        rotations: cfg.rotations,
        hullCm: cfg.hullCm,
        nudgeHullCm: cfg.nudgeHullCm,
        minGain: cfg.minGain,
        outsidePenalty: cfg.outsidePenalty,
        erode: cfg.erode,
        maxX: cfg.maxX,
        cellCm: cfg.cellCm,
        maxCount: cfg.maxCount,
        maxPasses: cfg.maxPasses,
        nudge: cfg.nudge,
        nudgeMoveCm: cfg.nudgeMoveCm,
        nudgeRotDeg: cfg.nudgeRotDeg,
        nudgeSteps: cfg.nudgeSteps,
        closeLayers: cfg.closeLayers,
        order: cfg.order,
        bodyPick: cfg.bodyPick,
        nudgeIgnoreContainer: cfg.nudgeIgnoreContainer,
      },
    };

    const worker = ensureWorker();
    const streamedPlaced: Placement[] = [];
    lastResult = [...existing];
    lastTrails = new Map();
    let curNudgePoses: Pose[] = [];

    await new Promise<void>((resolve, reject) => {
      worker.onmessage = (ev: MessageEvent<any>) => {
        const msg = ev.data;
        if (msg.type === "log") {
          log(msg.msg);
        } else if (msg.type === "nudge") {
          const sp = msg.item as SerializedPlacement | null;
          if (!sp) {
            nudgeMesh.visible = false;
          } else {
            const pVec = new THREE.Vector3(sp.p[0], sp.p[1], sp.p[2]);
            const RMat = new THREE.Matrix4().fromArray(sp.R);
            curNudgePoses.push(placementToPose(pVec, RMat));
            const relPath = itemByName.get(sp.name) ?? `items/${sp.name}.obj`;
            const geo = meshGeoCache.get(relPath);
            if (geo) {
              if (nudgeMesh.geometry !== geo) nudgeMesh.geometry = geo;
              nudgeMesh.position.copy(pVec);
              nudgeMesh.quaternion.setFromRotationMatrix(RMat);
              nudgeMesh.visible = true;
            }
          }
        } else if (msg.type === "placed") {
          const sp = msg.item as SerializedPlacement;
          const pl: Placement = {
            name: sp.name,
            p: new THREE.Vector3(sp.p[0], sp.p[1], sp.p[2]),
            R: new THREE.Matrix4().fromArray(sp.R),
          };
          const rowIdx = lastResult.length;
          streamedPlaced.push(pl);
          lastResult.push(pl);
          $<HTMLButtonElement>("exportBtn").disabled = false;

          const finalPose = placementToPose(pl.p, pl.R);
          const poses = curNudgePoses.length > 0 ? [...curNudgePoses, finalPose] : [finalPose];
          curNudgePoses = [];
          if (poses.length > 1) lastTrails.set(rowIdx, poses);

          const relPath = itemByName.get(pl.name) ?? `items/${pl.name}.obj`;
          const geo = meshGeoCache.get(relPath);
          if (geo) {
            addSceneItem(rowIdx, pl.name, "packed", geo, placedMat, poses);
            requestCull(false);
          }
        } else if (msg.type === "done") {
          requestCull(true);
          log(`Done in ${msg.elapsedSec.toFixed(1)}s: ${streamedPlaced.length} new (${lastResult.length} total)`);
          resolve();
        } else if (msg.type === "error") {
          reject(new Error(msg.message));
        }
      };
      worker.onerror = (err) => reject(new Error(err.message || "Worker error"));
      worker.postMessage(req);
    });
  } catch (err: any) {
    log("ERROR: " + (err?.message || err));
  } finally {
    isPaused = false;
    nudgeMesh.visible = false;
    runBtn.disabled = false;
    pauseBtn.disabled = true;
    pauseBtn.textContent = "Pause";
    stopBtn.hidden = true;
  }
};

$("exportBtn").onclick = async () => {
  if (!lastResult.length) return;
  const lines = [String(lastResult.length)];
  for (const pl of lastResult) {
    const e = pl.R.elements;
    const rot = [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]].map((v) => v.toFixed(6));
    lines.push(`${pl.name} pos ${pl.p.x.toFixed(4)} ${pl.p.y.toFixed(4)} ${pl.p.z.toFixed(4)} rot ${rot.join(" ")} scale 1`);
  }
  const content = lines.join("\n") + "\n";
  const cfgName = activeEntry()?.config.name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "pack";
  const fileName = `pack_${cfgName}.txt`;
  if (await project.saveTextFile("out", fileName, content)) {
    log(`Saved out/${fileName} (${lastResult.length} items)`);
    if (lastTrails.size > 0) {
      const tLines: string[] = [];
      for (const [row, poses] of lastTrails) {
        tLines.push(`row ${row} ${poses.length}`);
        for (const p of poses) {
          tLines.push(
            `pos ${p.pos.map((v) => v.toFixed(4)).join(" ")} rot ${p.rot.map((v) => v.toFixed(6)).join(" ")} scale ${p.scale}`
          );
        }
      }
      if (await project.saveTextFile("out", fileName + ".traj", tLines.join("\n") + "\n")) {
        log(`Saved out/${fileName}.traj (${lastTrails.size} trails)`);
      }
    }
    renderPackViewSelect(true);
    const entry = activeEntry();
    if (entry) renderContainerAndPackSelectors(entry.config);
  } else {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
    a.download = fileName;
    a.click();
  }
};
