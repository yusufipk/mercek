// Application state, the bitmap store, rendering of a document and the
// version history. Everything here is local: no call in this file costs credits.
import { batch, computed, effect, signal } from '@preact/signals';
import { blobToCanvas, canvasToBlob, ctx2d, makeCanvas, thumbnail, type Canvas } from '../img/canvas';
import { fullMask } from '../img/mask';
import { cloneDoc, uid, type Doc, type Layer, type Project, type TextProps, type VNode } from './model';
import * as persist from './persist';

export type Tool = 'move' | 'hand' | 'object' | 'brush' | 'rect' | 'lasso' | 'text' | 'scene' | 'expand' | 'compare' | 'refs';
export type SelMode = 'replace' | 'add' | 'subtract';

export const project = signal<Project | null>(null);
export const doc = signal<Doc | null>(null);
export const activeLayer = signal<string | null>(null);
export const tool = signal<Tool>('move');
export const selection = signal<Canvas | null>(null);
export const selMode = signal<SelMode>('replace');
/** Layers picked together in the layers panel. Empty means only the active layer counts. */
export const layerPicks = signal<string[]>([]);
export const brushSize = signal(60);
export const tolerance = signal(34);
export const view = signal({ zoom: 1, x: 0, y: 0 });
export const viewport = signal({ w: 800, h: 600 });
export const theme = signal<'dark' | 'light'>('dark');
export const redrawTick = signal(0);
export const editingText = signal<string | null>(null);
export const panelOpen = signal(true);
export const stripOpen = signal(true);

export interface CompareState {
  mode: 'off' | 'slider' | 'side' | 'diff';
  /** Version id shown as "before", or 'ref' for an uploaded reference photo. */
  a: string;
  split: number;
  peek: boolean;
}
export const compare = signal<CompareState>({ mode: 'off', a: '', split: 0.5, peek: false });
export const compareRef = signal<Canvas | null>(null);

/** Extra frame drawn around the document while the expand tool is set up. */
export const expandFrame = signal<{ x: number; y: number; w: number; h: number } | null>(null);

export interface Task {
  id: string;
  title: string;
  status: string;
  started: number;
  /**
   * 'doc' for an operation whose result goes into the picture: one at a time, and the picture holds still until it ends.
   * 'side' for one that leaves the picture alone (a video, an export file, a selection): these run next to anything else.
   */
  scope: 'doc' | 'side';
  /** Side operations with the same name here do not run twice at once. */
  only?: string;
  /** Waits for a job at Higgsfield, so it counts towards the limit on those. */
  job?: boolean;
  /** Stops watching. A job already submitted keeps running at Higgsfield. */
  cancel?: () => void;
}
export const tasks = signal<Task[]>([]);
/**
 * True while an operation on the picture runs. Layers and versions are not editable then, so its result always lands
 * on the version it was made for. Everything that is not the picture (the selection, the tools, what is typed for the
 * next edit, videos, exports) stays usable: an operation reads all it needs at the click that starts it.
 */
export const locked = computed(() => tasks.value.some((t) => t.scope === 'doc'));
/** How many jobs may be waited for at once beside the editor. Each one keeps asking Higgsfield for its status. */
const MAX_JOBS = 6;

export interface FoundText {
  text: string;
  /** Box in document pixels. */
  box: { x: number; y: number; w: number; h: number };
  color: string;
}
/** Printed text found in the current version, if detection was run. */
export const foundTexts = signal<FoundText[] | null>(null);

export interface Toast {
  id: string;
  text: string;
  kind: 'error' | 'info';
}
export const toasts = signal<Toast[]>([]);

export function toast(text: string, kind: Toast['kind'] = 'info') {
  const t = { id: uid(), text, kind };
  toasts.value = [...toasts.value.slice(-3), t];
  setTimeout(() => (toasts.value = toasts.value.filter((x) => x.id !== t.id)), kind === 'error' ? 9000 : 4000);
}

export type Dialog =
  | { type: 'open' }
  | { type: 'export' }
  | { type: 'animate'; videoId?: string }
  | { type: 'projects' }
  | { type: 'connection' }
  | { type: 'incoming'; file: Blob; name: string; preview: string }
  | null;
export const dialog = signal<Dialog>(null);

