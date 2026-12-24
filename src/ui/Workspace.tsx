// The photo workspace: draws the document, the selection and the compare
// views, and turns pointer input into tool actions. Everything here is local
// and instant; nothing in this file calls a paid tool.
import { useEffect, useRef, useState } from 'preact/hooks';
import { effect, untracked } from '@preact/signals';
import { ctx2d, makeCanvas, scaled, type Canvas } from '../img/canvas';
import { combine, emptyMask, outline, polygonMask, rectMask, strokeMask, tint, type Rect } from '../img/mask';
import { diff, type Diff } from '../img/composite';
import { smartSelect } from '../img/select';
import { grabCut } from '../hf/transport';
import { addTextLayer, foundTexts } from '../app/ops';
import { incomingImage } from '../app/media';
import type { Layer } from '../app/model';
import {
  activeLayer, brushSize, commit, compare, compareRef, dirty, doc, drawDoc, drawLayer, editingText, expandFrame, fitTo, fitView, flatten, flattenNode, flushCommit, locked,
  patchLayer, peekCanvas, project, redrawTick, runTask, selection, selMode, theme, toast, tolerance, tool, toDoc, view, viewport, zoomAt, type SelMode, type TaskHandle,
} from '../app/store';

type Drag =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'layer'; id: string; sx: number; sy: number; lx: number; ly: number; moved: boolean }
  | { kind: 'scale'; id: string; cx: number; cy: number; d0: number; s0: number; moved: boolean }
  | { kind: 'rotate'; id: string; cx: number; cy: number; a0: number; r0: number; moved: boolean }
  | { kind: 'brush'; mask: Canvas; last: { x: number; y: number }; erase: boolean }
  | { kind: 'rect'; x0: number; y0: number; x1: number; y1: number; mode: SelMode; object: boolean; text?: boolean }
  | { kind: 'lasso'; pts: { x: number; y: number }[]; mode: SelMode }
  | { kind: 'split' };

const HANDLE = 9;
/** Longest side of the selection overlay. It is only looked at; the selection itself keeps the photo's full size. */
const OVERLAY_SIDE = 2048;

function modeFor(e: PointerEvent | MouseEvent): SelMode {
  if (e.altKey) return 'subtract';
  if (e.shiftKey) return 'add';
  return selMode.value;
}

/** Corners and rotate handle of a layer in document space. */
function layerFrame(l: Layer) {
  const a = (l.rot * Math.PI) / 180;
  const cos = Math.cos(a), sin = Math.sin(a);
  const hw = (l.w * l.scale) / 2, hh = (l.h * l.scale) / 2;
  const pt = (x: number, y: number) => ({ x: l.x + x * cos - y * sin, y: l.y + x * sin + y * cos });
  return { corners: [pt(-hw, -hh), pt(hw, -hh), pt(hw, hh), pt(-hw, hh)], top: pt(0, -hh), pt };
}

function hitLayer(l: Layer, x: number, y: number): boolean {
  const a = (-l.rot * Math.PI) / 180;
  const dx = x - l.x, dy = y - l.y;
  const lx = (dx * Math.cos(a) - dy * Math.sin(a)) / l.scale;
  const ly = (dx * Math.sin(a) + dy * Math.cos(a)) / l.scale;
  if (Math.abs(lx) > l.w / 2 || Math.abs(ly) > l.h / 2) return false;
  if (l.kind !== 'image') return true;
  // Clicks pass through the transparent parts of an image layer.
  const bmp = peekCanvas(l.blob);
  if (!bmp) return true;
  const px = Math.floor(((lx + l.w / 2) / l.w) * bmp.width);
  const py = Math.floor(((ly + l.h / 2) / l.h) * bmp.height);
  try {
    return ctx2d(bmp, true).getImageData(Math.max(0, Math.min(bmp.width - 1, px)), Math.max(0, Math.min(bmp.height - 1, py)), 1, 1).data[3] > 8;
  } catch {
    return true;
  }
}

let checker: { dark: CanvasPattern | null; light: CanvasPattern | null } | null = null;
function checkerPattern(ctx: CanvasRenderingContext2D, dark: boolean): CanvasPattern | null {
  if (!checker) {
    const make = (a: string, b: string) => {
      const c = makeCanvas(16, 16);
      const x = ctx2d(c);
      x.fillStyle = a;
      x.fillRect(0, 0, 16, 16);
      x.fillStyle = b;
      x.fillRect(0, 0, 8, 8);
      x.fillRect(8, 8, 8, 8);
      return ctx.createPattern(c, 'repeat');
    };
    checker = { dark: make('#3a3c41', '#2f3135'), light: make('#ffffff', '#dcdde1') };
  }
  return dark ? checker.dark : checker.light;
}

