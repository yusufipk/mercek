// Opening images, reference images, video, export and layer operations.
import { blobToCanvas, canvasToBlob, cloneCanvas, ctx2d, flattenOnWhite, hasTransparency, makeCanvas, scaled, thumbnail, type Canvas } from '../img/canvas';
import { blur } from '../img/mask';
import { cutout, lightnessFor, recolor } from '../img/composite';
import { capability } from '../hf/bridge';
import type { LibItem } from '../hf/tools';
import { directLoads, downloadImage, uploadImage, videoFrame } from '../hf/transport';
import { baseLayer, imageLayer, isPlain, uid, type Doc, type Layer, type Project, type RefImage, type RefRole, type VideoItem } from './model';
import { generate, PROMPTS, refWord, uploadRefs, type Quality } from './ops';
import { canFollowUp, fitDuration, fitSize, imageModel, imageParams, refsReplaceFrames, videoModel, videoRefRoom, videoRequest, type Format, type VideoModel } from './models';
import * as persist from './persist';
import { signal } from '@preact/signals';
import { okUrl } from '../hf/tools';
import { activeLayer, commit, compare, compareRef, currentNode, dialog, dirty, doc, drawLayer, flatten, flushCommit, getBlob, getCanvas, layerPicks, locked, mutate, newProject, project, putBlob, putCanvas, runTask, selection, toast, tool, updateProject, type TaskHandle } from './store';
import { docRemote } from './model';

/** Long side of the working copy. Smaller when pixels have to travel through the sandbox. */
export const workMax = () => (directLoads() === false ? 2048 : 4096);

/** A project name from a file name. Machine-made names (ids, hashes, timestamps) say nothing, so they are dropped. */
const baseName = (s: string) => {
  const n = s.replace(/\.[a-z0-9]+$/i, '').trim().slice(0, 60);
  return !n || /^[0-9a-f_-]{12,}$/i.test(n) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(n) || /^(hf|mercek|image|img)[_-]?[0-9a-f_-]{6,}$/i.test(n) ? 'Adsız proje' : n;
};

/** A file name that is safe to hand to the browser's save dialog. */
export const safeName = (s: string, fallback: string) =>
  s
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120) || fallback;

/** Says so when a photo is worked on smaller than it is; `where` is the place that still has the original, when one is known. */
function noteShrunk(r: { canvas: Canvas; fullW: number; fullH: number }, where = '') {
  if (r.fullW <= r.canvas.width) return;
  const kept = where ? ` ${where} duruyor` : '';
  toast(`Çalışma kopyası ${r.canvas.width}×${r.canvas.height}. Orijinal ${r.fullW}×${r.fullH}${kept}.`);
}

export async function openFile(file: Blob, name = 'Adsız') {
  const r = await blobToCanvas(file, 4096);
  // Keep the file itself when it was not downscaled, so the original stays bit-exact.
  await newProject(baseName(name), r.canvas, r.fullW === r.canvas.width ? { blob: file } : {});
  // The picture may have been picked, dropped or pasted, so there is no place to name for its original.
  noteShrunk(r);
}

export async function openUrl(url: string, t: TaskHandle) {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('Bu geçerli bir adres değil.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Yalnızca https adresleri açılabilir.');
  const r = await downloadImage(parsed.href, workMax(), t.set);
  await newProject(baseName(parsed.pathname.split('/').pop() ?? ''), r.canvas, {});
  noteShrunk(r, 'açtığın adreste');
}

export async function openLibraryItem(item: LibItem, t: TaskHandle) {
  if (item.type === 'video') {
    const r = await videoFrame(item.url, 'last', workMax());
    await newProject(baseName(item.name), r.canvas, {});
    return;
  }
  const r = await downloadImage(item.url, workMax(), t.set);
  // The library item can stand in for the image in later requests, so nothing has to be uploaded again.
  await newProject(baseName(item.name), r.canvas, { remote: { value: item.id, url: item.url } });
  noteShrunk(r, "Higgsfield'de");
}

// ---------------------------------------------------------------- references

/** How many reference images a project keeps. A request takes as many of them as its model allows. */
export const MAX_REFS = 30;

/**
 * Adds a reference image to the project and returns its id. `active` is whether image edits use it from now on;
 * one that was added for a video starts switched off there.
 */
