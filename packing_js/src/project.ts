export interface PackConfig {
  name: string;
  container: string;
  exclusions: string[];
  bodies: string[];
  startPack: string;
  dx: number;
  rotations: number;
  hullCm: number;
  nudgeHullCm: number;
  minGain: number;
  outsidePenalty: number;
  erode: number;
  maxX: number;
  keepMaxX: number;
  cellCm: number;
  maxCount: number;
  maxPasses: number;
  nudge: boolean;
  nudgeMoveCm: number;
  nudgeRotDeg: number;
  nudgeSteps: number;
  closeLayers: number;
  order: "best" | "leftFirst";
  bodyPick: "best" | "roundRobin";
  nudgeIgnoreContainer: boolean;
}

export const DEFAULT_CONFIG: PackConfig = {
  name: "default",
  container: "",
  exclusions: [],
  bodies: [],
  startPack: "",
  dx: 0.4,
  rotations: 12,
  hullCm: 3.5,
  nudgeHullCm: 1.1,
  minGain: 0.08,
  outsidePenalty: 0.15,
  erode: 1,
  maxX: -208,
  keepMaxX: -190,
  cellCm: 20,
  maxCount: 10000,
  maxPasses: 50,
  nudge: true,
  nudgeMoveCm: 2.5,
  nudgeRotDeg: 20,
  nudgeSteps: 20,
  closeLayers: 2,
  order: "best",
  bodyPick: "best",
  nudgeIgnoreContainer: false,
};

export function normalizeConfig(raw: Partial<PackConfig>, fallbackName = "default"): PackConfig {
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
  const arr = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  return {
    name: str(raw.name, fallbackName).trim() || fallbackName,
    container: str(raw.container, ""),
    exclusions: arr(raw.exclusions),
    bodies: arr(raw.bodies),
    startPack: str(raw.startPack, ""),
    dx: num(raw.dx, DEFAULT_CONFIG.dx),
    rotations: Math.max(1, Math.round(num(raw.rotations, DEFAULT_CONFIG.rotations))),
    hullCm: num(raw.hullCm, DEFAULT_CONFIG.hullCm),
    nudgeHullCm: num(raw.nudgeHullCm, DEFAULT_CONFIG.nudgeHullCm),
    minGain: num(raw.minGain, DEFAULT_CONFIG.minGain),
    outsidePenalty: num(raw.outsidePenalty, DEFAULT_CONFIG.outsidePenalty),
    erode: Math.max(0, Math.round(num(raw.erode, DEFAULT_CONFIG.erode))),
    maxX: num(raw.maxX, DEFAULT_CONFIG.maxX),
    keepMaxX: num(raw.keepMaxX, DEFAULT_CONFIG.keepMaxX),
    cellCm: num(raw.cellCm, DEFAULT_CONFIG.cellCm),
    maxCount: Math.max(1, Math.round(num(raw.maxCount, DEFAULT_CONFIG.maxCount))),
    maxPasses: Math.max(1, Math.round(num(raw.maxPasses, DEFAULT_CONFIG.maxPasses))),
    nudge: typeof raw.nudge === "boolean" ? raw.nudge : DEFAULT_CONFIG.nudge,
    nudgeMoveCm: num(raw.nudgeMoveCm, DEFAULT_CONFIG.nudgeMoveCm),
    nudgeRotDeg: num(raw.nudgeRotDeg, DEFAULT_CONFIG.nudgeRotDeg),
    nudgeSteps: Math.max(1, Math.round(num(raw.nudgeSteps, DEFAULT_CONFIG.nudgeSteps))),
    closeLayers: Math.max(0, Math.round(num(raw.closeLayers, DEFAULT_CONFIG.closeLayers))),
    order: raw.order === "leftFirst" ? "leftFirst" : "best",
    bodyPick: raw.bodyPick === "roundRobin" ? "roundRobin" : "best",
    nudgeIgnoreContainer: typeof raw.nudgeIgnoreContainer === "boolean" ? raw.nudgeIgnoreContainer : false,
  };
}

export interface ConfigEntry {
  id: string; // relative path like configs/foo.json or virtual name
  fileName: string;
  config: PackConfig;
  dirty: boolean;
}

export interface ItemEntry {
  name: string; // stem without extension
  relPath: string; // e.g. items/plum1.obj
}

const MESH_RE = /\.(obj|stl)$/i;

