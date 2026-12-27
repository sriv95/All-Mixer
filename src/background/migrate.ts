import { pruneModel, type ModelFiles } from '../shared/model-files';
import { HQ_NOTICE_KEY, MEMORY_ID, MODEL_IDS, keyInstalled, keyProgress, keyRemote, modelFileNames, type ModelId } from '../shared/model-store';

type Area = { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void> };

/** Model ids that were removed: High quality before Duality (roformer, Kim Vocal 2) and Best Karaoke (kara2). */
const OLD_HQ = ['roformer', 'kim2', 'kara2'] as unknown as ModelId[];
const KIM2 = 'kim2' as ModelId;
const SPEEDS_KEY = 'mlSpeeds'; // src/ml/ml-page.ts

/** The new High quality model is on disk (either file). */
const HQ_IDS: readonly ModelId[] = ['duality', 'duality-mem'];

/** Ends the High quality notice for good once the new model is downloaded. */
export async function endHqNotice(area: Area): Promise<void> {
  if ((await area.get(HQ_NOTICE_KEY))[HQ_NOTICE_KEY] !== true) return;
  for (const id of HQ_IDS) if ((await area.get(keyInstalled(id)))[keyInstalled(id)]) return area.set({ [HQ_NOTICE_KEY]: false });
}

/**
 * Turns the notice on for someone who used Kim Vocal 2: downloaded, run on this GPU (a remembered speed), or selected
 * in a tab. Must run before the records and speeds below are dropped. A stored value (also false) is never replaced.
 */
async function startHqNotice(area: Area, tabs: Promise<Record<string, unknown>>): Promise<void> {
  const rawTabs = Object.values(await tabs); // read first: TabStore rewrites 'kim2' to 'mdx'
  if ((await area.get(HQ_NOTICE_KEY))[HQ_NOTICE_KEY] !== undefined) return;
  const downloaded = (await area.get(keyInstalled(KIM2)))[keyInstalled(KIM2)] !== undefined;
  const speeds = (await area.get(SPEEDS_KEY))[SPEEDS_KEY] as object | undefined;
  const ran = Object.keys(speeds ?? {}).some((k) => k.startsWith('kim2|'));
  const selected = rawTabs.some((v) => (v as { mlModel?: unknown } | null)?.mlModel === 'kim2');
  if (downloaded || ran || selected) await area.set({ [HQ_NOTICE_KEY]: true });
}

/**
 * Run at install / update / browser start; safe to repeat.
 * 0. Note that the user had Kim Vocal 2, for the popup notice (`session`: the raw per-tab settings).
 * 1. Delete the OPFS chunks of every file that no model in MODEL_IDS owns (a model that was dropped).
 * 2. Forget the dropped models' records (remote, progress, installed) and remembered speeds.
 * Stored selections of the old ids are remapped in normalizeSettings (src/shared/settings.ts).
 */
export async function migrateModels(area: Area, files: ModelFiles, session: Promise<Record<string, unknown>> = Promise.resolve({})): Promise<void> {
  await startHqNotice(area, session);
  await endHqNotice(area);
  const known = new Set(MODEL_IDS.flatMap(modelFileNames));
  for (const n of await files.list()) {
    const file = /^v\d+-(.+)\.\d{4}$/.exec(n)?.[1];
    if (file && !known.has(file)) await files.remove(n);
  }
  const speeds = (await area.get(SPEEDS_KEY))[SPEEDS_KEY] as Record<string, unknown> | undefined;
  if (speeds) {
    const keep = Object.entries(speeds).filter(([k]) => !OLD_HQ.some((o) => k.startsWith(`${o}|`)));
    if (keep.length < Object.keys(speeds).length) await area.set({ [SPEEDS_KEY]: Object.fromEntries(keep) });
  }
  for (const o of OLD_HQ) {
    await area.remove(keyRemote(o));
    await area.remove(keyProgress(o));
    await area.remove(keyInstalled(o));
  }
  // One file per model: a crash after the memory file finished but before the install removed the legacy file leaves both.
  for (const [legacy, mem] of Object.entries(MEMORY_ID)) {
    if (!(await area.get(keyInstalled(mem)))[keyInstalled(mem)]) continue;
    await area.remove(keyInstalled(legacy as ModelId));
    await area.remove(keyProgress(legacy as ModelId));
    await pruneModel(files, legacy as ModelId, { version: 0, files: {} });
  }
}