export interface TaskHandle {
  set(status: string): void;
  signal: AbortSignal;
  /** Called once the operation's job is on its way to Higgsfield. */
  sent?: () => void;
}

export interface TaskOpts {
  side?: boolean;
  only?: string;
  job?: boolean;
  sent?: () => void;
}

/** Runs an operation with a visible, real status line. Errors become a toast; state is left as it was. */
/** Thrown when the user stopped an operation themselves. */
export class Cancelled extends Error {
  constructor(message = 'İptal edildi.') {
    super(message);
    this.name = 'Cancelled';
  }
}

export async function runTask<T>(title: string, fn: (t: TaskHandle) => Promise<T>, o: TaskOpts = {}): Promise<T | undefined> {
  const side = tasks.value.filter((t) => t.scope === 'side');
  const full = !!o.side && !!o.job && side.filter((t) => t.job).length >= MAX_JOBS;
  // One operation on the picture at a time: a second one could change the document under the first.
  if (o.side ? full || (o.only != null && side.some((t) => t.only === o.only)) : locked.value) {
    toast(full ? `Aynı anda en fazla ${MAX_JOBS} üretim arka planda çalışır. Biri bitince tekrar dene.` : 'Süren işlem bitince tekrar dene.');
    return undefined;
  }
  const id = uid();
  const ac = new AbortController();
  const task: Task = { id, title, status: 'Başlıyor', started: Date.now(), scope: o.side ? 'side' : 'doc', only: o.only, job: o.job, cancel: () => ac.abort() };
  tasks.value = [...tasks.value, task];
  const set = (status: string) => (tasks.value = tasks.value.map((t) => (t.id === id ? { ...t, status } : t)));
  try {
    return await fn({ set, signal: ac.signal, sent: o.sent });
  } catch (e: any) {
    if (e?.name === 'PriceChanged') throw e;
    // A stop the user asked for has already been reported. Anything else is shown, stopped or not.
    if (e?.name !== 'Cancelled') toast(`${title} tamamlanamadı. ${e?.message ?? e}`, 'error');
    return undefined;
  } finally {
    tasks.value = tasks.value.filter((t) => t.id !== id);
  }
}

/**
 * Starts an operation that leaves the picture alone and returns as soon as its job is on its way (or it ended before
 * that); the rest goes on by itself. A refused price is passed on, so the button that started it can show the new one.
 */
export function startSide(title: string, fn: (t: TaskHandle) => Promise<unknown>, only?: string): Promise<void> {
  return new Promise((ok, fail) => void runTask(title, fn, { side: true, job: true, only, sent: ok }).then(() => ok(), fail));
}

// ---------------------------------------------------------------- bitmaps

const blobs = new Map<string, Blob>();
const encoding = new Map<string, Promise<Blob>>();
const canvases = new Map<string, Canvas>();
const loading = new Map<string, Promise<Canvas>>();
const MAX_DECODED = 14;

function touch(key: string, c: Canvas) {
  canvases.delete(key);
  canvases.set(key, c);
  if (canvases.size <= MAX_DECODED) return;
  const live = new Set((doc.value?.layers ?? []).map((l) => l.blob));
  for (const k of canvases.keys()) {
    if (canvases.size <= MAX_DECODED) break;
    // Never drop a bitmap that is on screen or whose PNG is still being written.
    if (live.has(k) || encoding.has(k)) continue;
    canvases.delete(k);
  }
}

/** Writes a file to the browser store; once it is safely there the in-memory copy is dropped. */
function keepBlob(key: string, blob: Blob) {
  persist.saveBlob(key, blob).then((saved) => {
    if (saved) blobs.delete(key);
  });
}

/** Stores a canvas losslessly and returns its key. The PNG is written in the background. */
export function putCanvas(c: Canvas): string {
  const key = uid();
  touch(key, c);
  const p = canvasToBlob(c, 'image/png').then(
    (blob) => {
      blobs.set(key, blob);
      encoding.delete(key);
      keepBlob(key, blob);
      return blob;
    },
    (e) => {
      encoding.delete(key);
      toast('Görsel belleğe yazılamadı. Fotoğraf bu cihaz için çok büyük olabilir.', 'error');
      throw e;
    },
  );
  p.catch(() => {});
  encoding.set(key, p);
  return key;
}

