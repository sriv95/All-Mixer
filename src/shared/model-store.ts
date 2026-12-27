// The RoFormer models ("High quality" = Duality, "Best Vocal" = Deux, "Best Instrumental" = BS-RoFormer SW, six
// stems in one pass), the drum split model (SCNet Tran Small) and the guitar model are not packed into the extension: the user downloads each from a public Hugging Face repo into the extension's own storage (OPFS). Pure
// logic shared by the background worker (download), the popup (state text) and the ML page (which model files to
// load). No chrome.* or DOM here.
//
// Repo layout (scripts/model-manifest.mjs writes it); every model has its own version:
//   manifest.json   {"format":2,"models":{"deux":{...},"drums":{"version":1,"files":{"drums.onnx":43105845}}}}
//   v1/deux.onnx, v1/deux-meta.json, v1/drums.onnx
// A download is split into CHUNK-sized pieces, one OPFS file each (`v1-deux.onnx.0007`): an interrupted download
// (the service worker can be stopped at any time) resumes at the first missing piece, and the reader concatenates
// the pieces as a Blob without copying.

/** Public repo with the model files. `chrome.storage.local['debug.modelBaseUrl']` overrides it (QA). */
export const MODEL_BASE_URL = 'https://huggingface.co/sriv95/all-mixer-models/resolve/main';

/** Version of the file contract with src/ml/roformer.ts (mel bands, graph I/O; 2: the frames axis is dynamic). A repo manifest with another format needs another extension version. */
export const MODEL_FORMAT = 2;

export const CHUNK = 8 * 2 ** 20;

/**
 * The downloadable models. 'duality', 'deux' and 'sw' are the Model menu entries (src/worklet/protocol.ts MlModel);
 * 'drums' is SCNet Tran Small, the model of Split instrumental (src/ml/scnet.ts). 'guitar' is becruily's Mel-Band
 * RoFormer guitar stem model, a second stem of Split instrumental next to the drums (src/ml/guitar-stage.ts).
 * 'compat' is the Default model (MDX-Net + Spleeter) in fp32, for GPUs without WebGPU shader-f16 (e.g. AMD Polaris):
 * the packed Default models are fp16 and cannot run there. It is not a menu entry; the popup offers it when the GPU needs it.
 */
export type ModelId = 'duality' | 'duality-mem' | 'deux' | 'deux-mem' | 'sw' | 'sw-mem' | 'drums' | 'guitar' | 'compat';
/**
 * 'duality' is the legacy file (v2, no cache inputs) that released builds download; a new build never downloads it, it only
 * keeps and reads an install that exists, until 'duality-mem' (the segment-memory export) replaces it. The id differs because a
 * released build ignores manifest ids it does not know (parseManifest), so it never sees the memory file.
 */
export const MODEL_IDS: readonly ModelId[] = ['duality', 'duality-mem', 'deux', 'deux-mem', 'sw', 'sw-mem', 'drums', 'guitar', 'compat'];
/**
 * Menu entry (the legacy file's id) → the id of its segment-memory file ('deux' and 'sw' work like 'duality'). The memory file also runs
 * memory-off with the legacy output, so a user keeps one download per model. The memory ids map to the worker's segmem model kinds by
 * their menu id (src/ml/segmem.ts SEGMEM_MODELS: 'duality', 'deux', 'sw').
 */
export const MEMORY_ID = { duality: 'duality-mem', deux: 'deux-mem', sw: 'sw-mem' } as const;
export type MemoryMenuId = keyof typeof MEMORY_ID;
/** The menu id of a memory id ('deux-mem' → 'deux'); undefined for any other id. */
export const menuIdOf = (id: ModelId): MemoryMenuId | undefined => (Object.keys(MEMORY_ID) as MemoryMenuId[]).find((k) => MEMORY_ID[k] === id);
/** The downloadable Model menu entries. */
export const VOCAL_MODEL_IDS: readonly ModelId[] = ['duality', 'deux', 'sw'];
/** Menu names. */
export const MODEL_LABEL: Readonly<Record<ModelId, string>> = { duality: 'High quality', 'duality-mem': 'High quality', deux: 'Best Vocal', 'deux-mem': 'Best Vocal', sw: 'Best Instrumental', 'sw-mem': 'Best Instrumental', drums: 'Drum split', guitar: 'Guitar split', compat: 'Fast (Default, this GPU)' };
/** The files of a model: weights and, for the RoFormers, the STFT metadata. */
export const modelFileNames = (id: ModelId): string[] =>
  id === 'drums' ? ['drums.onnx'] : id === 'compat' ? ['compat-mdx.onnx', 'compat-vocals.onnx'] : [`${id}.onnx`, `${id}-meta.json`];

/** The id whose installed files serve `id` (a Model menu value): its memory id ('duality-mem', 'deux-mem', 'sw-mem') when installed, else the legacy id. */
export const installedIdFor = (id: ModelId, hasInstalled: (id: ModelId) => boolean): ModelId => {
  const mem = id in MEMORY_ID ? MEMORY_ID[id as MemoryMenuId] : undefined;
  return mem && hasInstalled(mem) ? mem : id;
};

