// Pixel operations that keep an edit local: only the edited region is taken
// from a generated result, everything else stays the original pixels.
import { cloneCanvas, ctx2d, makeCanvas, scaled, type Canvas } from './canvas';
import { bbox, blur, clampRect, grow, threshold, type Rect } from './mask';

/** Aspect ratios Nano Banana 3 accepts. */
export const RATIOS: [string, number][] = [
  ['1:1', 1], ['3:2', 3 / 2], ['2:3', 2 / 3], ['4:3', 4 / 3], ['3:4', 3 / 4], ['4:5', 4 / 5], ['5:4', 5 / 4],
  ['9:16', 9 / 16], ['16:9', 16 / 9], ['21:9', 21 / 9], ['4:1', 4], ['1:4', 1 / 4], ['8:1', 8], ['1:8', 1 / 8],
];

export function nearestRatio(w: number, h: number): { name: string; value: number; exact: boolean } {
  const r = w / h;
  let best = RATIOS[0];
  for (const c of RATIOS) if (Math.abs(Math.log(c[1] / r)) < Math.abs(Math.log(best[1] / r))) best = c;
  return { name: best[0], value: best[1], exact: Math.abs(best[1] / r - 1) < 0.012 };
}

export interface CropPlan {
  rect: Rect;
  /** Supported ratio the crop has, or null when the whole frame is sent as it is. */
  ratio: string | null;
  whole: boolean;
}

/**
 * Picks the smallest crop around a selection that has a ratio the model
 * accepts and still fits inside the document. Editing a crop instead of the
 * whole image keeps the rest untouched and gives the region more resolution.
 */
export function planCrop(docW: number, docH: number, sel: Rect, padRatio = 0.35, minPad = 48): CropPlan {
  const px = Math.max(minPad, sel.w * padRatio);
  const py = Math.max(minPad, sel.h * padRatio);
  const want = { x: sel.x - px, y: sel.y - py, w: sel.w + 2 * px, h: sel.h + 2 * py };
  const cx = want.x + want.w / 2;
  const cy = want.y + want.h / 2;
  let best: { rect: Rect; ratio: string; area: number } | null = null;
  for (const [name, r] of RATIOS) {
    let w = Math.max(want.w, want.h * r);
    let h = w / r;
    if (w > docW || h > docH) continue;
    w = Math.round(w);
    h = Math.round(h);
    const x = Math.round(Math.max(0, Math.min(docW - w, cx - w / 2)));
    const y = Math.round(Math.max(0, Math.min(docH - h, cy - h / 2)));
    const area = w * h;
    if (!best || area < best.area) best = { rect: { x, y, w, h }, ratio: name, area };
  }
  if (!best || best.area > docW * docH * 0.72) {
    const near = nearestRatio(docW, docH);
    return { rect: { x: 0, y: 0, w: docW, h: docH }, ratio: near.exact ? near.name : null, whole: true };
  }
  return { rect: best.rect, ratio: best.ratio, whole: false };
}

