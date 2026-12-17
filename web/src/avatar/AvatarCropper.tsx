import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Crops an image to the round avatar frame: drag to move it, slide to zoom. `onChange` gets the result as a 384×384
 * JPEG data URL (the size PATCH /api/bots accepts), after every move.
 *
 * The image starts scaled to cover the frame and centred; zoom goes from that to 4×. Moving is clamped so the
 * frame is always filled, so the saved avatar never has empty corners.
 */
const VIEW = 240;
const OUT = 384;

export async function loadImage(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.decoding = 'async';
  img.src = src;
  await img.decode();
  return img;
}

/** A file the person picked, checked and read as a data URL. */
export async function readImageFile(file: File): Promise<string> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 12 * 1024 * 1024) {
    throw new Error('Choose a JPG, PNG or WebP up to 12 MB.');
  }
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read that file.'));
    r.readAsDataURL(file);
  });
}

export function AvatarCropper({ src, onChange }: { src: string; onChange: (jpeg: string) => void }) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  useEffect(() => {
    let alive = true;
    setImg(null); setError(null); setZoom(1); setOffset({ x: 0, y: 0 });
    loadImage(src).then((i) => alive && setImg(i)).catch(() => alive && setError('That image could not be opened.'));
    return () => { alive = false; };
  }, [src]);

  // Size of the image in the frame, in frame pixels.
  const cover = img ? VIEW / Math.min(img.naturalWidth, img.naturalHeight) : 1;
  const w = img ? img.naturalWidth * cover * zoom : VIEW;
  const h = img ? img.naturalHeight * cover * zoom : VIEW;
  const clamp = useCallback((x: number, y: number) => ({
    x: Math.min(0, Math.max(VIEW - w, x)),
    y: Math.min(0, Math.max(VIEW - h, y)),
  }), [w, h]);
  // Top-left of the image in the frame: centred, then moved by the offset.
  const pos = clamp((VIEW - w) / 2 + offset.x, (VIEW - h) / 2 + offset.y);

  useEffect(() => {
    if (!img) return;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = OUT;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const k = OUT / VIEW;
    ctx.fillStyle = '#11141d';
    ctx.fillRect(0, 0, OUT, OUT);
    ctx.drawImage(img, pos.x * k, pos.y * k, w * k, h * k);
    onChange(canvas.toDataURL('image/jpeg', 0.84));
    // pos is derived from these; listing them keeps the effect from running on every render.
  }, [img, pos.x, pos.y, w, h, onChange]);

  const move = (dx: number, dy: number) => {
    const next = clamp(pos.x + dx, pos.y + dy);
    setOffset({ x: next.x - (VIEW - w) / 2, y: next.y - (VIEW - h) / 2 });
  };

  if (error) return <div className="avatar-crop__error" role="alert">{error}</div>;
  return (
    <div className="avatar-crop">
      <div
        className="avatar-crop__frame"
        style={{ width: VIEW, height: VIEW }}
        tabIndex={0}
        role="img"
        aria-label="Avatar crop. Drag, or use the arrow keys, to move the picture."
        onPointerDown={(e) => { (e.target as Element).setPointerCapture?.(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, ox: pos.x, oy: pos.y }; }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const next = clamp(d.ox + e.clientX - d.x, d.oy + e.clientY - d.y);
          setOffset({ x: next.x - (VIEW - w) / 2, y: next.y - (VIEW - h) / 2 });
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 20 : 5;
          const keys: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
          if (keys[e.key]) { e.preventDefault(); move(...keys[e.key]); }
        }}
      >
        {img && <img src={src} alt="" draggable={false} style={{ position: 'absolute', left: pos.x, top: pos.y, width: w, height: h }} />}
        <span className="avatar-crop__ring" aria-hidden />
      </div>
      <label className="avatar-crop__zoom">
        <span>Zoom</span>
        <input type="range" min={1} max={4} step={0.01} value={zoom} disabled={!img} onChange={(e) => setZoom(Number(e.target.value))} />
      </label>
    </div>
  );
}