/** Stores an existing file as it is (no re-encode) and returns its key. */
export function putBlob(blob: Blob, decoded?: Canvas): string {
  const key = uid();
  blobs.set(key, blob);
  if (decoded) touch(key, decoded);
  keepBlob(key, blob);
  return key;
}

export async function getBlob(key: string): Promise<Blob> {
  const pending = encoding.get(key);
  if (pending) return pending;
  // A file read back from the browser store is not kept in memory again.
  const b = blobs.get(key) ?? (await persist.loadBlob(key));
  if (!b) throw new Error('Görsel verisi bulunamadı.');
  return b;
}

export function getCanvas(key: string): Promise<Canvas> {
  const have = canvases.get(key);
  if (have) {
    touch(key, have);
    return Promise.resolve(have);
  }
  let p = loading.get(key);
  if (!p) {
    p = getBlob(key)
      .then((b) => blobToCanvas(b))
      .then(({ canvas }) => {
        touch(key, canvas);
        loading.delete(key);
        redrawTick.value++;
        return canvas;
      })
      .catch((e) => {
        loading.delete(key);
        throw e;
      });
    loading.set(key, p);
  }
  return p;
}

/** Bitmap if it is decoded already; otherwise starts decoding and returns nothing for now. */
export function peekCanvas(key: string | undefined): Canvas | undefined {
  if (!key) return undefined;
  const c = canvases.get(key);
  if (!c) getCanvas(key).catch(() => {});
  return c;
}

// ---------------------------------------------------------------- text

const measureCtx = () => ctx2d(makeCanvas(4, 4));
const supportsSpacing = typeof CanvasRenderingContext2D !== 'undefined' && 'letterSpacing' in CanvasRenderingContext2D.prototype;

export function fontString(t: TextProps): string {
  return `${t.italic ? 'italic ' : ''}${t.weight} ${t.size}px "${t.font}", system-ui, sans-serif`;
}

function lineWidth(ctx: CanvasRenderingContext2D, line: string, t: TextProps): number {
  if (supportsSpacing || !t.spacing) return ctx.measureText(line).width;
  return ctx.measureText(line).width + t.spacing * [...line].length;
}

export function measureText(t: TextProps): { w: number; h: number } {
  const ctx = measureCtx();
  ctx.font = fontString(t);
  if (supportsSpacing) (ctx as any).letterSpacing = `${t.spacing}px`;
  const lines = t.content.split('\n');
  const w = Math.max(...lines.map((l) => lineWidth(ctx, l || ' ', t)), t.size * 0.5);
  return { w: Math.ceil(w + t.size * 0.2), h: Math.ceil(lines.length * t.size * 1.2 + t.size * 0.1) };
}

function drawText(ctx: CanvasRenderingContext2D, l: Layer) {
  const t = l.text!;
  ctx.font = fontString(t);
  ctx.fillStyle = t.color;
  ctx.textBaseline = 'middle';
  if (supportsSpacing) (ctx as any).letterSpacing = `${t.spacing}px`;
  const lines = t.content.split('\n');
  const lh = t.size * 1.2;
  const pad = t.size * 0.1;
  lines.forEach((line, i) => {
    const y = -l.h / 2 + t.size * 0.05 + lh * (i + 0.5);
    const lw = lineWidth(ctx, line, t);
    let x = t.align === 'left' ? -l.w / 2 + pad : t.align === 'right' ? l.w / 2 - pad - lw : -lw / 2;
    if (supportsSpacing || !t.spacing) {
      ctx.textAlign = 'left';
      ctx.fillText(line, x, y);
    } else {
      // No letterSpacing support: place the characters one by one.
      for (const ch of line) {
        ctx.fillText(ch, x, y);
        x += ctx.measureText(ch).width + t.spacing;
      }
    }
  });
  if (supportsSpacing) (ctx as any).letterSpacing = '0px';
}

// ---------------------------------------------------------------- rendering

