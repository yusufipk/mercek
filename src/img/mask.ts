// Selection masks. A mask is a canvas the size of the document whose alpha
// channel is the selection (opaque white = selected).
import { cloneCanvas, ctx2d, makeCanvas, type Canvas } from './canvas';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type CombineMode = 'replace' | 'add' | 'subtract';

export function emptyMask(w: number, h: number): Canvas {
  return makeCanvas(w, h);
}

export function fullMask(w: number, h: number): Canvas {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  return c;
}

export function combine(base: Canvas | null, add: Canvas, mode: CombineMode): Canvas {
  if (!base || mode === 'replace') return cloneCanvas(add);
  const out = cloneCanvas(base);
  // Masks of different sizes belong to different versions; mixing them would stretch one.
  if (add.width !== out.width || add.height !== out.height) return out;
  const ctx = ctx2d(out);
  ctx.globalCompositeOperation = mode === 'add' ? 'source-over' : 'destination-out';
  ctx.drawImage(add, 0, 0, out.width, out.height);
  return out;
}

export function invert(mask: Canvas): Canvas {
  const out = fullMask(mask.width, mask.height);
  const ctx = ctx2d(out);
  ctx.globalCompositeOperation = 'destination-out';
  ctx.drawImage(mask, 0, 0);
  return out;
}

