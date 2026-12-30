import { createContext, useContext, useEffect, useReducer, useState } from 'react';
import { detectDevice } from '../shared/device';
import type { MlDevice } from '../worklet/protocol';
import { MODEL_IDS, MODEL_LABEL, VOCAL_MODEL_IDS, keyInstalled, keyProgress, keyRemote, mb, memoryState, MEMORY_ID, modelState, type InstalledModel, type ModelId, type ModelState, type Progress, type RemoteRecord } from '../shared/model-store';

// The RoFormer models are separate downloads (background/model-manager.ts); their state lives in chrome.storage.local.
interface ModelRecords {
  installed?: InstalledModel;
  remote?: RemoteRecord;
  progress?: Progress;
}
type AllRecords = Record<ModelId, ModelRecords>;

/** The Model menu entries; the drum and guitar split models have their own rows in the Split instrumental section. */
export const isModelId = (m: string): m is ModelId => (VOCAL_MODEL_IDS as readonly string[]).includes(m);

export interface ModelLine {
  id: ModelId;
  text: string;
  button?: string;
  /** Offer to delete the installed model. */
  uninstall?: boolean;
  /** 0 to 100 while a download runs. */
  progress?: number;
  /** The last download failed. */
  error?: boolean;
}

export interface Models {
  model?: ModelLine;
  drums?: ModelLine;
  guitar?: ModelLine;
  /** The `wanted` model, when none of the rows above shows it. */
  wanted?: ModelLine;
  lineOf: (id: ModelId) => ModelLine;
}

function modelLine(id: ModelId, s: ModelState, cpu: boolean): Omit<ModelLine, 'id'> {
  // On the CPU 'compat' is the Default model for the CPU, so its label must not name a GPU.
  const label = cpu && id === 'compat' ? 'Fast (Default)' : MODEL_LABEL[id];
  const sized = (button: string, size: number | null): string => (size ? `${button} (${mb(size)})` : button);
  switch (s.kind) {
    case 'missing':
      return {
        text: cpu && id === 'compat' ? `${label} for your CPU is a one-time download.` : id === 'compat' ? `This GPU has no fp16 support. The Fast (Default) model for it is a one-time download.` : `${label} is a one-time download.`,
        button: sized('Download', s.size),
      };
    case 'downloading':
      return { text: `Downloading… ${Math.floor((100 * s.done) / s.total)}% (${mb(s.done)} of ${mb(s.total)})`, progress: (100 * s.done) / s.total };
    case 'error':
      return { text: `Download failed: ${s.message}`, button: 'Try again', error: true };
    case 'update':
      return { text: `Update available: ${label} model v${s.version} (${mb(s.size)}).`, button: 'Update' };
    case 'incompatible':
      return { text: `The ${label} model needs a newer version of All Mixer!.` };
    case 'ready':
      return { text: `${label} model v${s.version} installed.`, uninstall: true };
  }
}

/** The state of the downloadable models, kept live from chrome.storage.local. */
/** `split`: which split stages are on. `wanted`: a model that needs a row whatever is selected. */
/** The App probes once and hands the answer down, so no part draws the GPU view first and the CPU view after it. */
export const DeviceContext = createContext<MlDevice>('gpu');
export const useDevice = (): MlDevice => useContext(DeviceContext);

/** Which device separates on this machine; undefined until the probe answers. */
export function useDetectedDevice(): MlDevice | undefined {
  const [device, setDevice] = useState<MlDevice>();
  useEffect(() => { void detectDevice().then(setDevice); }, []);
  return device;
}