export function drawLayer(ctx: CanvasRenderingContext2D, l: Layer, bitmap: (key: string | undefined) => Canvas | undefined = peekCanvas): boolean {
  ctx.save();
  ctx.globalAlpha *= l.opacity;
  if (l.clipToBackdrop) ctx.globalCompositeOperation = 'source-atop';
  ctx.translate(l.x, l.y);
  ctx.rotate((l.rot * Math.PI) / 180);
  ctx.scale(l.scale, l.scale);
  let ok = true;
  if (l.kind === 'text') drawText(ctx, l);
  else {
    const bmp = bitmap(l.blob);
    if (bmp) ctx.drawImage(bmp, -l.w / 2, -l.h / 2, l.w, l.h);
    else ok = false;
  }
  ctx.restore();
  return ok;
}

/** Draws the visible layers in document space. Returns false while a bitmap is still decoding. */
export function drawDoc(ctx: CanvasRenderingContext2D, d: Doc): boolean {
  let ok = true;
  for (const l of d.layers) if (l.visible && l.opacity > 0) ok = drawLayer(ctx, l) && ok;
  return ok;
}

export async function loadBitmaps(d: Doc): Promise<void> {
  await Promise.all(d.layers.filter((l) => l.blob).map((l) => getCanvas(l.blob!)));
}

