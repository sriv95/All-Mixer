import { useEffect, useState } from 'react';
import { HQ_NOTICE_KEY } from '../shared/model-store';
import type { MlModel } from '../worklet/protocol';
import { Btn } from './ui';

/** Says what happened to High quality after the update; shown only while background/migrate.ts keeps the flag on. */
export function HqNotice({ model }: { model: MlModel }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let live = true;
    void chrome.storage.local.get(HQ_NOTICE_KEY).then((o) => {
      if (live) setShow(o[HQ_NOTICE_KEY] === true);
    });
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && HQ_NOTICE_KEY in changes) setShow(changes[HQ_NOTICE_KEY].newValue === true);
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      live = false;
      chrome.storage.onChanged.removeListener?.(onChanged);
    };
  }, []);
  if (!show) return null;
  // The sentence about the model in use must stay true after the user picks another one.
  const text =
    model === 'duality'
      ? 'Download it under Advanced to use it (about 440 MB).'
      : `${model === 'mdx' ? 'You are on Fast (Default) for now. ' : ''}Choose High quality again to download it (about 440 MB).`;
  return (
    <div id="hq-notice" role="status" className="flex items-start gap-3 rounded-[20px] bg-brand-tint p-3.5">
      <div className="min-w-0 flex-1">
        <h2 className="m-0 text-sm font-extrabold">High quality has a new model</h2>
        <p className="m-0 mt-0.5 text-[12.5px] leading-snug text-banner">{text}</p>
      </div>
      <Btn
        id="hq-notice-dismiss"
        tone="small"
        onClick={() => {
          setShow(false);
          void chrome.storage.local.set({ [HQ_NOTICE_KEY]: false });
        }}>
        Dismiss
      </Btn>
    </div>
  );
}