export class ProjectStore {
  projectName = "";
  canWrite = false;
  containers: string[] = [];
  items: ItemEntry[] = [];
  packFiles: string[] = [];
  trajFiles: string[] = [];
  configs: ConfigEntry[] = [];

  private rootHandle: FileSystemDirectoryHandle | null = null;
  private fileMap = new Map<string, FileSystemFileHandle | File>();

  private clear() {
    this.projectName = "";
    this.canWrite = false;
    this.containers = [];
    this.items = [];
    this.packFiles = [];
    this.trajFiles = [];
    this.configs = [];
    this.rootHandle = null;
    this.fileMap.clear();
  }

  async openWithDirectoryPicker(): Promise<boolean> {
    const picker = (window as any).showDirectoryPicker;
    if (typeof picker !== "function") return false;
    const handle: FileSystemDirectoryHandle = await picker({ mode: "readwrite" });
    await saveLastDirHandle(handle);
    await this.openHandle(handle);
    return true;
  }

  async openHandle(handle: FileSystemDirectoryHandle): Promise<void> {
    this.clear();
    this.rootHandle = handle;
    this.projectName = handle.name;
    this.canWrite = true;
    await this.scanHandle(handle, "");
    await this.finalizeScan();
  }

  async openFromFileList(files: FileList): Promise<void> {
    this.clear();
    this.canWrite = false;
    for (const file of Array.from(files)) {
      const rel = ((file as any).webkitRelativePath || file.name).replace(/\\/g, "/");
      const slash = rel.indexOf("/");
      if (!this.projectName && slash > 0) this.projectName = rel.slice(0, slash);
      const sub = slash > 0 ? rel.slice(slash + 1) : rel;
      this.registerFile(sub, file);
    }
    if (!this.projectName) this.projectName = "project";
    await this.finalizeScan();
  }

