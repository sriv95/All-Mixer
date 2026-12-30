// Hidden iframe page (chrome-extension://…/ml/ml.html) embedded by the content script. The page
// itself has no WebGPU worker restrictions the YouTube page has: a Worker started here gets a real
// WebGPU adapter. The page only wires things up: ML_INIT + port from the parent → worker, and the
// worker's ready/unavailable → parent. Blocks then flow worklet ↔ worker without touching this page.
import { ML_INIT, STEM_INIT, GPU_PREFERENCES, ML_MODELS, type GpuPreference, type FromMlWorker, type MlSpeedMsg, type MlProfMsg, type MlModel, type MlWorkerInit, type ToMlWorker } from '../worklet/protocol';

import { MEMORY_ID, installedIdFor, keyInstalled, type InstalledModel } from '../shared/model-store';
import { serveStemCache } from '../shared/stem-cache';
import { openStemStore } from '../shared/stem-store';
import { SEGMEM_EMPTY_FLAG, SEGMEM_FLAG, SEGMEM_FORCE_FLAG, SEGMEM_KEEP_FLAG, segmemForcedOff, segmemKeepOverride, segmemUrl } from './segmem';
import { effectiveSegmemMode } from '../shared/segmem-mode';
import { rememberSpeed, type SpeedCache } from './plan-cache';

const SPEEDS_KEY = 'mlSpeeds';

const ALLOWED = ['https://www.youtube.com', 'https://music.youtube.com'];
const parentOrigin = (): string | null => {
  const o = location.ancestorOrigins?.[0];
  if (o) return ALLOWED.includes(o) ? o : null;
  return null;
};

let worker: Worker | null = null;
let target: string | null = null;