/** The document as one image, transparency kept. */
export async function flatten(d: Doc): Promise<Canvas> {
  // Hold the bitmaps here: the decoded-bitmap cache may evict them while the others load.
  const held = new Map<string, Canvas>();
  await Promise.all(d.layers.filter((l) => l.blob && l.visible && l.opacity > 0).map(async (l) => held.set(l.blob!, await getCanvas(l.blob!))));
  const c = makeCanvas(d.w, d.h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  for (const l of d.layers) if (l.visible && l.opacity > 0) drawLayer(ctx, l, (k) => (k ? held.get(k) : undefined));
  return c;
}

const flatCache = new Map<string, Canvas>();

/** Flattened image of a saved version, cached for the compare views. */
export async function flattenNode(id: string): Promise<Canvas> {
  const have = flatCache.get(id);
  if (have) return have;
  const node = project.value?.nodes[id];
  if (!node) throw new Error('Sürüm bulunamadı.');
  const c = await flatten(node.doc);
  flatCache.set(id, c);
  if (flatCache.size > 6) flatCache.delete(flatCache.keys().next().value!);
  return c;
}

// ---------------------------------------------------------------- history

function touchProject(p: Project): Project {
  return { ...p, updated: Date.now() };
}

export const currentNode = computed<VNode | null>(() => {
  const p = project.value;
  return p ? (p.nodes[p.current] ?? null) : null;
});

export const children = computed<Record<string, string[]>>(() => {
  const out: Record<string, string[]> = {};
  const p = project.value;
  if (!p) return out;
  for (const n of Object.values(p.nodes)) if (n.parent) (out[n.parent] ??= []).push(n.id);
  for (const list of Object.values(out)) list.sort((a, b) => p.nodes[a].at - p.nodes[b].at);
  return out;
});

/** The versions shown in the strip: from the original to the current one, then the redo chain. */
export const strip = computed<VNode[]>(() => {
  const p = project.value;
  if (!p) return [];
  const path: VNode[] = [];
  for (let n: VNode | undefined = p.nodes[p.current]; n; n = n.parent ? p.nodes[n.parent] : undefined) path.unshift(n);
  let id = p.current;
  for (let i = 0; i < 200; i++) {
    const next = p.redo[id] ?? children.value[id]?.at(-1);
    if (!next || !p.nodes[next]) break;
    path.push(p.nodes[next]);
    id = next;
  }
  return path;
});

/** True when the live document differs from the saved current version. */
export const dirty = signal(false);

function setLive(d: Doc) {
  batch(() => {
    doc.value = cloneDoc(d);
    dirty.value = false;
    const act = activeLayer.value;
    if (!d.layers.some((l) => l.id === act)) activeLayer.value = d.layers.at(-1)?.id ?? null;
    if (layerPicks.value.some((id) => !d.layers.some((l) => l.id === id))) layerPicks.value = [];
    // After an undo the active layer may be an option that is hidden again; work goes on with the one that shows.
    const act2 = d.layers.find((l) => l.id === activeLayer.value);
    const shown = act2 && !act2.visible && act2.group ? d.layers.findLast((l) => l.group === act2.group && l.visible) : undefined;
    if (shown) activeLayer.value = shown.id;
    if (selection.value && (selection.value.width !== d.w || selection.value.height !== d.h)) selection.value = null;
    editingText.value = null;
    foundTexts.value = null;
  });
}

let inflight: Promise<void> = Promise.resolve();

/**
 * Saves the live document as a new version under the current one. Commits run
 * one after another, and `flushCommit` waits for all of them, so an operation
 * that starts afterwards sees a history that no longer moves under it.
 */
export function commit(label: string, kind: VNode['kind'] = 'local', credits?: number): Promise<void> {
  const run = inflight.then(() => doCommit(label, kind, credits));
  inflight = run.catch(() => {});
  return run;
}

async function doCommit(label: string, kind: VNode['kind'], credits?: number): Promise<void> {
  const p = project.value;
  const d = doc.value;
  if (!p || !d) return;
  const snapshot = cloneDoc(d);
  // Nothing changed since the current version: no new entry in the history.
  if (kind === 'local' && JSON.stringify(snapshot) === JSON.stringify(p.nodes[p.current]?.doc)) {
    dirty.value = false;
    return;
  }
  let flat: Canvas;
  try {
    flat = await flatten(snapshot);
  } catch (e: any) {
    toast(`Sürüm kaydedilemedi. ${e?.message ?? e}`, 'error');
    return;
  }
  if (project.value?.id !== p.id) return;
  const node: VNode = { id: uid(), parent: project.value.current, label, kind, at: Date.now(), doc: snapshot, thumb: thumbnail(flat), credits };
  flatCache.set(node.id, flat);
  if (flatCache.size > 6) flatCache.delete(flatCache.keys().next().value!);
  batch(() => {
    const now = project.value!;
    project.value = touchProject({ ...now, nodes: { ...now.nodes, [node.id]: node }, current: node.id, redo: { ...now.redo, [now.current]: node.id } });
    dirty.value = false;
  });
  persist.saveProjectSoon(() => project.value);
}

let coalesceKey = '';
let coalesceTimer: ReturnType<typeof setTimeout> | undefined;

/** Commits after a short pause, merging a run of the same small change into one version. */
export function commitSoon(label: string, key: string) {
  // Controls call this after `patchLayer`, which changed nothing while an operation holds the picture.
  if (locked.value) return;
  dirty.value = true;
  if (coalesceKey && coalesceKey !== key) flushCommit();
  coalesceKey = key;
  clearTimeout(coalesceTimer);
  coalesceTimer = setTimeout(flushCommit, 700);
  pendingLabel = label;
}
let pendingLabel = '';

/** Saves a change that is still waiting for its pause, and waits for every commit that is under way. */
export function flushCommit(): Promise<void> {
  if (!coalesceKey) return inflight;
  clearTimeout(coalesceTimer);
  coalesceKey = '';
  // The typing pause has already debounced this edit. Don't wait through a
  // second pause before sending the finished version to IndexedDB.
  return commit(pendingLabel).then(() => {
    if (!coalesceKey) pendingLabel = '';
    persist.flushSave();
  });
}

// A reload can tear down the page before the thumbnail and IndexedDB write
// finish. Keep just the live document (bitmap keys, no pixels) in this tab.
const draftKey = (id: string) => 'mercek:pending:' + id;

function rememberEdit() {
  const p = project.value;
  const label = editingText.value ? 'Metin düzenlendi' : pendingLabel;
  if (!p || !doc.value || !dirty.value || locked.value || !label) return;
  try {
    sessionStorage.setItem(draftKey(p.id), JSON.stringify({ parent: p.current, doc: doc.value, label }));
  } catch {
    // Storage may be unavailable in an embedded frame.
  }
}

function takeEdit(p: Project): { label: string; doc: Doc } | null {
  try {
    const key = draftKey(p.id);
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    sessionStorage.removeItem(key);
    const saved = JSON.parse(raw);
    // Never replay a draft over a newer version or a different branch.
    if (saved.parent !== p.current || typeof saved.label !== 'string') return null;
    const base = p.nodes[p.current].doc;
    if (saved.doc?.w !== base.w || saved.doc?.h !== base.h || !Array.isArray(saved.doc.layers)) return null;
    if (saved.doc.layers.length !== base.layers.length) return null;
    for (const [i, layer] of base.layers.entries()) {
      const next = saved.doc.layers[i];
      if (next.id !== layer.id || next.kind !== layer.kind || next.blob !== layer.blob) return null;
      if (next.remote) next.remote = layer.remote;
    }
    return saved;
  } catch {
    // A missing or malformed draft must not prevent opening the project.
  }
  return null;
}

if (typeof window !== 'undefined') {
  const saveNow = () => {
    const pending = editingText.value && dirty.value && !locked.value ? commit('Metin düzenlendi') : flushCommit();
    void pending.then(persist.flushSave, persist.flushSave);
  };
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) rememberEdit();
    saveNow();
  });
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && saveNow());
}

