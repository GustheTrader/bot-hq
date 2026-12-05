/** Copying, saving and sharing what a bot wrote. */

export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  try {
    const t = document.createElement('textarea');
    t.value = text; t.style.position = 'fixed'; t.style.opacity = '0';
    document.body.appendChild(t); t.select();
    const ok = document.execCommand('copy');
    t.remove();
    return ok;
  } catch { return false; }
}

/** A file name from the first words of the text. */
export function fileNameFor(text: string, fallback = 'message'): string {
  const words = text.replace(/[#*_`>\[\]()!]/g, ' ').trim().split(/\s+/).slice(0, 6).join('-').toLowerCase();
  const safe = words.replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return `${safe || fallback}.md`;
}

export function downloadText(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The device's own share sheet (mail, messages, other apps), where the browser has one. */
export const canShareNatively = () => typeof navigator !== 'undefined' && typeof navigator.share === 'function';

export async function shareNatively(title: string, text: string): Promise<boolean> {
  try { await navigator.share({ title, text }); return true; } catch { return false; }
}