export async function addReference(file: Blob, name: string, role: RefRole = 'nesne', active = true): Promise<string | undefined> {
  const pid = project.value?.id;
  if (!pid) return;
  if (project.value!.refs.length >= MAX_REFS) return void toast(`En fazla ${MAX_REFS} referans eklenebilir.`, 'error');
  const { canvas } = await blobToCanvas(file, 1536);
  // Decoding took a moment: the image belongs to the project it was added to, and the limit holds for several at once.
  if (project.value?.id !== pid || project.value.refs.length >= MAX_REFS) return;
  const png = hasTransparency(canvas);
  const blob = await canvasToBlob(canvas, png ? 'image/png' : 'image/jpeg', 0.9);
  if (project.value?.id !== pid || project.value.refs.length >= MAX_REFS) return;
  const ref: RefImage = { id: uid(), name: baseName(name), role, blob: putBlob(blob, canvas), thumb: thumbnail(canvas, 120), active };
  updateProject((pp) => ({ ...pp, refs: [...pp.refs, ref] }));
  return ref.id;
}

/** A name for something made from a pasted or dropped file; a machine-made file name becomes a plain word. */
const pieceName = (name: string) => {
  const n = baseName(name);
  return n === 'Adsız proje' ? 'Görsel' : n;
};

/**
 * An image that was pasted or dropped. With nothing open it becomes the project;
 * otherwise the user says what it is for: a layer, a reference or a new project.
 */
export async function incomingImage(file: Blob, name: string) {
  if (!project.value || !doc.value) return void runTask('Fotoğraf açılıyor', () => openFile(file, name));
  try {
    const { canvas } = await blobToCanvas(file, 1024);
    dialog.value = { type: 'incoming', file, name, preview: previewOf(canvas, 480) };
  } catch (e: any) {
    toast(e?.message ?? 'Görsel açılamadı.', 'error');
  }
}

/** Puts an image on top as a layer of its own, scaled down to fit inside the picture. Costs nothing. */
export async function addImageLayer(file: Blob, name: string) {
  const d = doc.value;
  if (!d) return;
  const { canvas } = await blobToCanvas(file, 4096);
  const layer = imageLayer(pieceName(name), putCanvas(canvas), canvas.width, canvas.height, d.w / 2, d.h / 2);
  layer.scale = Math.min(1, d.w / canvas.width, d.h / canvas.height);
  mutate((nd) => {
    nd.layers.push(layer);
  }, 'Görsel katman olarak eklendi');
  activeLayer.value = layer.id;
  // The next thing to do with it is to put it in place.
  tool.value = 'move';
}

/**
 * Copies the selection, or without one the active layer or the whole picture, to the
 * system clipboard as a PNG, so it can be pasted back here or into another program.
 */
export function copyImage() {
  const d = doc.value;
  if (!d) return;
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return toast('Bu görünüm panoya kopyalamaya izin vermiyor.', 'error');
  let what = 'Görüntü';
  let nothing = false;
  const png = (async () => {
    const sel = selection.value;
    const l = d.layers.find((x) => x.id === activeLayer.value);
    let c: Canvas;
    if (sel && sel.width === d.w && sel.height === d.h) {
      const piece = cutout(await flatten(d), blur(sel, 0.8));
      if (!piece) {
        nothing = true;
        throw new Error('empty');
      }
      c = piece.canvas;
      what = 'Seçim';
    } else if (l && l.visible && l.opacity > 0 && d.layers.length > 1 && !isPlain(l, d)) {
      c = l.kind === 'image' && l.blob ? await getCanvas(l.blob) : await rasterize([{ ...l, visible: true }], d.w, d.h);
      what = 'Katman';
    } else c = await flatten(d);
    return canvasToBlob(c, 'image/png');
  })();
  // The write is started inside the key press, with the picture still being made: browsers refuse a write that starts later.
  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
    () => toast(`${what} kopyalandı.`),
    () => toast(nothing ? 'Kopyalanacak bir şey yok.' : 'Bu görünüm panoya kopyalamaya izin vermiyor.', 'error'),
  );
}

export const patchReference = (id: string, patch: Partial<RefImage>) => updateProject((p) => ({ ...p, refs: p.refs.map((r) => (r.id === id ? { ...r, ...patch } : r)) }));
export const removeReference = (id: string) =>
  updateProject((p) => {
    const gone = p.refs.find((r) => r.id === id);
    return gone ? { ...p, refs: p.refs.filter((r) => r !== gone), goneRefs: [...(p.goneRefs ?? []), gone.blob] } : p;
  });

export async function setCompareReference(file: Blob) {
  const { canvas } = await blobToCanvas(file, 4096);
  compareRef.value = canvas;
  compare.value = { ...compare.value, a: 'ref', mode: compare.value.mode === 'off' ? 'slider' : compare.value.mode };
}