/** Bounding box of the selected pixels, or null when nothing is selected. */
export function bbox(mask: Canvas, threshold = 16): Rect | null {
  const { width: w, height: h } = mask;
  const d = ctx2d(mask, true).getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4 + 3;
    for (let x = 0; x < w; x++) {
      if (d[row + x * 4] > threshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** Share of the document that is selected, 0..1. */
export function coverage(mask: Canvas): number {
  const s = makeCanvas(Math.min(mask.width, 200), Math.min(mask.height, 200));
  const ctx = ctx2d(s, true);
  ctx.drawImage(mask, 0, 0, s.width, s.height);
  const d = ctx.getImageData(0, 0, s.width, s.height).data;
  let sum = 0;
  for (let i = 3; i < d.length; i += 4) sum += d[i];
  return sum / (255 * s.width * s.height);
}

const hasFilter = typeof CanvasRenderingContext2D !== 'undefined' && 'filter' in CanvasRenderingContext2D.prototype;

/** Gaussian-like blur of a whole canvas, alpha included. */
export function blur(src: Canvas, radius: number): Canvas {
  if (radius <= 0.2) return cloneCanvas(src);
  const out = makeCanvas(src.width, src.height);
  const { width: w, height: h } = src;
  const pad = Math.ceil(radius * 3) + 1;
  // Some browsers refuse canvases above about 16.7 million pixels; the padded copy must stay under that.
  if (hasFilter && (w + 2 * pad) * (h + 2 * pad) <= 16_000_000) {
    const ctx = ctx2d(out);
    // The filter treats everything outside the canvas as empty, which would fade
    // a mask that touches the photo's edge. The edge pixels are repeated outwards first.
    const wide = makeCanvas(w + 2 * pad, h + 2 * pad);
    const wctx = ctx2d(wide);
    wctx.imageSmoothingEnabled = false;
    wctx.drawImage(src, pad, pad);
    wctx.drawImage(src, 0, 0, 1, h, 0, pad, pad, h);
    wctx.drawImage(src, w - 1, 0, 1, h, pad + w, pad, pad, h);
    wctx.drawImage(src, 0, 0, w, 1, pad, 0, w, pad);
    wctx.drawImage(src, 0, h - 1, w, 1, pad, pad + h, w, pad);
    wctx.drawImage(src, 0, 0, 1, 1, 0, 0, pad, pad);
    wctx.drawImage(src, w - 1, 0, 1, 1, pad + w, 0, pad, pad);
    wctx.drawImage(src, 0, h - 1, 1, 1, 0, pad + h, pad, pad);
    wctx.drawImage(src, w - 1, h - 1, 1, 1, pad + w, pad + h, pad, pad);
    ctx.filter = `blur(${radius}px)`;
    ctx.drawImage(wide, -pad, -pad);
    ctx.filter = 'none';
    return out;
  }
  // Without canvas filters, or on a canvas too large to pad: three box blurs on the alpha channel, which repeat the edges themselves.
  const ctx = ctx2d(out, true);
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, out.width, out.height);
  boxBlurAlpha(img, Math.max(1, Math.round(radius)));
  ctx.putImageData(img, 0, 0);
  return out;
}

function boxBlurAlpha(img: ImageData, r: number) {
  const { width: w, height: h, data } = img;
  const a = new Float32Array(w * h);
  const b = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) a[i] = data[i * 4 + 3];
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) {
      let sum = 0;
      for (let x = -r; x <= r; x++) sum += a[y * w + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        b[y * w + x] = sum / (2 * r + 1);
        sum += a[y * w + Math.min(w - 1, x + r + 1)] - a[y * w + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += b[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = sum / (2 * r + 1);
        sum += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x];
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 255;
    data[i * 4 + 3] = a[i];
  }
}

export interface Island {
  /** Where the island sits in the mask, with a margin around it. */
  rect: Rect;
  /** The mask's own alpha inside `rect`, limited to this island. */
  mask: Canvas;
  /** The area that belongs to this island inside `rect`, as plain coverage. */
  region: Canvas;
}

/**
 * Splits a mask into its separate islands, largest first. Each comes back as a
 * crop, so a large photo with many objects does not need a full-size canvas per
 * object. Islands smaller than `minShare` of the frame (and never fewer than
 * four grid cells) are left out, as are those beyond `max`; `dropped` counts them.
 */
export function islands(mask: Canvas, minShare = 0.003, max = 8): { parts: Island[]; dropped: number } {
  const k = Math.min(1, 512 / Math.max(mask.width, mask.height));
  const w = Math.max(1, Math.round(mask.width * k));
  const h = Math.max(1, Math.round(mask.height * k));
  const small = makeCanvas(w, h);
  const sctx = ctx2d(small, true);
  // Averaged down, so thin parts such as stems and handles still register.
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(mask, 0, 0, w, h);
  const a = sctx.getImageData(0, 0, w, h).data;
  const owner = new Int32Array(w * h);
  const areas: number[] = [0];
  const stack: number[] = [];
  for (let start = 0; start < w * h; start++) {
    if (owner[start] || a[start * 4 + 3] <= 96) continue;
    const id = areas.length;
    let area = 0;
    owner[start] = id;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!;
      area++;
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (owner[j] || a[j * 4 + 3] <= 96) continue;
          owner[j] = id;
          stack.push(j);
        }
    }
    areas.push(area);
  }
  const all = areas.map((area, id) => ({ area, id })).filter((x) => x.id > 0);
  const keep = all
    .filter((x) => x.area >= Math.max(4, minShare * w * h))
    .sort((p, q) => q.area - p.area)
    .slice(0, max);

  // The cells around each island go to the nearest island, about 24 px out, so a soft
  // edge stays whole and no pixel between two neighbours is handed to both.
  const reach = Math.max(2, Math.ceil(24 * k));
  let frontier: number[] = [];
  for (let i = 0; i < w * h; i++) if (owner[i]) frontier.push(i);
  for (let step = 0; step < reach && frontier.length; step++) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (owner[j]) continue;
          owner[j] = owner[i];
          next.push(j);
        }
    }
    frontier = next;
  }

  const sx = mask.width / w;
  const sy = mask.height / h;
  const parts = keep.map(({ id }) => {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        if (owner[y * w + x] !== id) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    const cw = x1 - x0 + 1;
    const ch = y1 - y0 + 1;
    const cells = makeCanvas(cw, ch);
    const cctx = ctx2d(cells, true);
    const img = cctx.createImageData(cw, ch);
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++)
        if (owner[(y + y0) * w + x + x0] === id) {
          const p = (y * cw + x) * 4;
          img.data[p] = img.data[p + 1] = img.data[p + 2] = img.data[p + 3] = 255;
        }
    cctx.putImageData(img, 0, 0);
    const left = Math.floor(x0 * sx);
    const top = Math.floor(y0 * sy);
    const rect: Rect = { x: left, y: top, w: Math.min(mask.width, Math.ceil((x1 + 1) * sx)) - left, h: Math.min(mask.height, Math.ceil((y1 + 1) * sy)) - top };
    const region = makeCanvas(rect.w, rect.h);
    ctx2d(region).drawImage(cells, x0 * sx - left, y0 * sy - top, cw * sx, ch * sy);
    const own = makeCanvas(rect.w, rect.h);
    const octx = ctx2d(own);
    octx.drawImage(mask, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
    octx.globalCompositeOperation = 'destination-in';
    octx.drawImage(region, 0, 0);
    return { rect, mask: own, region };
  });
  return { parts, dropped: all.length - keep.length };
}

