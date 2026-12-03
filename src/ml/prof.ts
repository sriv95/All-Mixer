// Dev profiling of one stream.process step: named spans in ms, one record per step. Off (sink null) = no timing calls, no change.
// The worker turns it on with the `timing` debug flag (ml-worker.ts) and logs each record as `[all-mixer ml] [prof] {json}`.
let sink: ((r: Record<string, number>) => void) | null = null;
let rec: Record<string, number> | null = null;

export const setProfSink = (fn: ((r: Record<string, number>) => void) | null): void => {
  sink = fn;
};
export const profOn = (): boolean => sink !== null;
/** Adds `ms` to span `name` of the current step. */
export const profAdd = (name: string, ms: number): void => {
  if (!sink) return;
  rec ??= {};
  rec[name] = (rec[name] ?? 0) + ms;
};
/** Ends the step: hands the record to the sink. */
export const profFlush = (): void => {
  if (sink && rec) sink(rec);
  rec = null;
};
export const profNow = (): number => (sink ? performance.now() : 0);