  private async scanHandle(dir: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    for await (const entry of (dir as any).values() as AsyncIterable<FileSystemHandle>) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "file") {
        this.registerFile(rel, entry as FileSystemFileHandle);
      } else if (entry.kind === "directory") {
        // Scan containers, items, configs, out/packs/trajectories; avoid deep recursion into unrelated dirs
        const top = rel.split("/")[0].toLowerCase();
        if (["containers", "container", "items", "item", "configs", "config", "out", "packs", "traj", "trajectories"].includes(top)) {
          await this.scanHandle(entry as FileSystemDirectoryHandle, rel);
        }
      }
    }
  }

  private registerFile(relPath: string, ref: FileSystemFileHandle | File) {
    this.fileMap.set(relPath, ref);
    const parts = relPath.split("/");
    const dir = parts.length > 1 ? parts[0].toLowerCase() : "";
    const base = parts[parts.length - 1];

    if ((dir === "containers" || dir === "container") && MESH_RE.test(base)) {
      this.containers.push(relPath);
    } else if ((dir === "items" || dir === "item") && MESH_RE.test(base)) {
      const stem = base.replace(MESH_RE, "");
      this.items.push({ name: stem, relPath });
    } else if (/\.txt$/i.test(base)) {
      this.packFiles.push(relPath);
    } else if (/\.traj$/i.test(base)) {
      this.trajFiles.push(relPath);
    }
  }

  private async finalizeScan(): Promise<void> {
    this.containers.sort((a, b) => a.localeCompare(b));
    this.items.sort((a, b) => a.name.localeCompare(b.name));
    this.packFiles.sort((a, b) => a.localeCompare(b));
    this.trajFiles.sort((a, b) => a.localeCompare(b));

    for (const relPath of Array.from(this.fileMap.keys()).sort()) {
      const parts = relPath.split("/");
      const dir = parts.length > 1 ? parts[0].toLowerCase() : "";
      const base = parts[parts.length - 1];
      if ((dir === "configs" || dir === "config" || parts.length === 1) && /\.json$/i.test(base)) {
        try {
          const text = await this.readText(relPath);
          const parsed = JSON.parse(text);
          const stem = base.replace(/\.json$/i, "");
          this.configs.push({
            id: relPath,
            fileName: base,
            config: normalizeConfig(parsed, stem),
            dirty: false,
          });
        } catch {
          // Ignore invalid JSON files
        }
      }
    }

    if (this.configs.length === 0) {
      const firstCont = this.containers.find((c) => !/exclude|inner/i.test(c)) || this.containers[0] || "";
      const defaultEx = this.containers.filter((c) => c !== firstCont && /exclude|inner/i.test(c));
      const cfg = normalizeConfig(
        {
          ...DEFAULT_CONFIG,
          container: firstCont,
          exclusions: defaultEx,
          bodies: this.items.slice(0, 4).map((i) => i.name),
        },
        "default"
      );
      this.configs.push({
        id: "configs/default.json",
        fileName: "default.json",
        config: cfg,
        dirty: true,
      });
    }
  }

  hasFile(relPath: string): boolean {
    return this.fileMap.has(relPath);
  }

  async readBuffer(relPath: string): Promise<ArrayBuffer> {
    const ref = this.fileMap.get(relPath);
    if (!ref) throw new Error(`File not found in project: ${relPath}`);
    const file = ref instanceof File ? ref : await ref.getFile();
    return file.arrayBuffer();
  }

  async readText(relPath: string): Promise<string> {
    const ref = this.fileMap.get(relPath);
    if (!ref) throw new Error(`File not found in project: ${relPath}`);
    const file = ref instanceof File ? ref : await ref.getFile();
    return file.text();
  }

  async saveConfig(entry: ConfigEntry): Promise<boolean> {
    const safeName = entry.config.name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "config";
    const fileName = safeName.endsWith(".json") ? safeName : `${safeName}.json`;
    const newId = `configs/${fileName}`;
    const json = JSON.stringify(entry.config, null, 2) + "\n";

    if (!this.rootHandle) {
      // Fallback: download JSON
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
      a.download = fileName;
      a.click();
      entry.dirty = false;
      return false;
    }

    const configsDir = await this.rootHandle.getDirectoryHandle("configs", { create: true });
    if (entry.id !== newId && entry.id.startsWith("configs/") && this.fileMap.has(entry.id)) {
      const oldName = entry.id.slice("configs/".length);
      try {
        await configsDir.removeEntry(oldName);
        this.fileMap.delete(entry.id);
      } catch {
        // Ignore if old file wasn't written yet
      }
    }
    const fh = await configsDir.getFileHandle(fileName, { create: true });
    const w = await fh.createWritable();
    await w.write(json);
    await w.close();
    this.fileMap.set(newId, fh);
    entry.id = newId;
    entry.fileName = fileName;
    entry.dirty = false;
    return true;
  }

  async deleteConfig(entry: ConfigEntry): Promise<void> {
    if (this.rootHandle && entry.id.startsWith("configs/") && this.fileMap.has(entry.id)) {
      try {
        const configsDir = await this.rootHandle.getDirectoryHandle("configs", { create: false });
        await configsDir.removeEntry(entry.fileName);
      } catch {
        // Ignore if not on disk
      }
    }
    this.fileMap.delete(entry.id);
    this.configs = this.configs.filter((c) => c !== entry);
  }

  async saveTextFile(subDir: string, fileName: string, content: string): Promise<boolean> {
    if (!this.rootHandle) return false;
    const dir = subDir ? await this.rootHandle.getDirectoryHandle(subDir, { create: true }) : this.rootHandle;
    const fh = await dir.getFileHandle(fileName, { create: true });
    const w = await fh.createWritable();
    await w.write(content);
    await w.close();
    const rel = subDir ? `${subDir}/${fileName}` : fileName;
    this.fileMap.set(rel, fh);
    if (/\.txt$/i.test(fileName) && !this.packFiles.includes(rel)) {
      this.packFiles.push(rel);
      this.packFiles.sort((a, b) => a.localeCompare(b));
    } else if (/\.traj$/i.test(fileName) && !this.trajFiles.includes(rel)) {
      this.trajFiles.push(rel);
      this.trajFiles.sort((a, b) => a.localeCompare(b));
    }
    return true;
  }
}

const DB_NAME = "packing_js_store";
const STORE_NAME = "handles";
const LAST_KEY = "lastProject";

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveLastDirHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(handle, LAST_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage errors
  }
}

export async function loadLastDirHandle(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const db = await openHandleDb();
    const handle = await new Promise<FileSystemDirectoryHandle | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(LAST_KEY);
      req.onsuccess = () => resolve((req.result as FileSystemDirectoryHandle) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return handle;
  } catch {
    return null;
  }
}