/** Files of one model version, name → size in bytes. */
export type ModelFileSizes = Record<string, number>;

export interface RemoteModel {
  format: number;
  version: number;
  files: ModelFileSizes;
}

/** chrome.storage.local: true while the popup tells a former Kim Vocal 2 user about the new High quality model; false once that is over. */
export const HQ_NOTICE_KEY = 'hqNotice';

/** chrome.storage.local keys, one set per model. */
export const keyInstalled = (id: ModelId): string => `modelInstalled.${id}`;
export const keyRemote = (id: ModelId): string => `modelRemote.${id}`;
export const keyProgress = (id: ModelId): string => `modelProgress.${id}`;

/** What is on disk: the version that was downloaded completely. */
export interface InstalledModel {
  /** MODEL_FORMAT of the files; a missing or other value means they are from an older extension and must be downloaded again. */
  format?: number;
  version: number;
  files: ModelFileSizes;
}

/** Last manifest fetched. */
export interface RemoteRecord extends RemoteModel {
  checkedAt: number;
}

export interface Progress {
  /** 'error' keeps the message in `error`. */
  phase: 'downloading' | 'error';
  version: number;
  done: number;
  total: number;
  /** Date.now() of the last update; a "downloading" record older than STALL_MS means the worker was stopped. */
  at: number;
  error?: string;
}

export const STALL_MS = 30_000;

const isSizes = (v: unknown): v is ModelFileSizes =>
  !!v && typeof v === 'object' && Object.values(v).every((n) => Number.isSafeInteger(n) && (n as number) > 0);

/** Validate a manifest fetched from the network: the models it lists correctly (others are left out); null when there is none. */
export function parseManifest(raw: unknown): Partial<Record<ModelId, RemoteModel>> | null {
  const r = raw as { format?: unknown; models?: Record<string, Partial<RemoteModel> | null> } | null;
  if (!r || !Number.isSafeInteger(r.format) || !r.models || typeof r.models !== 'object') return null;
  const out: Partial<Record<ModelId, RemoteModel>> = {};
  for (const id of MODEL_IDS) {
    const m = r.models[id];
    if (!m || !Number.isSafeInteger(m.version) || (m.version as number) < 1 || !isSizes(m.files)) continue;
    const files = m.files;
    if (modelFileNames(id).every((f) => f in files)) out[id] = { format: r.format as number, version: m.version as number, files };
  }
  return Object.keys(out).length ? out : null;
}

export const fileUrl = (base: string, version: number, name: string): string => `${base}/v${version}/${name}`;
export const manifestUrl = (base: string): string => `${base}/manifest.json`;
export const chunkName = (version: number, file: string, i: number): string => `v${version}-${file}.${String(i).padStart(4, '0')}`;
export const chunkCount = (size: number): number => Math.ceil(size / CHUNK);
export const chunkLength = (size: number, i: number): number => Math.min(CHUNK, size - i * CHUNK);
export const totalBytes = (files: ModelFileSizes): number => Object.values(files).reduce((a, b) => a + b, 0);

export type ModelState =
  | { kind: 'missing'; size: number | null }
  | { kind: 'downloading'; done: number; total: number }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; version: number }
  | { kind: 'update'; version: number; size: number }
  | { kind: 'incompatible' };

/** What the popup shows, from the three storage records. */
export function modelState(installedRec: InstalledModel | undefined, remote: RemoteRecord | undefined, progress: Progress | undefined, now: number): ModelState {
  const installed = installedRec?.format === MODEL_FORMAT ? installedRec : undefined;
  if (progress?.phase === 'downloading' && now - progress.at < STALL_MS) return { kind: 'downloading', done: progress.done, total: progress.total };
  const usable = remote && remote.format === MODEL_FORMAT ? remote : undefined;
  if (progress?.phase === 'error' && (!installed || (usable && usable.version > installed.version))) return { kind: 'error', message: progress.error ?? 'download failed' };
  if (!installed) return remote && !usable ? { kind: 'incompatible' } : { kind: 'missing', size: usable ? totalBytes(usable.files) : null };
  if (usable && usable.version > installed.version) return { kind: 'update', version: usable.version, size: totalBytes(usable.files) };
  return { kind: 'ready', version: installed.version };
}

type ModelRecords = { installed?: InstalledModel; remote?: RemoteRecord; progress?: Progress };

/**
 * The one row of Duality, Deux or SW: the memory id's state, except while only the legacy file is installed. Then the row is
 * ready (no memory file published), or offers the update to the memory file (a failed one shows its error and a retry).
 */
export function memoryState(legacy: ModelRecords, mem: ModelRecords, now: number): ModelState {
  const s = modelState(mem.installed, mem.remote, mem.progress, now);
  const old = legacy.installed?.format === MODEL_FORMAT ? legacy.installed : undefined;
  if (!old || s.kind !== 'missing' && s.kind !== 'incompatible') return s;
  if (s.kind === 'missing' && s.size !== null && mem.remote) return { kind: 'update', version: mem.remote.version, size: s.size };
  return { kind: 'ready', version: old.version };
}

export const mb = (bytes: number): string => `${Math.round(bytes / 2 ** 20)} MB`;