export async function goTo(id: string) {
  if (locked.value) return;
  await flushCommit();
  const p = project.value;
  if (!p || !p.nodes[id]) return;
  // Point redo along the path to this version so Ctrl+Shift+Z walks the same branch.
  const redo = { ...p.redo };
  for (let n = p.nodes[id]; n.parent; n = p.nodes[n.parent]) redo[n.parent] = n.id;
  batch(() => {
    project.value = { ...p, current: id, redo };
    setLive(p.nodes[id].doc);
  });
  persist.saveProjectSoon(() => project.value);
}

// ---------------------------------------------------------------- selection history

/** Earlier and undone selections of the current version, newest last. Undo walks these before it touches the photo. */
const selPast = signal<(Canvas | null)[]>([]);
const selFuture = signal<(Canvas | null)[]>([]);
let selSeen: Canvas | null = null;
let selReplay = false;

/**
 * Adds a step to one side of the history. A mask is a full-size bitmap, so both sides share one
 * pixel budget: the oldest steps go first, and the step just added always stays.
 */
function pushStep(to: typeof selPast, other: typeof selPast, step: Canvas | null) {
  const size = (m: Canvas | null) => (m ? m.width * m.height : 0);
  const mine = [...to.peek(), step].slice(-20);
  let rest = [...other.peek()];
  let pixels = [...mine, ...rest].reduce((n, m) => n + size(m), 0);
  while (pixels > 24_000_000 && mine.length + rest.length > 1) {
    const from = mine.length > 1 ? mine : rest;
    pixels -= size(from.shift()!);
  }
  to.value = mine;
  if (rest.length !== other.peek().length) other.value = rest;
}

effect(() => {
  const s = selection.value;
  if (s === selSeen) return;
  if (!selReplay) {
    selFuture.value = [];
    pushStep(selPast, selFuture, selSeen);
  }
  selSeen = s;
});

// A selection step belongs to the version it was made on.
const versionKey = computed(() => `${project.value?.id}:${project.value?.current}`);
effect(() => {
  void versionKey.value;
  if (selPast.peek().length) selPast.value = [];
  if (selFuture.peek().length) selFuture.value = [];
});

/** Moves one step through the selection history. False when there is no step that fits the picture. */
function stepSelection(from: typeof selPast, to: typeof selPast): boolean {
  const d = doc.value;
  const list = [...from.peek()];
  while (d && list.length) {
    const m = list.pop()!;
    if (m && (m.width !== d.w || m.height !== d.h)) continue;
    selReplay = true;
    try {
      from.value = list;
      pushStep(to, from, selection.peek());
      selection.value = m;
    } finally {
      selReplay = false;
    }
    return true;
  }
  if (from.peek().length) from.value = [];
  return false;
}

export async function undo() {
  // A selection step is not a change to the picture, so it works while an operation holds the picture.
  if (stepSelection(selPast, selFuture) || locked.value) return;
  await flushCommit();
  const p = project.value;
  const n = currentNode.value;
  if (!p || !n) return;
  if (dirty.value) return setLive(n.doc);
  if (!n.parent) return;
  batch(() => {
    project.value = { ...p, current: n.parent!, redo: { ...p.redo, [n.parent!]: n.id } };
    setLive(p.nodes[n.parent!].doc);
  });
  persist.saveProjectSoon(() => project.value);
}