window.addEventListener('message', (e: MessageEvent) => {
  if (e.source !== window.parent || !ALLOWED.includes(e.origin)) return;
  const origin = parentOrigin();
  if (origin !== null && origin !== e.origin) return;
  const msg = e.data as { type?: string; model?: unknown; delayMs?: unknown; drums?: unknown; guitar?: unknown; gpu?: unknown; offline?: unknown; segmemMode?: unknown } | null;
  if (msg?.type === STEM_INIT) {
    // The store lives in this extension-origin page (the content script only has the YouTube origin's OPFS).
    if (e.ports[0]) serveStemCache(e.ports[0], openStemStore);
  } else if (msg?.type === ML_INIT) {
    const port = e.ports[0];
    if (!port || worker) return;
    const model: MlModel = ML_MODELS.includes(msg.model as MlModel) ? (msg.model as MlModel) : 'mdx';
    const delayMs = typeof msg.delayMs === 'number' && msg.delayMs > 0 ? msg.delayMs : null;
    const drums = msg.drums === true;
    const guitar = msg.guitar === true;
    const offline = msg.offline === true;
    const gpu: GpuPreference = GPU_PREFERENCES.includes(msg.gpu as GpuPreference) ? (msg.gpu as GpuPreference) : 'auto';
    const segmemMode = effectiveSegmemMode(model, msg.segmemMode);
    target = e.origin;
    let speedWrites: Promise<unknown> = Promise.resolve();
    worker = new Worker(new URL('./ml-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<FromMlWorker | MlSpeedMsg | MlProfMsg>) => {
      const m = ev.data;
      if (m.type === 'prof') { ((window as unknown as { __amProf?: unknown[] }).__amProf ??= []).push(m.rec); return; } // timing flag only
      // Remember the GPU speed of a RoFormer plan that passed (the worker has no chrome.storage).
      if (m.type === 'speed' || (m.type === 'ready' && m.speed)) {
        const { key, baseMs } = m.type === 'speed' ? m : m.speed!;
        // One write after the other: two speeds (memory on and off) can arrive together and each is a read-modify-write.
        speedWrites = speedWrites
          .then(() => chrome.storage.local.get(SPEEDS_KEY))
          .then((o) => chrome.storage.local.set({ [SPEEDS_KEY]: rememberSpeed(o[SPEEDS_KEY] as SpeedCache | undefined, key, baseMs) }))
          .catch(() => {});
        if (m.type === 'speed') return; // for this page only
      }
      window.parent.postMessage(m, target!);
    };
    worker.onerror = (ev) => window.parent.postMessage({ type: 'unavailable', reason: `worker: ${ev.message}` } satisfies FromMlWorker, target!);
    const w = worker;
    // Debug stall hook (off by default): see src/README.md, Debug.
    void chrome.storage.local
      .get([SPEEDS_KEY, 'debug.mlStallMs', 'debug.mlStallAfterMs', 'debug.mlTiming', keyInstalled(model === 'mdx' ? 'compat' : model), keyInstalled('compat'), ...(model in MEMORY_ID ? [keyInstalled(MEMORY_ID[model as keyof typeof MEMORY_ID])] : []), ...(drums ? [keyInstalled('drums')] : []), ...(guitar ? [keyInstalled('guitar')] : [])])
      .catch(() => ({}) as Record<string, unknown>)
      .then((o) => {
        const stallMs = Number(o['debug.mlStallMs']) > 0 ? Number(o['debug.mlStallMs']) : 0;
        const stallAfterMs = Number(o['debug.mlStallAfterMs']) >= 0 && o['debug.mlStallAfterMs'] != null ? Number(o['debug.mlStallAfterMs']) : 5000;
        // Timing log (off by default): localStorage['all-mixer-ml-timing'] = '1' on this page (the ml.html iframe).
        const timing = localStorage.getItem('all-mixer-ml-timing') === '1' || o['debug.mlTiming'] === true;
        const fileId = installedIdFor(model === 'mdx' ? 'compat' : model, (i) => !!o[keyInstalled(i)]); // Duality, Deux, SW: the memory file once installed, else the legacy one
        w.postMessage(
          {
            type: 'init',
            speeds: o[SPEEDS_KEY] as SpeedCache | undefined,
            appVersion: chrome.runtime.getManifest().version,
            model,
            delayMs,
            port,
            modelUrl: chrome.runtime.getURL('ml/vocals.onnx'),
            mdxUrl: chrome.runtime.getURL('ml/mdx.onnx'),
            installed: o[keyInstalled(fileId)] as InstalledModel | undefined, // for 'mdx': the fp32 files, used only on a GPU without shader-f16
            installedId: fileId, // which id owns the installed files (their names): 'duality' resolves to 'duality-mem' or the legacy 'duality' (same for deux, sw)
            compatInstalled: o[keyInstalled('compat')] as InstalledModel | undefined,
            drums,
            guitar,
            gpu,
            offline,
            drumsInstalled: drums ? (o[keyInstalled('drums')] as InstalledModel | undefined) : undefined,
            guitarInstalled: guitar ? (o[keyInstalled('guitar')] as InstalledModel | undefined) : undefined,
            wasmBase: chrome.runtime.getURL('ml/'),
            stallMs,
            stallAfterMs,
            timing,
            // Dev: public/ml/duality_segmemkv_fp16.onnx (copy of models-out/segmem/, gitignored by hand) when localStorage['allMixer.segmem'] === '1' on this page.
            segmemUrl: segmemUrl(model, localStorage.getItem(SEGMEM_FLAG), chrome.runtime.getURL('ml/duality_segmemkv_fp16.onnx')),
            segmemKeep: segmemKeepOverride(localStorage.getItem(SEGMEM_KEEP_FLAG)),
            segmemEmpty: localStorage.getItem(SEGMEM_EMPTY_FLAG) === '1',
            segmemOff: segmemForcedOff(localStorage.getItem(SEGMEM_FLAG)),
            segmemForce: localStorage.getItem(SEGMEM_FORCE_FLAG) === '1',
            segmemMode,
          } satisfies MlWorkerInit,
          [port],
        );
      });
  } else if ((msg as ToMlWorker | null)?.type === 'dispose') {
    worker?.terminate();
    worker = null;
  }
});