// ---------------------------------------------------------------- video

/** What a new clip ends on: a version of the project, a picture the user gave, or nothing. */
export type EndFrame = { node: string } | { file: Blob; thumb: string; w: number; h: number } | null;

export interface VideoOpts {
  prompt: string;
  duration: number;
  /** A value of the chosen model's size control; one it does not have falls back to the model's own. */
  resolution: string;
  audio: boolean;
  /** Camera move and pace. The models have no parameter for either, so they are wording added to the prompt. */
  camera: keyof typeof CAMERA | 'auto';
  pace: keyof typeof PACE | 'auto';
  /** What the sound should be, when audio is on. Also prompt wording. */
  sound: string;
  /** The model's end_image. Nothing is set unless the user picks it. */
  end: EndFrame;
  /** Reference images that go with a new clip, as ids from the project's list. None unless the user picks them. */
  refs: string[];
}

export const CAMERA = {
  still: ['Sabit', 'The camera is locked off on a tripod and does not move.'],
  in: ['Yaklaş', 'The camera pushes in slowly towards the subject.'],
  out: ['Uzaklaş', 'The camera pulls back slowly and reveals more of the scene.'],
  left: ['Sola kay', 'The camera tracks slowly to the left.'],
  right: ['Sağa kay', 'The camera tracks slowly to the right.'],
  up: ['Yüksel', 'The camera cranes up slowly.'],
  down: ['Alçal', 'The camera cranes down slowly.'],
  orbit: ['Etrafında dön', 'The camera orbits slowly around the subject.'],
  hand: ['El kamerası', 'Handheld camera with a slight natural shake.'],
} as const;

export const PACE = {
  calm: ['Sakin', 'The motion is slow and gentle.'],
  lively: ['Hareketli', 'The motion is fast and energetic.'],
} as const;

// No size is set to begin with, so each model starts on its own.
export const VIDEO_DEFAULTS: VideoOpts = { prompt: '', duration: 5, resolution: '', audio: true, camera: 'auto', pace: 'auto', sound: '', end: null, refs: [] };

/** A picture the user gave as the last frame, brought to a size and format every model takes. */
export async function endFrameFrom(file: Blob): Promise<EndFrame> {
  const { canvas } = await blobToCanvas(file, 2048);
  return { file: await canvasToBlob(flattenOnWhite(canvas), 'image/jpeg', 0.93), thumb: thumbnail(canvas, 120), w: canvas.width, h: canvas.height };
}

export interface VideoPlan {
  /** The reference images that go with the clip, in order. */
  refs: RefImage[];
  end: EndFrame;
  /** True when the photo goes as the first reference and no first or last frame is set. */
  asRefs: boolean;
}

/**
 * How the photo, the end frame and the references go into a new clip for a model. The dialog shows this and the
 * request is built from it, so what is on screen is what is sent.
 */
export function videoPlan(o: VideoOpts, m: VideoModel = videoModel.value, p: Project | null = project.value): VideoPlan {
  const pool = p?.refs ?? [];
  const wanted = m.refs ? o.refs.map((id) => pool.find((r) => r.id === id)).filter((r): r is RefImage => !!r) : [];
  const asRefs = wanted.length > 0 && refsReplaceFrames(m);
  const end = m.endFrame && !asRefs ? o.end : null;
  return { refs: wanted.slice(0, videoRefRoom(m, !!end)), end, asRefs };
}

/** The sentence that tells the model what the reference images of a clip are. */
function videoRefNote(plan: VideoPlan): string {
  if (!plan.refs.length) return '';
  // With frames in the request the model's own count of the images is not known, so the references are named in order.
  if (!plan.asRefs) return ` Reference images, in the order given: ${plan.refs.map(refWord).join('; ')}. Use them only as a guide for what is asked.`;
  const list = plan.refs.map((r, i) => `image ${i + 2} is ${refWord(r)}`).join('; ');
  return ` Reference images: image 1 is the photo to bring to life, the video shows its scene and subject; ${list}. Use these only as a guide for what is asked.`;
}