export async function redo() {
  if (stepSelection(selFuture, selPast) || locked.value) return;
  await flushCommit();
  const p = project.value;
  if (!p) return;
  const next = p.redo[p.current] ?? children.value[p.current]?.at(-1);
  if (!next || !p.nodes[next]) return;
  batch(() => {
    project.value = { ...p, current: next };
    setLive(p.nodes[next].doc);
  });
  persist.saveProjectSoon(() => project.value);
}

export const canUndo = computed(() => !!currentNode.value?.parent || dirty.value || selPast.value.length > 0);
export const canRedo = computed(() => {
  const p = project.value;
  return !!p && (selFuture.value.length > 0 || !!(p.redo[p.current] ?? children.value[p.current]?.length));
});

// ---------------------------------------------------------------- documents

export function updateProject(fn: (p: Project) => Project) {
  const p = project.value;
  if (!p) return;
  project.value = touchProject(fn(p));
  persist.saveProjectSoon(() => project.value);
}

/** Starts a project from one image. The first version is the original and is never overwritten. */
export async function newProject(name: string, canvas: Canvas, source: { blob?: Blob; remote?: { value: string; url?: string } }): Promise<void> {
  await flushCommit();
  const key = source.blob ? putBlob(source.blob, canvas) : putCanvas(canvas);
  const layer: Layer = { id: uid(), name: 'Fotoğraf', kind: 'image', visible: true, locked: false, opacity: 1, x: canvas.width / 2, y: canvas.height / 2, scale: 1, rot: 0, w: canvas.width, h: canvas.height, blob: key, remote: source.remote };
  const d: Doc = { w: canvas.width, h: canvas.height, layers: [layer] };
  const node: VNode = { id: uid(), parent: null, label: 'Orijinal', kind: 'open', at: Date.now(), doc: cloneDoc(d), thumb: thumbnail(canvas) };
  const p: Project = { id: uid(), name, created: Date.now(), updated: Date.now(), nodes: { [node.id]: node }, root: node.id, current: node.id, redo: {}, refs: [], videos: [] };
  batch(() => {
    project.value = p;
    selection.value = null;
    compare.value = { mode: 'off', a: node.id, split: 0.5, peek: false };
    setLive(d);
    activeLayer.value = layer.id;
  });
  fitView();
  persist.saveProjectSoon(() => project.value, 0);
}

export async function openProject(id: string): Promise<boolean> {
  if (locked.value) return false;
  await flushCommit();
  persist.flushSave();
  const p = await persist.loadProject(id);
  if (!p || !p.nodes[p.current]) return false;
  const edit = takeEdit(p);
  const restored = edit?.doc ?? p.nodes[p.current].doc;
  batch(() => {
    project.value = p;
    selection.value = null;
    compare.value = { mode: 'off', a: p.root, split: 0.5, peek: false };
    setLive(restored);
  });
  await loadBitmaps(restored).catch(() => toast('Bu projenin bazı görselleri bulunamadı.', 'error'));
  if (edit && project.value?.id === id) {
    await commit(edit.label);
    persist.flushSave();
  }
  fitView();
  return true;
}

/** Changes layers of the live document. `commitLabel` saves a version right away. */
export function mutate(fn: (d: Doc) => void, commitLabel?: string) {
  const d = doc.value;
  if (!d) return;
  const next = cloneDoc(d);
  fn(next);
  doc.value = next;
  dirty.value = true;
  // A change to the picture ends the run of selection steps before it: undo then takes back the change, not an older selection.
  if (selPast.peek().length) selPast.value = [];
  if (selFuture.peek().length) selFuture.value = [];
  if (commitLabel) commit(commitLabel);
}

export function patchLayer(id: string, patch: Partial<Layer>) {
  // Every change a control makes to a layer comes through here; none gets in while an operation holds the picture.
  if (locked.value) return;
  mutate((d) => {
    const l = d.layers.find((x) => x.id === id);
    if (!l) return;
    Object.assign(l, patch);
    // Any change to placement means the layer is no longer the file Higgsfield has.
    if ('x' in patch || 'y' in patch || 'scale' in patch || 'rot' in patch || 'blob' in patch) l.remote = 'remote' in patch ? patch.remote : undefined;
    if (l.kind === 'text' && l.text) Object.assign(l, measureText(l.text));
  });
}

