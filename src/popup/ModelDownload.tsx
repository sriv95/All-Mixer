import { Download } from 'lucide-react';
import { MODEL_LABEL, VOCAL_MODEL_IDS, type ModelId } from '../shared/model-store';
import { installModel, type ModelLine } from './models';
import { Btn } from './ui';

/** The model a cause of the ML worker (src/ml/ml-worker.ts) says must be downloaded first; undefined for any other cause. */
export function missingModelOf(cause: string | undefined): ModelId | undefined {
  if (!cause) return undefined;
  if (cause.includes('no fp16 support: download the Default model') || cause.includes('no usable GPU: download the Default model')) return 'compat';
  return ([...VOCAL_MODEL_IDS, 'drums', 'guitar'] as ModelId[]).find((id) => cause.includes(`the ${MODEL_LABEL[id]} model is not downloaded`));
}

const TICK_MS = 100;
/** No progress bar after this long: show the row instead (the download failed, or has not started yet). */
const ROW_AFTER_MS = 1500;
/** Stop waiting for the progress bar. */
const GIVE_UP_MS = 10_000;
let timer: number | undefined;

/**
 * Scrolls to the progress bar of a model once it is there and the page has stopped moving: the sections that hold it
 * open with an animation, and the bar appears only when storage reports the download.
 */
export function showDownload(id: ModelId): void {
  window.clearInterval(timer);
  let waited = 0;
  let last = '';
  let atRow = false;
  const scroll = (e: Element) => e.scrollIntoView?.({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
  timer = window.setInterval(() => {
    waited += TICK_MS;
    const row = document.querySelector<HTMLElement>(`[data-model="${id}"]`);
    const bar = row?.querySelector('[role=progressbar]');
    const now = row ? `${(bar ?? row).getBoundingClientRect().top}:${document.body.scrollHeight}` : '';
    const still = now === last;
    last = now;
    if (row && still && bar) {
      scroll(bar);
      window.clearInterval(timer);
      return;
    }
    if (row && still && !atRow && waited >= ROW_AFTER_MS) {
      scroll(row);
      atRow = true;
      if (row.dataset.error) window.clearInterval(timer);
    }
    if (waited >= GIVE_UP_MS) window.clearInterval(timer);
  }, TICK_MS);
}

/** The button a banner shows for a model that is not downloaded: starts the download, then shows its progress. */
export function BannerDownload({ line, onShow }: { line: ModelLine; onShow: () => void }) {
  const running = line.progress !== undefined;
  if (!running && !line.button) return null; // installed already (the tab probes again), or it needs a newer extension
  return (
    <Btn id="act-download-model" tone="primary" className="mt-2.5 shadow-none!" onClick={() => { if (!running) installModel(line.id); onShow(); }}>
      <Download size={16} aria-hidden />
      {running ? 'Show progress' : line.button}
    </Btn>
  );
}
