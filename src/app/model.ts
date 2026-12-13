// Document model. A project is a tree of versions; each version holds a full
// layered document, and layers point at bitmaps by key so versions share pixels.

/** An id Higgsfield accepts in `medias[].value`: an upload's media id or a job id. */
export interface Remote {
  value: string;
  url?: string;
}

export interface TextProps {
  content: string;
  font: string;
  size: number;
  color: string;
  spacing: number;
  weight: number;
  italic: boolean;
  align: 'left' | 'center' | 'right';
}

export interface Layer {
  id: string;
  name: string;
  kind: 'image' | 'text';
  visible: boolean;
  locked: boolean;
  /** A colour overlay changes the pixels below it without adding coverage. */
  clipToBackdrop?: boolean;
  opacity: number;
  /** Centre of the layer in document pixels. */
  x: number;
  y: number;
  scale: number;
  /** Degrees, clockwise. */
  rot: number;
  /** Natural size: bitmap pixels, or the measured text box. */
  w: number;
  h: number;
  blob?: string;
  text?: TextProps;
  /** Present only while the layer is exactly the file Higgsfield has. */
  remote?: Remote;
  /** Shared by the alternative results of one request ("Seçenek N"). Only one layer of a group shows at a time. */
  group?: string;
}

export interface Doc {
  w: number;
  h: number;
  /** Bottom to top. */
  layers: Layer[];
}

export interface VNode {
  id: string;
  parent: string | null;
  label: string;
  kind: 'open' | 'ai' | 'local';
  at: number;
  doc: Doc;
  thumb: string;
  credits?: number;
}

export type RefRole = 'ürün' | 'nesne' | 'karakter' | 'stil';

export interface RefImage {
  id: string;
  name: string;
  role: RefRole;
  blob: string;
  thumb: string;
  mediaId?: string;
  active: boolean;
}

export interface VideoItem {
  id: string;
  jobId: string;
  url: string;
  prompt: string;
  mode: 'generate' | 'video_edit' | 'video_extend';
  duration: number;
  resolution: string;
  /** Unset for a model that has no sound switch. */
  audio?: boolean;
  /** Id of the model that made it; older projects have none. */
  model?: string;
  at: number;
  thumb: string;
  credits: number;
}

export interface Project {
  id: string;
  name: string;
  created: number;
  updated: number;
  nodes: Record<string, VNode>;
  root: string;
  current: string;
  /** For each version, the child that redo goes to. */
  redo: Record<string, string>;
  refs: RefImage[];
  /** Keys of the files of removed references. A running operation or another tab may still read them, so they are deleted with the project. */
  goneRefs?: string[];
  videos: VideoItem[];
}

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3);

export function cloneDoc(d: Doc): Doc {
  return { w: d.w, h: d.h, layers: d.layers.map((l) => ({ ...l, text: l.text ? { ...l.text } : undefined, remote: l.remote ? { ...l.remote } : undefined })) };
}

export function imageLayer(name: string, blob: string, w: number, h: number, x = w / 2, y = h / 2, remote?: Remote): Layer {
  return { id: uid(), name, kind: 'image', visible: true, locked: false, opacity: 1, x, y, scale: 1, rot: 0, w, h, blob, remote };
}

/** True when a layer is an untransformed image that covers the document exactly. */
export function isPlain(l: Layer, d: Doc): boolean {
  return l.kind === 'image' && !l.clipToBackdrop && l.scale === 1 && l.rot === 0 && l.w === d.w && l.h === d.h && Math.abs(l.x - d.w / 2) < 0.01 && Math.abs(l.y - d.h / 2) < 0.01;
}

/** The photo the other layers sit on: the topmost full-frame image that shows, since it covers any below it. */
export function baseLayer(d: Doc): Layer | null {
  return d.layers.findLast((l) => isPlain(l, d) && l.visible && l.opacity >= 1) ?? d.layers.findLast((l) => isPlain(l, d) && l.visible && l.opacity > 0) ?? null;
}

/** The id Higgsfield already has for this document, when it is a single untouched image. */
export function docRemote(d: Doc): Remote | null {
  const visible = d.layers.filter((l) => l.visible);
  if (visible.length !== 1) return null;
  const l = visible[0];
  return isPlain(l, d) && l.opacity === 1 && l.remote ? l.remote : null;
}

export const FONTS = ['Inter', 'Roboto', 'Montserrat', 'Poppins', 'Oswald', 'Anton', 'Playfair Display', 'Lora', 'Merriweather', 'Pacifico', 'Caveat', 'Roboto Mono'];

export function defaultText(size: number): TextProps {
  return { content: 'Metin', font: 'Inter', size, color: '#ffffff', spacing: 0, weight: 700, italic: false, align: 'center' };
}