export function Workspace() {
  const wrap = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drag = useRef<Drag | null>(null);
  const space = useRef(false);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const overlay = useRef<{ src: Canvas | null; tint: Canvas | null; edge: Canvas | null; halo: Canvas | null }>({ src: null, tint: null, edge: null, halo: null });
  const fitted = useRef('');
  const before = useRef<{ key: string; canvas: Canvas | null }>({ key: '', canvas: null });
  const diffRef = useRef<{ key: string; value: Diff | null }>({ key: '', value: null });
  const raf = useRef(0);
  const [dropping, setDropping] = useState(false);
  const [, force] = useState(0);

  const schedule = () => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(draw);
  };

  function draw() {
    const cv = canvasRef.current;
    const d = doc.value;
    if (!cv) return;
    const { w, h } = viewport.value;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!d) return;
    const v = view.value;
    const cmp = compare.value;
    const dark = theme.value === 'dark';
    const a = before.current.canvas;
    const showBefore = cmp.peek && a;

    const pane = (ox: number, pw: number, content: 'live' | 'before' | 'diff') => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox, 0, pw, h);
      ctx.clip();
      ctx.translate(ox + v.x, v.y);
      ctx.scale(v.zoom, v.zoom);
      ctx.fillStyle = checkerPattern(ctx, dark) ?? '#888';
      ctx.save();
      // Keep the checker squares the same size on screen at every zoom level.
      ctx.scale(1 / v.zoom, 1 / v.zoom);
      ctx.fillRect(0, 0, d.w * v.zoom, d.h * v.zoom);
      ctx.restore();
      ctx.imageSmoothingEnabled = v.zoom * dpr < 3;
      ctx.imageSmoothingQuality = 'high';
      if (content === 'live') {
        const skip = editingText.value;
        if (skip) {
          for (const l of d.layers) if (l.visible && l.id !== skip) drawLayer(ctx, l);
        } else drawDoc(ctx, d);
      } else if (content === 'before' && a) {
        // A version of another shape is shown whole inside the frame, never stretched to it.
        const s = Math.min(d.w / a.width, d.h / a.height);
        ctx.drawImage(a, (d.w - a.width * s) / 2, (d.h - a.height * s) / 2, a.width * s, a.height * s);
      }
      else if (content === 'diff' && diffRef.current.value) ctx.drawImage(diffRef.current.value.canvas, 0, 0, d.w, d.h);
      ctx.restore();
    };

    if (showBefore) pane(0, w, 'before');
    else if (cmp.mode === 'side') {
      pane(0, w / 2, 'before');
      pane(w / 2, w / 2, 'live');
      ctx.fillStyle = dark ? '#1b1c1f' : '#c9cace';
      ctx.fillRect(w / 2 - 1, 0, 2, h);
    } else if (cmp.mode === 'diff') pane(0, w, 'diff');
    else {
      pane(0, w, 'live');
      if (cmp.mode === 'slider' && a) {
        const sx = Math.round(w * cmp.split);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, sx, h);
        ctx.clip();
        ctx.clearRect(0, 0, sx, h);
        ctx.restore();
        pane(0, sx, 'before');
        ctx.fillStyle = '#fff';
        ctx.fillRect(sx - 1, 0, 2, h);
        ctx.beginPath();
        ctx.arc(sx, h / 2, 13, 0, Math.PI * 2);
        ctx.fillStyle = '#ff7a1a';
        ctx.fill();
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(sx - 5, h / 2 - 4); ctx.lineTo(sx - 9, h / 2); ctx.lineTo(sx - 5, h / 2 + 4);
        ctx.moveTo(sx + 5, h / 2 - 4); ctx.lineTo(sx + 9, h / 2); ctx.lineTo(sx + 5, h / 2 + 4);
        ctx.stroke();
      }
    }
    if (cmp.mode !== 'off' || showBefore) {
      const tag = (text: string, x: number) => {
        ctx.font = '600 11px Inter, system-ui, sans-serif';
        const tw = ctx.measureText(text).width + 14;
        ctx.fillStyle = 'rgba(20,21,23,.78)';
        ctx.beginPath();
        ctx.roundRect(x, 10, tw, 22, 5);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x + 7, 21.5);
      };
      if (showBefore) tag('Önce', 10);
      else if (cmp.mode === 'side') {
        tag('Önce', 10);
        tag('Sonra', w / 2 + 10);
      } else if (cmp.mode === 'slider' && a) {
        tag('Önce', 10);
        tag('Sonra', w - 58);
      } else if (cmp.mode === 'diff') tag('Piksel farkı', 10);
      return;
    }

    // Overlays, drawn in document space on top of the live image.
    ctx.save();
    ctx.translate(v.x, v.y);
    ctx.scale(v.zoom, v.zoom);
    const px = 1 / v.zoom;
    const sel = selection.value;
    const dr = drag.current;
    const shown = dr?.kind === 'brush' ? dr.mask : sel;
    if (shown) {
      const o = overlay.current;
      if (o.src !== shown || dr?.kind === 'brush') {
        o.src = shown;
        const k = Math.min(1, OVERLAY_SIDE / Math.max(shown.width, shown.height));
        o.tint = tint(shown, 'rgba(255,122,26,0.45)', k, o.tint);
        if (dr?.kind === 'brush') o.halo = o.edge = null;
        else {
          const small = k < 1 ? scaled(shown, shown.width * k, shown.height * k) : shown;
          // A white line with an orange one inside it stays visible on any photo. The smaller copy always has the
          // same size, so its line has one width too: a whole number, since the blur that widens the edge rounds down.
          const lw = k < 1 ? 3 : Math.max(1.5, Math.max(d.w, d.h) / 700);
          o.halo = tint(outline(small, lw * 2.2), '#ffffff');
          o.edge = tint(outline(small, lw), '#ff7a1a');
        }
      }
      if (o.tint) ctx.drawImage(o.tint, 0, 0, d.w, d.h);
      if (o.halo) ctx.drawImage(o.halo, 0, 0, d.w, d.h);
      if (o.edge) ctx.drawImage(o.edge, 0, 0, d.w, d.h);
    }
    if (dr?.kind === 'rect') {
      ctx.strokeStyle = '#ff7a1a';
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([6 * px, 4 * px]);
      ctx.strokeRect(Math.min(dr.x0, dr.x1), Math.min(dr.y0, dr.y1), Math.abs(dr.x1 - dr.x0), Math.abs(dr.y1 - dr.y0));
      ctx.setLineDash([]);
    }
    if (dr?.kind === 'lasso' && dr.pts.length > 1) {
      ctx.strokeStyle = '#ff7a1a';
      ctx.lineWidth = 1.5 * px;
      ctx.beginPath();
      ctx.moveTo(dr.pts[0].x, dr.pts[0].y);
      for (const p of dr.pts) ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
    const t = tool.value;
    if (t === 'text' && foundTexts.value) {
      ctx.lineWidth = 1.5 * px;
      for (const f of foundTexts.value) {
        ctx.strokeStyle = '#ff7a1a';
        ctx.fillStyle = 'rgba(255,122,26,.12)';
        ctx.fillRect(f.box.x, f.box.y, f.box.w, f.box.h);
        ctx.strokeRect(f.box.x, f.box.y, f.box.w, f.box.h);
      }
    }
    const fr = expandFrame.value;
    if (t === 'expand' && fr) {
      ctx.fillStyle = 'rgba(255,122,26,.14)';
      ctx.fillRect(fr.x, fr.y, fr.w, fr.h);
      ctx.clearRect(0, 0, 0, 0);
      ctx.strokeStyle = '#ff7a1a';
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([8 * px, 5 * px]);
      ctx.strokeRect(fr.x, fr.y, fr.w, fr.h);
      ctx.setLineDash([]);
    }
    const act = d.layers.find((l) => l.id === activeLayer.value);
    if (act && (t === 'move' || t === 'text') && act.visible && editingText.value !== act.id) {
      const f = layerFrame(act);
      ctx.strokeStyle = '#ff7a1a';
      ctx.lineWidth = 1.5 * px;
      ctx.beginPath();
      f.corners.forEach((c, i) => (i ? ctx.lineTo(c.x, c.y) : ctx.moveTo(c.x, c.y)));
      ctx.closePath();
      ctx.stroke();
      if (!act.locked && t === 'move') {
        const hs = HANDLE * px;
        ctx.fillStyle = '#fff';
        for (const c of f.corners) {
          ctx.fillRect(c.x - hs / 2, c.y - hs / 2, hs, hs);
          ctx.strokeRect(c.x - hs / 2, c.y - hs / 2, hs, hs);
        }
        const rh = f.pt(0, -(act.h * act.scale) / 2 - 26 * px);
        ctx.beginPath();
        ctx.moveTo(f.top.x, f.top.y);
        ctx.lineTo(rh.x, rh.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(rh.x, rh.y, hs * 0.62, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();
    const p = pointer.current;
    if (t === 'brush' && p && !space.current) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, (brushSize.value * v.zoom) / 2, 0, Math.PI * 2);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(0,0,0,.55)';
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.arc(p.x, p.y, (brushSize.value * v.zoom) / 2 + 1.2, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Redraw on any state the picture depends on.
  useEffect(
    () =>
      effect(() => {
        doc.value; view.value; viewport.value; selection.value; compare.value; activeLayer.value; tool.value; theme.value;
        redrawTick.value; editingText.value; expandFrame.value; foundTexts.value; brushSize.value; compareRef.value;
        schedule();
      }),
    [],
  );

  // Keep the "before" image and the pixel difference ready for the compare views.
  useEffect(
    () =>
      effect(() => {
        const cmp = compare.value;
        const p = project.value;
        const d = doc.value;
        if (!p || !d) return;
        const need = cmp.mode !== 'off' || cmp.peek;
        if (!need) return;
        const aId = cmp.peek ? p.root : cmp.a || p.root;
        const key = aId === 'ref' ? 'ref' : aId;
        const refCanvas = compareRef.value;
        const load = async () => {
          if (before.current.key !== key || (key === 'ref' && before.current.canvas !== refCanvas)) {
            before.current = { key, canvas: key === 'ref' ? refCanvas : await flattenNode(aId).catch(() => null) };
            schedule();
          }
          if (cmp.mode === 'diff' && before.current.canvas) {
            const b = before.current.canvas;
            const dk = key + ':' + p.current + ':' + (dirty.value ? redrawTick.peek() : '');
            if (diffRef.current.key !== dk) {
              // Pixels can only be compared between pictures of the same shape.
              const same = Math.abs(b.width / b.height / (d.w / d.h) - 1) < 0.01;
              diffRef.current = { key: dk, value: same ? diff(b, await flatten(d)) : null };
              diffStats.value = diffRef.current.value;
              diffNote.value = same ? '' : 'Bu iki sürümün kadrajı farklı, piksel farkı çıkarılamıyor';
              schedule();
            }
          }
        };
        load();
      }),
    [],
  );

  // Refit when the picture's size changes, and make room for the outline of a planned expansion.
  useEffect(
    () =>
      effect(() => {
        const d = doc.value;
        const fr = tool.value === 'expand' ? expandFrame.value : null;
        if (!d) return void (fitted.current = '');
        const key = `${project.value?.id}|${d.w}x${d.h}|${fr ? [fr.x, fr.y, fr.w, fr.h].join(',') : ''}`;
        if (key === fitted.current) return;
        const first = fitted.current === '';
        fitted.current = key;
        if (!first || fr) untracked(() => (fr ? fitTo(fr) : fitView()));
      }),
    [],
  );

  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => {
      const old = viewport.value;
      const first = old.w === 800 && old.h === 600;
      viewport.value = { w: el.clientWidth, h: el.clientHeight };
      // A layout change (panel toggled, window or device rotated) would leave the photo off-centre.
      if (first || Math.abs(el.clientWidth - old.w) > 40 || Math.abs(el.clientHeight - old.h) > 40) {
        const fr = tool.value === 'expand' ? expandFrame.value : null;
        if (fr) fitTo(fr);
        else fitView();
      }
    });
    ro.observe(el);
    const down = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isTyping(e)) {
        space.current = true;
        e.preventDefault();
        force((n) => n + 1);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        space.current = false;
        force((n) => n + 1);
      }
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const px = e.clientX - r.left - paneOffset(e.clientX - r.left);
      if (e.shiftKey) view.value = { ...view.value, x: view.value.x - e.deltaY };
      else zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), px, e.clientY - r.top);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      ro.disconnect();
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      el.removeEventListener('wheel', wheel);
    };
  }, []);

  /** In side-by-side mode both panes share one view; this maps a screen x into its pane. */
  const paneOffset = (x: number) => (compare.value.mode === 'side' && x > viewport.value.w / 2 ? viewport.value.w / 2 : 0);

  const local = (e: PointerEvent | MouseEvent) => {
    const r = wrap.current!.getBoundingClientRect();
    const x = e.clientX - r.left;
    return { sx: x - paneOffset(x), sy: e.clientY - r.top, rawX: x };
  };

  function onDown(e: PointerEvent) {
    const d = doc.value;
    // Only the left button works a tool and the middle one pans; a right click must not draw or move anything.
    if (!d || e.button > 1) return;
    const { sx, sy, rawX } = local(e);
    const p = toDoc(sx, sy);
    const t = tool.value;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (editingText.value) finishText();
    // While an operation holds the picture it can be looked at and selected in, not moved around.
    if (space.current || e.button === 1 || t === 'hand' || (locked.value && t === 'move')) {
      drag.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.value.x, vy: view.value.y };
      return;
    }
    const cmp = compare.value;
    if (cmp.mode === 'slider') {
      drag.current = { kind: 'split' };
      compare.value = { ...cmp, split: Math.max(0.02, Math.min(0.98, rawX / viewport.value.w)) };
      return;
    }
    if (cmp.mode !== 'off' || ['scene', 'expand', 'compare', 'refs'].includes(t)) {
      drag.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.value.x, vy: view.value.y };
      return;
    }
    if (t === 'move') {
      const act = d.layers.find((l) => l.id === activeLayer.value);
      const px = 1 / view.value.zoom;
      if (act && !act.locked && act.visible) {
        const f = layerFrame(act);
        const rh = f.pt(0, -(act.h * act.scale) / 2 - 26 * px);
        if (Math.hypot(p.x - rh.x, p.y - rh.y) < HANDLE * px * 1.3) {
          drag.current = { kind: 'rotate', id: act.id, cx: act.x, cy: act.y, a0: Math.atan2(p.y - act.y, p.x - act.x), r0: act.rot, moved: false };
          return;
        }
        if (f.corners.some((c) => Math.hypot(p.x - c.x, p.y - c.y) < HANDLE * px * 1.2)) {
          drag.current = { kind: 'scale', id: act.id, cx: act.x, cy: act.y, d0: Math.hypot(p.x - act.x, p.y - act.y), s0: act.scale, moved: false };
          return;
        }
      }
      const hit = [...d.layers].reverse().find((l) => l.visible && hitLayer(l, p.x, p.y));
      if (hit) {
        activeLayer.value = hit.id;
        if (!hit.locked) drag.current = { kind: 'layer', id: hit.id, sx: p.x, sy: p.y, lx: hit.x, ly: hit.y, moved: false };
      }
      return;
    }
    if (t === 'text') {
      const hit = locked.value ? undefined : [...d.layers].reverse().find((l) => l.visible && l.kind === 'text' && hitLayer(l, p.x, p.y));
      if (hit) {
        activeLayer.value = hit.id;
        if (!hit.locked) drag.current = { kind: 'layer', id: hit.id, sx: p.x, sy: p.y, lx: hit.x, ly: hit.y, moved: false };
        return;
      }
      const found = foundTexts.value?.find((f) => p.x >= f.box.x && p.x <= f.box.x + f.box.w && p.y >= f.box.y && p.y <= f.box.y + f.box.h);
      if (found) {
        selection.value = rectMask(d.w, d.h, found.box);
        pickedText.value = found.text;
        return;
      }
      // A click on empty space adds text; a drag marks printed text to replace.
      drag.current = { kind: 'rect', x0: p.x, y0: p.y, x1: p.x, y1: p.y, mode: 'replace', object: false, text: true };
      return;
    }
    const mode = modeFor(e);
    if (t === 'brush') {
      const erase = mode === 'subtract';
      const base = selection.value && (mode !== 'replace' || erase) ? combine(null, selection.value, 'replace') : emptyMask(d.w, d.h);
      strokeMask(base, p, p, brushSize.value, erase);
      drag.current = { kind: 'brush', mask: base, last: p, erase };
      schedule();
      return;
    }
    if (t === 'rect' || t === 'object') drag.current = { kind: 'rect', x0: p.x, y0: p.y, x1: p.x, y1: p.y, mode, object: t === 'object' };
    else if (t === 'lasso') drag.current = { kind: 'lasso', pts: [p], mode };
  }

  function onMove(e: PointerEvent) {
    const { sx, sy, rawX } = local(e);
    pointer.current = { x: rawX, y: sy };
    const dr = drag.current;
    const p = toDoc(sx, sy);
    if (!dr) {
      if (tool.value === 'brush') schedule();
      return;
    }
    switch (dr.kind) {
      case 'pan':
        view.value = { ...view.value, x: dr.vx + e.clientX - dr.sx, y: dr.vy + e.clientY - dr.sy };
        break;
      case 'split':
        compare.value = { ...compare.value, split: Math.max(0.02, Math.min(0.98, rawX / viewport.value.w)) };
        break;
      case 'layer': {
        const dx = p.x - dr.sx, dy = p.y - dr.sy;
        if (!dr.moved && Math.hypot(dx, dy) * view.value.zoom < 3) break;
        dr.moved = true;
        patchLayer(dr.id, { x: dr.lx + dx, y: dr.ly + dy });
        break;
      }
      case 'scale': {
        dr.moved = true;
        const s = Math.max(0.02, Math.min(40, (dr.s0 * Math.hypot(p.x - dr.cx, p.y - dr.cy)) / Math.max(1, dr.d0)));
        patchLayer(dr.id, { scale: s });
        break;
      }
      case 'rotate': {
        dr.moved = true;
        let r = dr.r0 + ((Math.atan2(p.y - dr.cy, p.x - dr.cx) - dr.a0) * 180) / Math.PI;
        if (e.shiftKey) r = Math.round(r / 15) * 15;
        patchLayer(dr.id, { rot: ((r % 360) + 360) % 360 });
        break;
      }
      case 'brush':
        strokeMask(dr.mask, dr.last, p, brushSize.value, dr.erase);
        dr.last = p;
        schedule();
        break;
      case 'rect':
        dr.x1 = p.x;
        dr.y1 = p.y;
        schedule();
        break;
      case 'lasso':
        dr.pts.push(p);
        schedule();
        break;
    }
  }

  function onUp(e: PointerEvent) {
    const dr = drag.current;
    drag.current = null;
    const d = doc.value;
    if (!dr || !d) return;
    if (dr.kind === 'layer' || dr.kind === 'scale' || dr.kind === 'rotate') {
      if (dr.moved && !locked.value) commit(dr.kind === 'layer' ? 'Katman taşındı' : dr.kind === 'scale' ? 'Katman boyutlandı' : 'Katman döndürüldü');
      return;
    }
    if (dr.kind === 'brush') {
      overlay.current.src = null;
      selection.value = combine(null, dr.mask, 'replace');
      return;
    }
    if (dr.kind === 'lasso') {
      if (dr.pts.length > 3) selection.value = combine(selection.value, polygonMask(d.w, d.h, dr.pts), dr.mode);
      schedule();
      return;
    }
    if (dr.kind === 'rect') {
      const r: Rect = { x: Math.min(dr.x0, dr.x1), y: Math.min(dr.y0, dr.y1), w: Math.abs(dr.x1 - dr.x0), h: Math.abs(dr.y1 - dr.y0) };
      const small = Math.max(r.w, r.h) * view.value.zoom < 6;
      if (dr.text && small) {
        if (dr.x0 >= 0 && dr.y0 >= 0 && dr.x0 <= d.w && dr.y0 <= d.h) {
          const l = addTextLayer(dr.x0, dr.y0);
          if (l) editingText.value = l.id;
        }
        return schedule();
      }
      if (!dr.object) {
        if (!small) selection.value = combine(selection.value, rectMask(d.w, d.h, r), dr.mode);
        else if (dr.mode === 'replace') selection.value = null;
        schedule();
        return;
      }
      const inside = dr.x0 >= 0 && dr.y0 >= 0 && dr.x0 <= d.w && dr.y0 <= d.h;
      if (!inside && small) return schedule();
      const target = small ? { x: dr.x0, y: dr.y0 } : r;
      const mode = dr.mode;
      schedule();
      // Finding an object only writes the selection, so it runs next to an operation on the picture.
      const pick = async (t: TaskHandle) => {
        t.set('Nesne bulunuyor');
        await flushCommit();
        const pid = project.value?.id;
        const nid = project.value?.current;
        const flat = await flatten(d);
        const res = await smartSelect(flat, target, tolerance.value, grabCut);
        // The answer belongs to the picture it was asked for; on any other it is dropped.
        const now = doc.value;
        if (project.value?.id !== pid || !now) return;
        if (project.value?.current !== nid || now.w !== d.w || now.h !== d.h) return toast('Bu sırada fotoğraf değişti, nesneyi yeniden seç.');
        selection.value = combine(selection.value, res.mask, mode);
        if (!res.refined) toast('Bulut seçimi kullanılamadı, benzer renkli bölge seçildi.');
      };
      runTask('Nesne seçimi', pick, { side: true, only: 'select' });
    }
  }

  function onDblClick(e: MouseEvent) {
    const d = doc.value;
    if (!d || locked.value || !['move', 'text'].includes(tool.value)) return;
    const { sx, sy } = local(e);
    const p = toDoc(sx, sy);
    const hit = [...d.layers].reverse().find((l) => l.visible && l.kind === 'text' && !l.locked && hitLayer(l, p.x, p.y));
    if (hit) {
      activeLayer.value = hit.id;
      editingText.value = hit.id;
    }
  }

  function finishText() {
    const id = editingText.value;
    editingText.value = null;
    const l = doc.value?.layers.find((x) => x.id === id);
    // An operation that holds the picture saves it itself when it ends; a version made here would send its result astray.
    if (!l || locked.value) return;
    if (!l.text?.content.trim()) {
      const d = doc.value!;
      doc.value = { ...d, layers: d.layers.filter((x) => x.id !== id) };
    }
    commit('Metin düzenlendi');
  }

  // Only a file from outside is a drop for the canvas; a layer row dragged out of its list is not.
  const carriesFile = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
  const onDrop = async (e: DragEvent) => {
    if (!carriesFile(e)) return;
    e.preventDefault();
    setDropping(false);
    const f = Array.from(e.dataTransfer?.files ?? []).find((x) => x.type.startsWith('image/'));
    if (!f) return toast('Bırakılan dosya bir görsel değil.', 'error');
    await incomingImage(f, f.name);
  };

  const d = doc.value;
  const editing = d?.layers.find((l) => l.id === editingText.value);
  const v = view.value;
  const t = tool.value;
  const cursor = space.current || t === 'hand' ? 'grab' : t === 'brush' ? 'none' : t === 'text' ? 'text' : ['object', 'rect', 'lasso'].includes(t) ? 'crosshair' : compare.value.mode === 'slider' ? 'ew-resize' : 'default';

  return (
    <div
      ref={wrap}
      class={`workspace ${dropping ? 'dropping' : ''}`}
      style={{ cursor }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onPointerLeave={() => {
        pointer.current = null;
        schedule();
      }}
      onDblClick={onDblClick}
      onDragOver={(e) => {
        if (!carriesFile(e)) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={onDrop}
    >
      <canvas ref={canvasRef} />
      {editing?.text && (
        <textarea
          class="textedit"
          ref={(el) => {
            if (el && document.activeElement !== el) {
              el.focus();
              el.select();
            }
          }}
          value={editing.text.content}
          spellcheck={false}
          onPointerDown={(e) => e.stopPropagation()}
          onInput={(e) => patchLayer(editing.id, { text: { ...editing.text!, content: e.currentTarget.value }, name: e.currentTarget.value.replace(/\s+/g, ' ').trim() || 'Metin' })}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) finishText();
          }}
          onBlur={() => editingText.value && finishText()}
          style={{
            left: `${v.x + editing.x * v.zoom}px`,
            top: `${v.y + editing.y * v.zoom}px`,
            width: `${editing.w * editing.scale * v.zoom + 8}px`,
            height: `${editing.h * editing.scale * v.zoom + 4}px`,
            font: `${editing.text.italic ? 'italic ' : ''}${editing.text.weight} ${editing.text.size * editing.scale * v.zoom}px "${editing.text.font}", system-ui, sans-serif`,
            letterSpacing: `${editing.text.spacing * editing.scale * v.zoom}px`,
            color: editing.text.color,
            textAlign: editing.text.align,
            transform: `translate(-50%, -50%) rotate(${editing.rot}deg)`,
          }}
        />
      )}
      {dropping && <div class="drophint">Fotoğrafı bırak</div>}
    </div>
  );
}

function isTyping(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

import { signal } from '@preact/signals';
/** Result of the last pixel comparison, shown in the compare panel. */
export const diffStats = signal<Diff | null>(null);
/** Why there is no pixel comparison, when there is none. */
export const diffNote = signal('');
/** Text of the detected item the user clicked, offered as the "old text" in the text panel. */
export const pickedText = signal('');
