/**
 * Full-page screenshot: the whole screen as one tall PNG, scrolled-off parts
 * included. An iPhone screenshot only gets what's on screen, because every
 * screen scrolls inside its own box in the 100dvh PhoneFrame (and iOS's own
 * "Full Page" option is Safari-only and makes a PDF of the document).
 *
 * How: copy the PhoneFrame into an off-screen box, let every box that scrolls
 * vertically grow to its full height, and draw the copy with modern-screenshot.
 */
import { domToBlob } from 'modern-screenshot';

/** Safari's canvas limit is 16,777,216 pixels; stay a little under it. */
const MAX_CANVAS_AREA = 16_000_000;

const RELAY = (process.env.NEXT_PUBLIC_LIVE_URL ?? '').replace(/\/$/, '');

/** MFL sends team icons without CORS; the relay's /img passes them through with it. */
function imageFetchUrl(url: string) {
  return RELAY && /^https:\/\/([\w-]+\.)*myfantasyleague\.com\//i.test(url)
    ? `${RELAY}/img?u=${encodeURIComponent(url)}`
    : url;
}

async function toDataUrl(url: string): Promise<string | false> {
  try {
    const res = await fetch(imageFetchUrl(url), { mode: 'cors', signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;
    const blob = await res.blob();
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch {
    return false;
  }
}

function scrollsVertically(el: HTMLElement) {
  const { overflowY } = getComputedStyle(el);
  return (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
}

/** Swap images that can't be fetched for their team's initials, as TeamAvatar does on a load error. */
async function settleImages(root: HTMLElement) {
  await Promise.all(Array.from(root.querySelectorAll('img')).map(async (img) => {
    // Off screen, a lazy image would never load (and the capture waits for it).
    img.loading = 'eager';
    const src = img.currentSrc || img.src;
    const data = src.startsWith('data:') ? src : await toDataUrl(src);
    if (data) {
      img.removeAttribute('srcset');
      img.src = data;
      // decode() can hang on an image that never paints; don't let it stall the capture.
      await Promise.race([img.decode().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
      return;
    }
    const chip = img.closest<HTMLElement>('[data-initials]');
    if (chip) chip.textContent = chip.dataset.initials ?? '';
    else img.remove();
  }));
}

export async function captureFullPage(): Promise<Blob> {
  const frame = document.querySelector<HTMLElement>('.phone-frame');
  if (!frame) throw new Error('Nothing to capture');

  const live = [frame, ...Array.from(frame.querySelectorAll<HTMLElement>('*'))];
  const grow = live.map((el) => el instanceof HTMLElement && scrollsVertically(el));

  const copy = frame.cloneNode(true) as HTMLElement;
  const copies = [copy, ...Array.from(copy.querySelectorAll<HTMLElement>('*'))];
  // Same tree, same order: element i of the copy is element i of the page.
  copies.forEach((el, i) => {
    if (!grow[i]) return;
    // hidden, not visible: with height auto nothing inside is cut, but decorations that
    // reach outside the box (the scorebug's 100vh backdrop) stay out of the header.
    Object.assign(el.style, { flex: 'none', height: 'auto', maxHeight: 'none', overflow: 'hidden' });
  });
  copies.forEach((el) => el.removeAttribute('id'));
  // Inputs keep what was typed only as a property, not in the copied markup.
  live.forEach((el, i) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) (copies[i] as HTMLInputElement).value = el.value;
    if (el instanceof HTMLSelectElement) (copies[i] as HTMLSelectElement).value = el.value;
  });
  // The capture button's sheet stays out of the picture.
  copy.querySelectorAll('[data-shot-hide]').forEach((el) => el.remove());
  Object.assign(copy.style, { height: 'auto', minHeight: '0', overflow: 'visible', margin: '0', width: `${frame.offsetWidth}px` });

  const holder = document.createElement('div');
  holder.setAttribute('aria-hidden', 'true');
  Object.assign(holder.style, { position: 'fixed', left: '-10000px', top: '0', width: `${frame.offsetWidth}px`, pointerEvents: 'none' });
  holder.appendChild(copy);
  document.body.appendChild(holder);
  try {
    await settleImages(copy);
    const background = getComputedStyle(frame).backgroundColor;
    // iOS won't draw a canvas over ~16.7M pixels, so long pages come out a little less sharp.
    const area = copy.offsetWidth * copy.offsetHeight;
    const scale = Math.max(0.5, Math.min(window.devicePixelRatio || 2, 3, Math.sqrt(MAX_CANVAS_AREA / area)));
    const blob = await domToBlob(copy, {
      scale,
      backgroundColor: background,
      type: 'image/png',
      maximumCanvasSize: 16384,
    });
    if (!blob) throw new Error('Capture failed');
    return blob;
  } finally {
    holder.remove();
  }
}

/** A file name for the PNG: the-liam-matchups-202612221945.png */
export function shotFileName() {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return `the-liam-${location.pathname.split('/').filter(Boolean).join('-') || 'home'}-${stamp}.png`;
}

/**
 * Open the share sheet (Save Image, Copy, Messages…) or, where there's none,
 * download the PNG. Call it straight from a tap: iOS refuses a share that
 * isn't, which is why capturing and sharing are two taps.
 */
export async function shareShot(blob: Blob, name: string): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const file = new File([blob], name, { type: 'image/png' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'cancelled';
      throw e;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return 'downloaded';
}