export const activeLayerObj = computed<Layer | null>(() => doc.value?.layers.find((l) => l.id === activeLayer.value) ?? null);

/** The layers an action in the layers panel applies to: the picked ones, or else the active layer. */
export const pickedLayers = computed<string[]>(() => {
  const ids = new Set(doc.value?.layers.map((l) => l.id));
  const act = activeLayer.value;
  const picks = layerPicks.value.filter((id) => ids.has(id));
  if (picks.length > 1 && act && picks.includes(act)) return picks;
  return act && ids.has(act) ? [act] : [];
});

// Picking a layer anywhere else (on the canvas, by an operation) ends a multiple pick.
effect(() => {
  const act = activeLayer.value;
  const picks = layerPicks.peek();
  if (picks.length && (!act || !picks.includes(act))) layerPicks.value = [];
});

// Once something is selected the next stroke adds to it, so a second drag cannot wipe the first by
// accident. "Yeni" stays a one-off choice, and an empty selection starts from it again.
effect(() => {
  const has = !!selection.value;
  const mode = selMode.peek();
  if (has && mode === 'replace') selMode.value = 'add';
  else if (!has && mode !== 'replace') selMode.value = 'replace';
});

/** Selects the whole picture. Adding to everything does nothing, so the next stroke starts a new selection. */
export function selectAll() {
  const d = doc.value;
  if (!d) return;
  selection.value = fullMask(d.w, d.h);
  selMode.value = 'replace';
}

// ---------------------------------------------------------------- view

export function fitView() {
  const d = doc.value;
  if (!d) return;
  fitTo({ x: 0, y: 0, w: d.w, h: d.h });
}

/** Fits a document rectangle into the workspace. In side-by-side compare each pane is half as wide. */
export function fitTo(r: { x: number; y: number; w: number; h: number }) {
  const { h } = viewport.value;
  const w = compare.value.mode === 'side' && !compare.value.peek ? viewport.value.w / 2 : viewport.value.w;
  const pad = 28;
  // Extra room at the bottom keeps the photo clear of the size readout.
  const bottom = 52;
  const zoom = Math.max(0.02, Math.min((w - pad * 2) / r.w, (h - pad - bottom) / r.h, 8));
  view.value = { zoom, x: (w - r.w * zoom) / 2 - r.x * zoom, y: pad + (h - pad - bottom - r.h * zoom) / 2 - r.y * zoom };
}

/** Zooms keeping the document point under (cx, cy) fixed on screen. */
export function zoomAt(factor: number, cx: number, cy: number, absolute?: number) {
  const v = view.value;
  const zoom = Math.max(0.02, Math.min(64, absolute ?? v.zoom * factor));
  const k = zoom / v.zoom;
  view.value = { zoom, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
}

/** One document pixel per device pixel. */
export function actualSize() {
  const { w, h } = viewport.value;
  zoomAt(1, w / 2, h / 2, 1 / (window.devicePixelRatio || 1));
}

export const toDoc = (sx: number, sy: number) => {
  const v = view.value;
  return { x: (sx - v.x) / v.zoom, y: (sy - v.y) / v.zoom };
};

// ---------------------------------------------------------------- theme

export function initTheme() {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem('mercek.theme');
  } catch {
    /* ignore */
  }
  theme.value = saved === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme.value;
}

export function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme.value;
  try {
    localStorage.setItem('mercek.theme', theme.value);
  } catch {
    /* ignore */
  }
  redrawTick.value++;
}

/**
 * Runs a free local action as an operation of its own: a failure is reported
 * instead of dropped, and no paid operation can start while it is still writing.
 */
export function safely(what: string, fn: () => unknown) {
  void runTask(what, async () => {
    await flushCommit();
    await fn();
  });
}

/**
 * Remembers which version an operation started on. `check` refuses to apply
 * a result anywhere else, so a paid result can never overwrite another project or version.
 */
export function ticket() {
  const p = project.value;
  const id = p?.id;
  const node = p?.current;
  return {
    check() {
      const now = project.value;
      if (!now || now.id !== id || now.current !== node) throw new Error('Bu sırada başka bir sürüme geçildiği için sonuç uygulanmadı. Üretilen dosya hesabındaki üretimlerde duruyor.');
    },
  };
}