/** Turns soft alpha into an edge at `level` (0..255): a hard one, or with a finite `gain` one that many times steeper than it was. */
export function threshold(src: Canvas, level: number, gain = Infinity): Canvas {
  const out = cloneCanvas(src);
  const ctx = ctx2d(out, true);
  const img = ctx.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = d[i + 1] = d[i + 2] = 255;
    d[i + 3] = gain === Infinity ? (d[i + 3] > level ? 255 : 0) : 128 + (d[i + 3] - level) * gain;
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

/** Grows (px > 0) or shrinks (px < 0) the selection. */
export function grow(mask: Canvas, px: number): Canvas {
  if (Math.abs(px) < 0.5) return cloneCanvas(mask);
  // Blurring a hard edge and cutting it low moves the edge outwards, cutting it high moves it inwards.
  const soft = blur(mask, Math.abs(px) / 1.6);
  return threshold(soft, px > 0 ? 14 : 241);
}

export const feather = (mask: Canvas, radius: number) => blur(mask, radius);

/**
 * The selection as it is drawn over the photo: its area tinted, with an orange line around it and a white one around
 * that, so it stays visible on any photo. For display only, so its edges are smoothed instead of cut hard.
 */
export function selectionOverlay(mask: Canvas, width: number, area: string): Canvas {
  // As in `grow`; the gain leaves about one pixel between empty and full, and is enough to keep empty at zero.
  const grown = (px: number) => threshold(blur(mask, px / 1.6), 14, Math.max(10, px * 6));
  const out = tint(grown(width * 2.2), '#ffffff');
  const ctx = ctx2d(out);
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(tint(grown(width), '#ff7a1a'), 0, 0);
  ctx.globalCompositeOperation = 'destination-out';
  ctx.drawImage(mask, 0, 0);
  // Added up, line and area fill a soft edge pixel together and no photo shows between them.
  ctx.globalCompositeOperation = 'lighter';
  ctx.drawImage(tint(mask, area), 0, 0);
  return out;
}

/** The mask filled with one colour, for the on-canvas overlay. `reuse` is drawn over when it has the right size. */
export function tint(mask: Canvas, color: string, scale = 1, reuse: Canvas | null = null): Canvas {
  const w = Math.max(1, Math.round(mask.width * scale));
  const h = Math.max(1, Math.round(mask.height * scale));
  const out = reuse?.width === w && reuse.height === h ? reuse : makeCanvas(w, h);
  const ctx = ctx2d(out);
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(mask, 0, 0, w, h);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  return out;
}

/** Black-and-white image of the mask (white = edit), as image models expect it. */
export function toBlackWhite(mask: Canvas, rect?: Rect, outW?: number, outH?: number): Canvas {
  const r = rect ?? { x: 0, y: 0, w: mask.width, h: mask.height };
  const out = makeCanvas(outW ?? r.w, outH ?? r.h);
  const ctx = ctx2d(out);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(mask, r.x, r.y, r.w, r.h, 0, 0, out.width, out.height);
  return out;
}

export function rectMask(w: number, h: number, r: Rect): Canvas {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.fillStyle = '#fff';
  ctx.fillRect(r.x, r.y, r.w, r.h);
  return c;
}

export function polygonMask(w: number, h: number, pts: { x: number; y: number }[]): Canvas {
  const c = makeCanvas(w, h);
  if (pts.length < 3) return c;
  const ctx = ctx2d(c);
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y);
  ctx.closePath();
  ctx.fill();
  return c;
}

/** Paints one brush segment into a mask, adding or erasing. */
export function strokeMask(mask: Canvas, from: { x: number; y: number }, to: { x: number; y: number }, size: number, erase: boolean) {
  const ctx = ctx2d(mask);
  ctx.save();
  ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
  ctx.strokeStyle = '#fff';
  ctx.fillStyle = '#fff';
  ctx.lineWidth = size;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(to.x, to.y, size / 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function clampRect(r: Rect, w: number, h: number): Rect {
  const x = Math.max(0, Math.min(w - 1, Math.round(r.x)));
  const y = Math.max(0, Math.min(h - 1, Math.round(r.y)));
  return { x, y, w: Math.max(1, Math.min(w - x, Math.round(r.w))), h: Math.max(1, Math.min(h - y, Math.round(r.h))) };
}