export function useModels(selected: string, split: { drums: boolean; guitar: boolean }, enabled: boolean, noF16 = false, wanted?: ModelId, onCpu?: boolean): Models {
  const detectedCpu = useDevice() === 'cpu';
  const cpu = onCpu ?? detectedCpu; // the App passes it: it cannot read the context it provides
  const [records, setRecords] = useState<AllRecords>({ duality: {}, 'duality-mem': {}, deux: {}, 'deux-mem': {}, sw: {}, 'sw-mem': {}, drums: {}, guitar: {}, compat: {} });
  const [, tick] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void chrome.storage.local.get(MODEL_IDS.flatMap((id) => [keyInstalled(id), keyRemote(id), keyProgress(id)])).then((o) => {
      if (!live) return;
      setRecords(Object.fromEntries(MODEL_IDS.map((id) => [id, { installed: o[keyInstalled(id)] as InstalledModel | undefined, remote: o[keyRemote(id)] as RemoteRecord | undefined, progress: o[keyProgress(id)] as Progress | undefined }])) as AllRecords);
    });
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      setRecords((prev) => {
        const next = { ...prev };
        for (const id of MODEL_IDS) {
          const r = { ...prev[id] };
          if (keyInstalled(id) in changes) r.installed = changes[keyInstalled(id)].newValue as InstalledModel | undefined;
          if (keyRemote(id) in changes) r.remote = changes[keyRemote(id)].newValue as RemoteRecord | undefined;
          if (keyProgress(id) in changes) r.progress = changes[keyProgress(id)].newValue as Progress | undefined;
          next[id] = r;
        }
        return next;
      });
    };
    chrome.storage.onChanged.addListener(onChanged);
    void chrome.runtime.sendMessage({ type: 'model-check' }); // a newer model shows up through the storage change
    return () => {
      live = false;
      chrome.storage.onChanged.removeListener?.(onChanged);
    };
  }, [enabled]);

  const now = Date.now();
  const states = Object.fromEntries(MODEL_IDS.map((id) => [id, modelState(records[id].installed, records[id].remote, records[id].progress, now)])) as Record<ModelId, ModelState>;
  for (const [legacy, mem] of Object.entries(MEMORY_ID)) states[legacy as ModelId] = memoryState(records[legacy as ModelId], records[mem], now); // one row per model for both files
  const downloading = MODEL_IDS.some((m) => states[m].kind === 'downloading');
  // A download whose worker was stopped goes stale after STALL_MS: look again then.
  useEffect(() => {
    if (!downloading) return;
    const t = setTimeout(tick, 5000);
    return () => clearTimeout(t);
  });

  // The ML worker refuses the fp16 guitar model without shader-f16 (ml-worker.ts start), so it is never offered there: no
  // button, only a running download's progress bar and the way to uninstall a model that is already there.
  const noGuitar = (m: ModelId): boolean => noF16 && m === 'guitar';
  const lineOf = (m: ModelId): ModelLine => {
    const line = { id: m, ...modelLine(m, states[m], cpu) };
    if (!noGuitar(m)) return line;
    const running = line.progress !== undefined;
    return {
      id: m,
      text: running && !split.guitar ? line.text : `${MODEL_LABEL[m]} is not supported on this GPU (no fp16). Turn it off to separate.`,
      progress: line.progress,
      uninstall: !running && !!records[m].installed,
    };
  };
  const out: Models = { lineOf };
  // Shown for the selected downloadable model, and for any model with an update on offer or a download running.
  // A GPU without shader-f16 runs only the fp32 Default model ('compat', its own download); the other models are not supported there.
  const id = noF16 ? undefined : isModelId(selected) ? selected : VOCAL_MODEL_IDS.find((m) => states[m].kind === 'update' || states[m].kind === 'downloading');
  if (id) out.model = { id, ...modelLine(id, states[id], cpu) };
  else if (noF16 && selected === 'mdx') out.model = { id: 'compat', ...modelLine('compat', states.compat, cpu) };
  else if (noF16 && isModelId(selected)) out.model = { id: selected, text: `${MODEL_LABEL[selected]} is not supported on this GPU (no fp16). Use Fast (Default).` };
  // A split model: shown while the split is on with it, or when an update is on offer or a download is running.
  for (const sid of ['drums', 'guitar'] as const) {
    const { kind } = states[sid];
    if (split[sid] || kind === 'downloading' || (kind === 'update' && !noGuitar(sid))) out[sid] = lineOf(sid);
  }
  // The split rows are not drawn while the all-stems model is selected.
  const shown = [out.model?.id, ...(selected === 'sw' ? [] : [out.drums?.id, out.guitar?.id])];
  const line = wanted && !shown.includes(wanted) ? lineOf(wanted) : undefined;
  if (wanted && line && !(noGuitar(wanted) && line.progress === undefined)) {
    // This row is not the selected model's: its progress text has to say which model it is.
    out.wanted = line.progress === undefined ? line : { ...line, text: `${MODEL_LABEL[wanted]}: ${line.text}` };
  }
  return out;
}

export const uninstallModel = (id: ModelId): void => void chrome.runtime.sendMessage({ type: 'model-uninstall', id });

export const installModel = (id: ModelId): void => void chrome.runtime.sendMessage({ type: 'model-install', id });