/** The prompt that is sent: the user's own words, then whatever the controls add. With everything on auto the model decides. */
export function videoPrompt(o: VideoOpts, mode: VideoItem['mode'] = 'generate', m: VideoModel = videoModel.value): string {
  const own = o.prompt.trim();
  const parts = [own || 'Bring this photo to life with natural motion that fits the scene'];
  if (mode !== 'video_edit') {
    if (o.camera !== 'auto') parts.push(CAMERA[o.camera][1]);
    if (o.pace !== 'auto') parts.push(PACE[o.pace][1]);
  }
  if (o.audio && m.audio && o.sound.trim()) parts.push(`Sound: ${o.sound.trim()}`);
  return parts
    .map((x) => x.replace(/[,;:]+$/, ''))
    .map((x) => (/[.!?…]["'”’)\]]*$/.test(x) ? x : x + '.'))
    .join(' ');
}

/** The request for the chosen video model. A clip made from the photo takes the photo's shape. */
export const videoParams = (o: VideoOpts, mode: VideoItem['mode'] = 'generate', m: VideoModel = videoModel.value) =>
  videoRequest(o, mode, mode === 'generate' ? (doc.value ?? null) : null, m, mode === 'generate' && videoPlan(o, m).refs.length > 0);

/** What a finished clip is remembered with: the values that were really sent. */
function clipFacts(o: VideoOpts, m: VideoModel) {
  return { duration: fitDuration(m, o.duration), resolution: fitSize(m, o.resolution), audio: m.audio ? o.audio : undefined, model: m.id };
}

/**
 * Adds a finished video to the project it was made for, and to no other. The editor is free while a clip is made,
 * so another project may be open by now: the clip then goes into its own project in the browser store.
 */
async function keepVideo(pid: string | undefined, item: VideoItem) {
  const add = (p: Project) => (p.videos.some((v) => v.id === item.id) ? p : { ...p, videos: [...p.videos, item] });
  if (pid && project.value?.id === pid) {
    updateProject(add);
    return toast('Video hazır.');
  }
  const name = pid ? await persist.addVideo(pid, item) : null;
  if (name == null) throw new Error('Video üretildi ama projesi artık açık değil ve tarayıcıda kayıtlı da değil. Video hesabındaki üretimlerde duruyor.');
  // Opened again in the meantime: what is open was read before the clip was written.
  if (project.value?.id === pid) updateProject(add);
  toast(name ? `Video hazır, "${name}" projesine eklendi.` : 'Video hazır, kendi projesine eklendi.');
}

/** Turns the current image into a video. `shown` is the picture the dialog showed when the button was pressed. */
export async function animate(t: TaskHandle, o: VideoOpts, approved: number, shown: Doc): Promise<VideoItem> {
  // The model, the wording and the references are read here, at the click: the editor stays free while the clip is made.
  const m = videoModel.value;
  const p = project.value;
  if (!p) throw new Error('Önce bir fotoğraf aç.');
  const plan = videoPlan(o, m, p);
  // Nothing the dialog showed is left out quietly.
  if (o.end && !plan.end) throw new Error(m.endFrame ? 'Referans görsellerle birlikte son kare gönderilemiyor.' : `${m.name} son kare almıyor.`);
  if (plan.refs.length < o.refs.length) throw new Error(m.refs ? 'Seçilen referans görsellerin hepsi bu isteğe sığmıyor.' : `${m.name} referans görsel almıyor.`);
  const endNode = plan.end && 'node' in plan.end ? p.nodes[plan.end.node] : null;
  if (plan.end && 'node' in plan.end && !endNode) throw new Error('Son kare için seçilen sürüm bulunamadı.');
  const prompt = videoPrompt(o, 'generate', m) + videoRefNote(plan);
  const facts = clipFacts(o, m);
  await flushCommit();
  // The picture is read together with whether it is a saved version: it may be edited again while the clip is made.
  const d = doc.value;
  if (!d || project.value?.id !== p.id) throw new Error('Bu sırada başka bir projeye geçildi, video başlatılmadı.');
  // An edit can land while the dialog is open. The clip is made from the picture the button was pressed on, or not at all.
  if (d !== shown) throw new Error('Fotoğraf bu sırada değişti, video başlatılmadı. Önizlemeye bakıp tekrar dene.');
  const node = currentNode.value;
  const key = !dirty.value && node ? 'frame:' + node.id : undefined;
  const request = videoRequest(o, 'generate', d, m, plan.refs.length > 0);
  const flat = await flatten(d);
  const have = docRemote(d);
  const photo = have ? have.value : await uploadImage(await canvasToBlob(flattenOnWhite(flat), 'image/jpeg', 0.93), `mercek-kare-${Date.now()}.jpg`, key, t.set);
  const medias = [{ role: plan.asRefs ? 'image_references' : 'start_image', value: photo }];
  if (plan.end) {
    t.set('Son kare hazırlanıyor');
    let end: string;
    if (endNode) {
      const there = docRemote(endNode.doc);
      end = there ? there.value : await uploadImage(await canvasToBlob(flattenOnWhite(await flatten(endNode.doc)), 'image/jpeg', 0.93), `mercek-son-kare-${Date.now()}.jpg`, 'frame:' + endNode.id, t.set);
    } else end = await uploadImage((plan.end as { file: Blob }).file, `mercek-son-kare-${Date.now()}.jpg`, undefined, t.set);
    medias.push({ role: 'end_image', value: end });
  }
  for (const value of await uploadRefs(t, plan.refs, p.id)) medias.push({ role: 'image_references', value });
  const jobs = await generate(t, 'video', { ...request, prompt, medias }, 1, approved);
  const job = jobs[0];
  const item: VideoItem = { id: uid(), jobId: job.jobId, url: job.url!, prompt: o.prompt, mode: 'generate', ...facts, at: Date.now(), thumb: thumbnail(flat, 160), credits: jobs.spent };
  await keepVideo(p.id, item);
  return item;
}

/**
 * The request for editing or extending a clip, without its prompt. The clip is part of it because
 * an edit is priced by the clip's length: Higgsfield cannot quote one without it.
 */
export const followUpParams = (o: VideoOpts, mode: 'video_edit' | 'video_extend', src: VideoItem, m: VideoModel = videoModel.value) => ({ ...videoParams(o, mode, m), medias: [{ role: 'video_references', value: src.jobId }] });

/** Edits or extends an existing video with a new prompt. */
export async function videoFollowUp(t: TaskHandle, src: VideoItem, mode: 'video_edit' | 'video_extend', o: VideoOpts, approved: number): Promise<VideoItem> {
  // Read at the click, like a new clip.
  const m = videoModel.value;
  const pid = project.value?.id;
  if (!canFollowUp(m, mode)) throw new Error(`${m.name} bunu yapamıyor.`);
  const params = { ...followUpParams(o, mode, src, m), prompt: videoPrompt(o, mode, m) };
  const facts = clipFacts(o, m);
  const jobs = await generate(t, 'video', params, 1, approved);
  const job = jobs[0];
  const item: VideoItem = { id: uid(), jobId: job.jobId, url: job.url!, prompt: o.prompt, mode, ...facts, duration: mode === 'video_edit' ? src.duration : facts.duration, at: Date.now(), thumb: src.thumb, credits: jobs.spent };
  await keepVideo(pid, item);
  return item;
}

// ---------------------------------------------------------------- saving files

/** Hands a file to the viewer. Returns false when they declined or saving is not possible here. */
export async function saveFile(filename: string, blob: Blob): Promise<boolean> {
  const downloads = await capability<any>('downloads');
  if (downloads?.save) {
    try {
      await downloads.save({ filename, data: blob });
      return true;
    } catch (e: any) {
      // The call contract could not be read before publishing; if a Blob is not accepted, try raw bytes once.
      if (/data|type|clone|invalid|serial/i.test(String(e?.message ?? e?.code ?? ''))) {
        try {
          await downloads.save({ filename, data: new Uint8Array(await blob.arrayBuffer()) });
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
  try {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    return true;
  } catch {
    return false;
  }
}

export interface LocalExport {
  format: 'png' | 'jpeg' | 'webp';
  quality: number;
  w: number;
  h: number;
  fit: 'contain' | 'cover' | 'stretch';
  /** Fill behind the image; null keeps transparency. */
  background: string | null;
}

/** Renders the current document to a file in the browser. Costs nothing. */
export async function renderExport(o: LocalExport): Promise<Blob> {
  const d = doc.value!;
  const flat = await flatten(d);
  const out = makeCanvas(o.w, o.h);
  const ctx = ctx2d(out);
  const bg = o.format === 'jpeg' ? (o.background ?? '#ffffff') : o.background;
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, o.w, o.h);
  }
  ctx.imageSmoothingQuality = 'high';
  if (o.fit === 'stretch') ctx.drawImage(flat, 0, 0, o.w, o.h);
  else {
    const s = o.fit === 'contain' ? Math.min(o.w / d.w, o.h / d.h) : Math.max(o.w / d.w, o.h / d.h);
    ctx.drawImage(flat, (o.w - d.w * s) / 2, (o.h - d.h * s) / 2, d.w * s, d.h * s);
  }
  return canvasToBlob(out, `image/${o.format}`, o.quality);
}

export interface RegenExport {
  resolution: Quality | '8k';
  format: Format;
  ratio: string;
  transparent: boolean;
}

export const regenParams = (o: RegenExport) => imageParams({ resolution: o.resolution, ratio: o.ratio, format: o.format, transparent: o.transparent && o.format !== 'jpg' && o.format !== 'svg' });

/** Regenerates the image at a higher resolution or another format. Returns the finished file's address. */
export async function exportRegen(t: TaskHandle, o: RegenExport, approved: number): Promise<{ project: string; url: string; fileName: string }> {
  // The request is built at the click, for the model that is chosen then; the picture is read once it is saved.
  const request = regenParams(o);
  const asked = !!imageModel.value.formats[o.format];
  const pid = project.value?.id ?? '';
  await flushCommit();
  const d = doc.value;
  if (!d || (project.value?.id ?? '') !== pid) throw new Error('Bu sırada başka bir projeye geçildi, dosya üretilmedi.');
  const flat = await flatten(d);
  let value = docRemote(d)?.value;
  if (!value) {
    const png = hasTransparency(flat);
    const blob = await canvasToBlob(flat, png ? 'image/png' : 'image/jpeg', 0.95);
    value = await uploadImage(blob, `mercek-${Date.now()}.${png ? 'png' : 'jpg'}`, undefined, t.set);
  }
  const params = { ...request, prompt: PROMPTS.upscale, medias: [{ role: 'image_references', value }] };
  const [job] = await generate(t, 'image', params, 1, approved);
  if (!okUrl(job.url)) throw new Error('Üretilen dosyanın adresi alınamadı, dosya hesabındaki üretimlerde duruyor.');
  // The extension is the format that was asked for. A model that takes no format gives its own; only a known
  // image extension is taken from the result's address, anything else is called a PNG.
  const ext = asked ? o.format : (/\.(png|jpe?g|webp)(?:$|[?#])/i.exec(job.url)?.[1].toLowerCase().replace('jpeg', 'jpg') ?? 'png');
  const file = { project: pid, url: job.url, fileName: `${safeName((job.fileName ?? '').replace(/\.[a-z0-9]+$/i, ''), 'mercek')}.${ext}` };
  // Kept outside the dialog: closing it must not lose a file that was paid for.
  lastExport.value = file;
  toast(project.value?.id === pid ? 'Dosya hazır, Dışa aktar penceresinde duruyor.' : 'Dosya hazır. Projesi açık değil, dosya hesabındaki üretimlerde duruyor.');
  return file;
}

/** The last regenerated export of this session. */
export const lastExport = signal<{ project: string; url: string; fileName: string } | null>(null);

/** Fetches a finished file so it can be saved. Null when the page cannot reach the file itself. */
export async function fetchFile(url: string): Promise<Blob | null> {
  if (directLoads() === false) return null;
  try {
    const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- layers

export function duplicateLayer(id: string) {
  if (locked.value) return;
  const copyId = uid();
  mutate((d) => {
    const i = d.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const l = d.layers[i];
    d.layers.splice(i + 1, 0, { ...l, id: copyId, name: l.name + ' kopya', x: l.x + 20, y: l.y + 20, text: l.text ? { ...l.text } : undefined, remote: undefined, group: undefined });
  }, 'Katman çoğaltıldı');
  activeLayer.value = copyId;
}

/** Deletes the given layers. Locked layers stay, and a document always keeps at least one layer. */
export function deleteLayers(ids: string[]) {
  const d = doc.value;
  if (!d || locked.value) return;
  const picked = d.layers.filter((l) => ids.includes(l.id));
  const gone = picked.filter((l) => !l.locked).map((l) => l.id);
  if (!gone.length) return picked.length ? toast('Kilitli katman silinmez. Önce kilidini aç.') : undefined;
  if (gone.length >= d.layers.length) return toast('En az bir katman kalmalı.');
  // The layer just under the lowest deleted one becomes active, or the lowest that is left.
  const at = d.layers.findIndex((l) => gone.includes(l.id));
  const left = d.layers.filter((l) => !gone.includes(l.id));
  const next = left[Math.min(left.length - 1, Math.max(0, at - 1))];
  // Deleting the option that shows brings up one of its siblings, and a picture never ends up with nothing showing.
  const show = new Set<string>();
  for (const l of d.layers) {
    if (!gone.includes(l.id) || !l.visible || !l.group) continue;
    const sibling = left.find((x) => x.group === l.group && x.id === activeLayer.value) ?? left.findLast((x) => x.group === l.group);
    if (sibling && !left.some((x) => x.group === l.group && x.visible)) show.add(sibling.id);
  }
  if (!show.size && !left.some((l) => l.visible)) show.add(next.id);
  mutate((nd) => {
    nd.layers = nd.layers.filter((l) => !gone.includes(l.id));
    for (const l of nd.layers) if (show.has(l.id)) l.visible = true;
  }, gone.length > 1 ? `${gone.length} katman silindi` : 'Katman silindi');
  layerPicks.value = [];
  if (!left.some((l) => l.id === activeLayer.value)) activeLayer.value = show.size ? [...show][0] : next.id;
  if (gone.length < picked.length) toast('Kilitli katmanlar silinmedi.');
}

export const deleteLayer = (id: string) => deleteLayers([id]);

/** Shows or hides the given layers together. Options of one request take turns: showing one hides its siblings. */
export function showLayers(ids: string[], visible: boolean) {
  const d = doc.value;
  if (!d || locked.value) return;
  const n = d.layers.filter((l) => ids.includes(l.id) && l.visible !== visible).length;
  if (!n) return;
  // Of several picked options from one group the topmost is the one that shows.
  const shown = new Map<string, string>();
  if (visible) for (const l of d.layers) if (ids.includes(l.id) && l.group) shown.set(l.group, l.id);
  mutate((nd) => {
    for (const l of nd.layers) {
      if (l.group && shown.has(l.group)) l.visible = shown.get(l.group) === l.id;
      else if (ids.includes(l.id)) l.visible = visible;
    }
  }, `${n > 1 ? `${n} katman` : 'Katman'} ${visible ? 'gösterildi' : 'gizlendi'}`);
  // Work goes on with the option that is on screen, not with a hidden sibling.
  const act = d.layers.find((l) => l.id === activeLayer.value);
  if (act?.group && shown.has(act.group) && shown.get(act.group) !== act.id) activeLayer.value = shown.get(act.group)!;
}

export function reorderLayer(id: string, to: number) {
  if (locked.value) return;
  mutate((d) => {
    const i = d.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const [l] = d.layers.splice(i, 1);
    d.layers.splice(Math.max(0, Math.min(d.layers.length, to)), 0, l);
  }, 'Katman sırası değişti');
}

/** Draws some layers into one full-frame bitmap. */
async function rasterize(layers: Layer[], w: number, h: number): Promise<Canvas> {
  const held = new Map<string, Canvas>();
  await Promise.all(layers.filter((l) => l.blob).map(async (l) => held.set(l.blob!, await getCanvas(l.blob!))));
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  for (const l of layers) if (l.visible) drawLayer(ctx, l, (k) => (k ? held.get(k) : undefined));
  return c;
}

/** Options of these layers' requests that do not show. */
const otherOptions = (d: Doc, layers: Layer[]) => d.layers.filter((l) => !l.visible && l.group && layers.some((x) => x.visible && x.group === l.group));

/** Turns these layers into one, at the place of the lowest of them. The ones in `settled` leave the list with them. */
async function merge(d: Doc, layers: Layer[], name: string, settled: Layer[] = []) {
  if (layers.length < 2) return toast('Birleştirecek ikinci bir görünür katman yok.');
  // A hidden layer is not drawn, so merging it would lose it.
  if (layers.some((l) => !l.visible)) return toast('Gizli katman birleştirilmez. Önce göster ya da sil.');
  const gone = [...layers, ...settled];
  if (gone.some((l) => l.locked)) return toast('Kilitli katman birleştirilmez. Önce kilidini aç.');
  const merged = await rasterize(layers, d.w, d.h);
  const layer = imageLayer(name, putCanvas(merged), d.w, d.h);
  mutate((nd) => {
    nd.layers = nd.layers.flatMap((l) => (l.id === layers[0].id ? [layer] : gone.some((g) => g.id === l.id) ? [] : [l]));
  }, 'Birleştirildi');
  activeLayer.value = layer.id;
}

/**
 * Merges a layer into the one below it. The options of one request count as one layer, the one that shows.
 * Merging it settles the choice, so the others go with it.
 */
export async function mergeDown(id: string) {
  const d = doc.value;
  if (!d || d.layers.findIndex((l) => l.id === id) < 1) return;
  const passedOver = otherOptions(d, d.layers);
  const stack = d.layers.filter((l) => l.id === id || !passedOver.includes(l));
  const i = stack.findIndex((l) => l.id === id);
  const pair = stack.slice(Math.max(0, i - 1), i + 1);
  await merge(d, pair, pair[0].name, otherOptions(d, pair));
}

/** Merges the layers that show. Hidden ones stay in the list, options of a request as well. */
export async function mergeVisible() {
  const d = doc.value;
  if (!d || d.layers.length < 2) return;
  await merge(d, d.layers.filter((l) => l.visible), 'Fotoğraf');
}

/** Saves one layer as a transparent PNG, at its own size. */
export async function downloadLayer(id: string) {
  const d = doc.value;
  const l = d?.layers.find((x) => x.id === id);
  if (!d || !l) return;
  let blob: Blob;
  if (l.kind === 'image' && l.blob) {
    const c = await getCanvas(l.blob);
    blob = await canvasToBlob(c, 'image/png');
  } else {
    blob = await canvasToBlob(await rasterize([{ ...l, visible: true }], d.w, d.h), 'image/png');
  }
  if (!(await saveFile(`${safeName(l.name, 'katman')}.png`, blob))) toast('Dosya kaydedilemedi.', 'error');
}

/**
 * Moves or copies the selected pixels to a new layer without any generation.
 * Cutting leaves a transparent hole in the layer below.
 */
export async function selectionToLayer(cut: boolean) {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  // The pixels come from a photo layer that shows: the active one, unless another covers it or it is hidden.
  const top = baseLayer(d);
  const target = d.layers.find((l) => l.id === activeLayer.value && isPlain(l, d) && l.visible && d.layers.indexOf(l) >= (top ? d.layers.indexOf(top) : 0)) ?? top ?? undefined;
  if (cut && !target) throw new Error('Kesilecek düz bir fotoğraf katmanı yok. Önce katmanları birleştir ya da kopyala.');
  const source = target ? await getCanvas(target.blob!) : await flatten(d);
  const soft = blur(sel, 0.8);
  // A copy takes what is on screen; a cut takes the photo layer's own pixels, where it also leaves the hole.
  const obj = cutout(cut ? source : await flatten(d), soft);
  if (!obj) return;
  const layer = imageLayer('Nesne', putCanvas(obj.canvas), obj.rect.w, obj.rect.h, obj.rect.x + obj.rect.w / 2, obj.rect.y + obj.rect.h / 2);
  // A cut piece looks the way it did in the layer it came from.
  if (cut && target) layer.opacity = target.opacity;
  let holeKey: string | undefined;
  if (cut && target) {
    const hole = cloneCanvas(source);
    const hctx = ctx2d(hole);
    hctx.globalCompositeOperation = 'destination-out';
    hctx.drawImage(soft, 0, 0);
    holeKey = putCanvas(hole);
  }
  mutate((nd) => {
    let i = target ? nd.layers.findIndex((l) => l.id === target.id) : nd.layers.length - 1;
    const b = nd.layers[i];
    if (holeKey && target) {
      b.blob = holeKey;
      b.remote = undefined;
      // Cutting into one option settles the choice: its hidden alternatives go, or they would cover the result later.
      if (b.group) {
        nd.layers = nd.layers.filter((l) => l.group !== b.group || l === b);
        b.group = undefined;
        i = nd.layers.indexOf(b);
      }
    }
    // A copy holds everything that shows in the area, so it goes on top; a cut piece goes right above its layer.
    nd.layers.splice(cut ? i + 1 : nd.layers.length, 0, layer);
  });
  activeLayer.value = layer.id;
  selection.value = null;
  await commit(cut ? 'Seçim katmana kesildi' : 'Seçim katmana kopyalandı');
}

/** Scales a working image down for display in a dialog. */
export function previewOf(c: Canvas, side = 480): string {
  const s = Math.min(1, side / Math.max(c.width, c.height));
  return scaled(c, c.width * s, c.height * s).toDataURL('image/jpeg', 0.85);
}

export { getBlob };

/** Recolours the selected area in the browser, keeping light and shade. Costs nothing. */
export async function recolorLocal(hex: string, strength: number) {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  const single = d.layers.length === 1 && isPlain(d.layers[0], d) ? d.layers[0] : null;
  const source = single ? await getCanvas(single.blob!) : await flatten(d);
  const out = recolor(source, sel, hex, strength, lightnessFor(hex));
  if (single) {
    const key = putCanvas(out);
    mutate((nd) => {
      nd.layers[0].blob = key;
      nd.layers[0].remote = undefined;
    });
  } else {
    const obj = cutout(out, blur(sel, 1.2));
    if (!obj) return;
    const layer = imageLayer('Renk', putCanvas(obj.canvas), obj.rect.w, obj.rect.h, obj.rect.x + obj.rect.w / 2, obj.rect.y + obj.rect.h / 2);
    mutate((nd) => {
      nd.layers.push(layer);
    });
    activeLayer.value = layer.id;
  }
  await commit('Renk değişti');
}