export function cropCanvas(src: Canvas, r: Rect): Canvas {
  const c = makeCanvas(r.w, r.h);
  ctx2d(c).drawImage(src, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
  return c;
}

function gray(c: Canvas, w: number, h: number): Float32Array {
  const s = makeCanvas(w, h);
  const ctx = ctx2d(s, true);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(c, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return g;
}

function alphaOf(c: Canvas, w: number, h: number): Uint8Array {
  const s = makeCanvas(w, h);
  const ctx = ctx2d(s, true);
  ctx.drawImage(c, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const a = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) a[i] = d[i * 4 + 3];
  return a;
}

export interface Alignment {
  dx: number;
  dy: number;
  /** Mean absolute difference outside the edited area before and after alignment (0..255). */
  before: number;
  after: number;
}

/**
 * Generated results sometimes come back shifted by a few pixels. This finds
 * the shift that best lines the untouched surroundings up with the original.
 * `keep` marks the pixels that should not have changed.
 */
export function estimateShift(orig: Canvas, result: Canvas, keep: Canvas, range = 6): Alignment {
  const max = Math.max(orig.width, orig.height);
  const k = Math.min(1, 360 / max);
  let found = shiftSearch(orig, result, keep, k, 0, 0, Math.max(1, Math.round(range * k)));
  // On a large crop one coarse pixel covers several real ones, so the estimate is refined at a finer scale.
  if (1 / k > 2) {
    const k2 = Math.min(1, 1100 / max);
    found = shiftSearch(orig, result, keep, k2, Math.round(found.dx * k2), Math.round(found.dy * k2), Math.ceil(k2 / k) + 1);
  }
  // Only trust a shift that is clearly better than leaving the result where it is.
  if (found.err < found.zero * 0.85) return { dx: found.dx, dy: found.dy, before: found.zero, after: found.err };
  return { dx: 0, dy: 0, before: found.zero, after: found.zero };
}

/** Best offset (in original pixels) within `r` scaled pixels of (cx, cy), compared at scale `k`. */
function shiftSearch(orig: Canvas, result: Canvas, keep: Canvas, k: number, cx: number, cy: number, r: number) {
  const w = Math.max(8, Math.round(orig.width * k));
  const h = Math.max(8, Math.round(orig.height * k));
  const a = gray(orig, w, h);
  const b = gray(result, w, h);
  const m = alphaOf(keep, w, h);
  const edge = Math.max(Math.abs(cx), Math.abs(cy)) + r;
  const errAt = (dx: number, dy: number) => {
    let sum = 0;
    let n = 0;
    for (let y = edge; y < h - edge; y += 2)
      for (let x = edge; x < w - edge; x += 2) {
        const i = y * w + x;
        if (m[i] < 200) continue;
        sum += Math.abs(a[i] - b[(y - dy) * w + (x - dx)]);
        n++;
      }
    return n ? sum / n : Infinity;
  };
  const zero = errAt(0, 0);
  let best = { dx: 0, dy: 0, err: zero };
  for (let dy = cy - r; dy <= cy + r; dy++)
    for (let dx = cx - r; dx <= cx + r; dx++) {
      const err = errAt(dx, dy);
      if (err < best.err) best = { dx, dy, err };
    }
  return { dx: best.dx / k, dy: best.dy / k, err: best.err, zero };
}

/** Per-channel offset that brings the result's tone in line with the original where both should match. */
export function toneOffset(orig: Canvas, result: Canvas, keep: Canvas): [number, number, number] {
  const w = Math.min(200, orig.width);
  const h = Math.max(1, Math.round((orig.height / orig.width) * w));
  const get = (c: Canvas) => {
    const s = makeCanvas(w, h);
    const ctx = ctx2d(s, true);
    ctx.drawImage(c, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  };
  const a = get(orig), b = get(result), m = alphaOf(keep, w, h);
  const sum = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (m[i] < 200) continue;
    for (let c = 0; c < 3; c++) sum[c] += a[i * 4 + c] - b[i * 4 + c];
    n++;
  }
  if (!n) return [0, 0, 0];
  return sum.map((s) => Math.max(-24, Math.min(24, s / n))) as [number, number, number];
}

function addOffset(c: Canvas, off: [number, number, number]): Canvas {
  if (off.every((v) => Math.abs(v) < 0.75)) return c;
  const out = cloneCanvas(c);
  const ctx = ctx2d(out, true);
  const img = ctx.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] += off[0];
    d[i + 1] += off[1];
    d[i + 2] += off[2];
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

export interface PatchInfo {
  /** The feathered patch, the size of `rect`, transparent outside the edit. */
  patch: Canvas;
  rect: Rect;
  shift: Alignment;
}

/**
 * Builds the patch for a regional edit: the generated crop, aligned and tone
 * matched to the original, cut to the feathered edit mask.
 * `editMask` is document sized; `result` covers `rect`.
 */
export function buildPatch(orig: Canvas, result: Canvas, editMask: Canvas, rect: Rect, featherPx: number): PatchInfo {
  const origCrop = cropCanvas(orig, rect);
  let res = scaled(result, rect.w, rect.h);
  const maskCrop = cropCanvas(editMask, rect);
  // "keep" = the surroundings inside the crop that the model was told not to touch.
  const keep = makeCanvas(rect.w, rect.h);
  const kctx = ctx2d(keep);
  kctx.fillStyle = '#fff';
  kctx.fillRect(0, 0, rect.w, rect.h);
  kctx.globalCompositeOperation = 'destination-out';
  kctx.drawImage(grow(maskCrop, featherPx * 2 + 4), 0, 0);
  const shift = estimateShift(origCrop, res, keep);
  if (shift.dx || shift.dy) {
    const moved = makeCanvas(rect.w, rect.h);
    const mctx = ctx2d(moved);
    mctx.drawImage(res, 0, 0);
    mctx.drawImage(res, shift.dx, shift.dy);
    res = moved;
  }
  res = addOffset(res, toneOffset(origCrop, res, keep));
  const patch = makeCanvas(rect.w, rect.h);
  const pctx = ctx2d(patch);
  pctx.drawImage(res, 0, 0);
  pctx.globalCompositeOperation = 'destination-in';
  pctx.drawImage(blur(maskCrop, featherPx), 0, 0);
  return { patch, rect, shift };
}

/** Draws a patch over a copy of the base image. */
export function applyPatch(base: Canvas, p: { patch: Canvas; rect: Rect }): Canvas {
  const out = cloneCanvas(base);
  ctx2d(out).drawImage(p.patch, p.rect.x, p.rect.y);
  return out;
}

export interface Diff {
  canvas: Canvas;
  /** Share of pixels that differ visibly, 0..1. */
  changed: number;
  /** Mean absolute difference, 0..255. */
  mean: number;
}

/** Pixel difference of two images as a heat map (black = identical). */
export function diff(a: Canvas, b: Canvas, gain = 4): Diff {
  const w = a.width;
  const h = a.height;
  const bb = b.width === w && b.height === h ? b : scaled(b, w, h);
  const da = ctx2d(cloneCanvas(a), true).getImageData(0, 0, w, h).data;
  const db = ctx2d(cloneCanvas(bb), true).getImageData(0, 0, w, h).data;
  const out = makeCanvas(w, h);
  const ctx = ctx2d(out);
  const img = ctx.createImageData(w, h);
  const o = img.data;
  let changed = 0;
  let total = 0;
  for (let i = 0; i < da.length; i += 4) {
    const dv = (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3 + Math.abs(da[i + 3] - db[i + 3]) / 2;
    total += dv;
    if (dv > 6) changed++;
    const v = Math.min(255, dv * gain);
    // Black through orange to white, so small and large changes are both readable.
    o[i] = Math.min(255, v * 2);
    o[i + 1] = Math.max(0, Math.min(255, v * 1.6 - 90));
    o[i + 2] = Math.max(0, Math.min(255, (v - 190) * 4));
    o[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { canvas: out, changed: changed / (w * h), mean: total / (w * h) };
}

/**
 * Mask of the areas a full-frame result really changed. Used to keep the
 * original pixels everywhere else when an edit had no mask to go by.
 */
export function changeMask(orig: Canvas, result: Canvas, level = 22): { mask: Canvas; share: number } {
  const k = Math.min(1, 512 / Math.max(orig.width, orig.height));
  const w = Math.round(orig.width * k);
  const h = Math.round(orig.height * k);
  const get = (c: Canvas) => {
    const s = makeCanvas(w, h);
    const ctx = ctx2d(s, true);
    ctx.filter = 'blur(1.5px)';
    ctx.drawImage(c, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  };
  const a = get(orig), b = get(result);
  const m = makeCanvas(w, h);
  const ctx = ctx2d(m, true);
  const img = ctx.createImageData(w, h);
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    const dv = Math.max(Math.abs(a[i * 4] - b[i * 4]), Math.abs(a[i * 4 + 1] - b[i * 4 + 1]), Math.abs(a[i * 4 + 2] - b[i * 4 + 2]));
    const on = dv > level;
    if (on) n++;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = 255;
    img.data[i * 4 + 3] = on ? 255 : 0;
  }
  ctx.putImageData(img, 0, 0);
  // Close gaps and drop speckle, then scale back to document size.
  const solid = grow(grow(grow(m, 5), -7), 6);
  const full = makeCanvas(orig.width, orig.height);
  const fctx = ctx2d(full);
  fctx.imageSmoothingQuality = 'high';
  fctx.drawImage(solid, 0, 0, full.width, full.height);
  return { mask: threshold(blur(full, 2 / k), 110), share: n / (w * h) };
}

/** Mean absolute difference inside a mask, 0..255. Tells whether a cutout kept the original pixels. */
export function differenceInside(a: Canvas, b: Canvas, mask: Canvas): number {
  const w = Math.min(256, a.width);
  const h = Math.max(1, Math.round((a.height / a.width) * w));
  const get = (c: Canvas) => {
    const s = makeCanvas(w, h);
    const ctx = ctx2d(s, true);
    ctx.drawImage(c, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  };
  const da = get(a), db = get(b), m = alphaOf(mask, w, h);
  let sum = 0;
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (m[i] < 220) continue;
    sum += (Math.abs(da[i * 4] - db[i * 4]) + Math.abs(da[i * 4 + 1] - db[i * 4 + 1]) + Math.abs(da[i * 4 + 2] - db[i * 4 + 2])) / 3;
    n++;
  }
  return n ? sum / n : 255;
}

/** The alpha channel of an image as a mask canvas. */
export function alphaMask(src: Canvas): Canvas {
  const out = cloneCanvas(src);
  const ctx = ctx2d(out, true);
  const img = ctx.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = 255;
  ctx.putImageData(img, 0, 0);
  return out;
}

/** Original pixels cut out by a mask, cropped to the mask's bounds. */
export function cutout(src: Canvas, mask: Canvas): { canvas: Canvas; rect: Rect } | null {
  const b = bbox(mask);
  if (!b) return null;
  const rect = clampRect(b, src.width, src.height);
  const c = cropCanvas(src, rect);
  const ctx = ctx2d(c);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(mask, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
  return { canvas: c, rect };
}

export function parseHex(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let s = m[1];
  if (s.length === 3) s = s.split('').map((c) => c + c).join('');
  const n = parseInt(s, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Builds the tint before masking it. Hue and saturation come from the target
 * colour, light and shade stay from the photo, so texture and highlights survive.
 */
export function recolorTint(base: Canvas, hex: string, lightness = 0): Canvas | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  const w = base.width;
  const h = base.height;
  const tinted = cloneCanvas(base);
  const tctx = ctx2d(tinted);
  tctx.globalCompositeOperation = 'color';
  tctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
  tctx.fillRect(0, 0, w, h);
  if (lightness !== 0) {
    // Dark or light targets need the luminance moved too; "color" alone keeps the photo's own.
    tctx.globalCompositeOperation = lightness > 0 ? 'screen' : 'multiply';
    const v = lightness > 0 ? Math.round(255 * lightness * 0.6) : Math.round(255 * (1 + lightness * 0.7));
    tctx.fillStyle = `rgb(${v},${v},${v})`;
    tctx.fillRect(0, 0, w, h);
  }
  return tinted;
}

/** Suggested lightness shift (-1..1) so a very dark or very light target colour reads as such. */
export function lightnessFor(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const l = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  if (l < 0.25) return -(0.25 - l) * 3;
  if (l > 0.8) return (l - 0.8) * 3;
  return 0;
}
