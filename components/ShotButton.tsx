'use client';

import { useEffect, useState } from 'react';
import BottomSheet from '@/components/BottomSheet';
import { captureFullPage, shareShot, shotFileName } from '@/lib/fullPageShot';

/** A page with a down arrow: "the whole page". */
const ShotIcon = (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
    <path d="M12 11v6" />
    <path d="m9 14 3 3 3-3" />
  </svg>
);

type Shot = { blob: Blob; url: string; name: string };

/**
 * Header button: the whole screen, scrolled-off parts included, as one tall
 * image. Tap → capture → a sheet with the picture and SHARE (Save Image, Copy,
 * Messages…). Two taps because iOS only opens the share sheet straight from one.
 */
export default function ShotButton() {
  const [busy, setBusy] = useState(false);
  const [shot, setShot] = useState<Shot | null>(null);
  const [error, setError] = useState('');

  useEffect(() => () => { if (shot) URL.revokeObjectURL(shot.url); }, [shot]);

  const capture = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const blob = await captureFullPage();
      setShot({ blob, url: URL.createObjectURL(blob), name: shotFileName() });
    } catch {
      setError('Couldn’t capture this screen. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const share = async () => {
    if (!shot) return;
    try {
      await shareShot(shot.blob, shot.name);
    } catch {
      setError('Couldn’t open sharing. Press and hold the picture to save or copy it.');
    }
  };

  const close = () => { setShot(null); setError(''); };

  return (
    <>
      <button
        type="button"
        onClick={capture}
        aria-label="Full-page screenshot"
        aria-busy={busy}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 44, height: 44, marginRight: -8, color: 'var(--ink-2)', background: 'none', border: 0, padding: 0, cursor: 'pointer', opacity: busy ? 0.4 : 1 }}
      >
        {ShotIcon}
      </button>
      {(shot || error) && (
        <div data-shot-hide>
          <BottomSheet
            label="Full-page screenshot"
            onClose={close}
            fixed
            header={<div style={{ padding: '16px 16px 8px', font: '800 18px/1 var(--font-display)', letterSpacing: '.04em' }}>FULL-PAGE SCREENSHOT</div>}
          >
            <div style={{ padding: '4px 16px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
              {error && <div style={{ font: '500 13px/1.4 var(--font-body)', color: 'var(--ink-2)' }}>{error}</div>}
              {shot && (
                <>
                  <button
                    type="button"
                    onClick={share}
                    style={{ height: 44, background: 'var(--volt)', color: 'var(--on-volt)', border: 0, borderRadius: 2, font: '800 14px/1 var(--font-display)', letterSpacing: '.12em', cursor: 'pointer' }}
                  >
                    SHARE
                  </button>
                  {/* eslint-disable-next-line @next/next/no-img-element -- a local blob */}
                  <img src={shot.url} alt="Full-page screenshot of this screen" style={{ width: '100%', height: 'auto', border: '1px solid var(--edge)', borderRadius: 2 }} />
                </>
              )}
            </div>
          </BottomSheet>
        </div>
      )}
    </>
  );
}
