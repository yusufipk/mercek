// Project persistence in the browser's IndexedDB. It is per viewer and never
// leaves their browser. When the frame the page runs in does not allow
// IndexedDB, `storage` says so and projects live for the session only.
import { signal } from '@preact/signals';
import { okUrl } from '../hf/tools';
import type { Project, VideoItem } from './model';

export const storage = signal<'checking' | 'browser' | 'none'>('checking');

let dbp: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  if (!dbp) {
    dbp = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open('mercek', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('projects', { keyPath: 'id' });
          req.result.createObjectStore('blobs');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }).then(async (db) => {
      if (!db) {
        storage.value = 'none';
        return null;
      }
      // A real write and read, so the status shown is tested and not assumed.
      try {
        await tx(db, 'blobs', 'readwrite', (s) => s.put(new Blob(['ok']), '__probe'));
        const back = await tx<Blob | undefined>(db, 'blobs', 'readonly', (s) => s.get('__probe'));
        storage.value = back ? 'browser' : 'none';
        return back ? db : null;
      } catch {
        storage.value = 'none';
        return null;
      }
    });
  }
  return dbp;
}

function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req.result as T);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export function init() {
  return open();
}

export async function saveBlob(key: string, blob: Blob): Promise<boolean> {
  const db = await open();
  if (!db) return false;
  try {
    await tx(db, 'blobs', 'readwrite', (s) => s.put(blob, key));
    return true;
  } catch {
    storage.value = 'none';
    return false;
  }
}

export async function loadBlob(key: string): Promise<Blob | undefined> {
  const db = await open();
  if (!db) return undefined;
  return tx<Blob | undefined>(db, 'blobs', 'readonly', (s) => s.get(key)).catch(() => undefined);
}

let timer: ReturnType<typeof setTimeout> | undefined;
type Change = (p: Project) => Project;
let waiting: { id: string; changes: Change[] } | null = null;

// Project writes go one after another, so one that reads a project first cannot be overtaken by an older copy.
let writes: Promise<unknown> = Promise.resolve();
const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = writes.then(fn);
  writes = run.catch(() => {});
  return run;
};

/** Only a new project writes a whole document from memory. */
export function createProject(p: Project) {
  flushSave();
  return inTurn(async () => {
    const db = await open();
    if (!db) return;
    try {
      await tx(db, 'projects', 'readwrite', (s) => s.add(JSON.parse(JSON.stringify(p))));
    } catch {
      storage.value = 'none';
    }
  });
}

// inTurn orders writes in this tab. The read and the write share a transaction
// so another tab cannot slip a save between them. A deleted project stays gone.
function editProject(id: string, change: Change): Promise<string | null> {
  return inTurn(async () => {
    const db = await open();
    if (!db) return null;
    return new Promise<string | null>((resolve, reject) => {
      let name: string | null = null;
      const t = db.transaction('projects', 'readwrite');
      const store = t.objectStore('projects');
      const req = store.get(id);
      req.onsuccess = () => {
        if (!req.result) return;
        const p = clean(req.result);
        const next = change(p);
        if (next !== p) store.put(JSON.parse(JSON.stringify(next)));
        name = String(next.name ?? '');
      };
      t.oncomplete = () => resolve(name);
      t.onabort = () => reject(t.error);
    });
  }).catch(() => {
    storage.value = 'none';
    return null;
  });
}

/** Writes the project that is waiting to be saved, now. */
export function flushSave() {
  clearTimeout(timer);
  const pending = waiting;
  waiting = null;
  if (pending) editProject(pending.id, (p) => pending.changes.reduce((current, change) => change(current), p));
  return writes;
}

/** Apply the changes in order, with one write after the pause. */
export function saveProjectSoon(id: string, change: Change) {
  if (waiting && waiting.id !== id) flushSave();
  waiting ??= { id, changes: [] };
  waiting.changes.push(change);
  clearTimeout(timer);
  timer = setTimeout(flushSave, 800);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushSave());
}

async function readProject(id: string): Promise<Project | null> {
  const db = await open();
  if (!db) return null;
  const p = (await tx<Project | undefined>(db, 'projects', 'readonly', (s) => s.get(id)).catch(() => undefined)) ?? null;
  return p ? clean(p) : null;
}

/** Reads a stored project, after every write that is under way. */
export const loadProject = (id: string): Promise<Project | null> => inTurn(() => readProject(id));

/**
 * Stored projects are read back as data, not trusted: addresses that end up in
 * links and media elements must be https, whatever was written into the store.
 */
function clean(p: Project): Project {
  // A job id goes into later requests, so like a media id it has to be a short string.
  const videos = Array.isArray(p.videos) ? p.videos.filter((v) => v && okUrl(v.url) && typeof v.jobId === 'string' && v.jobId.length <= 200) : [];
  for (const v of videos) {
    v.resolution = String(v.resolution ?? '').slice(0, 20);
    v.duration = Number(v.duration) || 0;
    if (typeof v.model !== 'string') v.model = undefined;
    if (typeof v.audio !== 'boolean') v.audio = undefined;
  }
  for (const n of Object.values(p.nodes ?? {}))
    for (const l of n.doc?.layers ?? []) {
      // A media id is a short string; anything else never reaches a request.
      if (l.remote && (typeof l.remote.value !== 'string' || l.remote.value.length > 200)) l.remote = undefined;
      if (l.remote && l.remote.url != null && !okUrl(l.remote.url)) l.remote = { value: l.remote.value };
    }
  // Thumbnails are made in the page and are always inline images.
  const inline = (t: unknown) => (typeof t === 'string' && t.startsWith('data:image/') ? t : '');
  for (const n of Object.values(p.nodes ?? {})) n.thumb = inline(n.thumb);
  for (const v of videos) v.thumb = inline(v.thumb);
  const refs = Array.isArray(p.refs) ? p.refs : [];
  for (const r of refs) {
    r.thumb = inline(r.thumb);
    if (r.mediaId != null && (typeof r.mediaId !== 'string' || r.mediaId.length > 200)) r.mediaId = undefined;
  }
  const goneRefs = Array.isArray(p.goneRefs) ? p.goneRefs.filter((k) => typeof k === 'string') : [];
  return { ...p, videos, refs, goneRefs };
}

export interface ProjectSummary {
  id: string;
  name: string;
  updated: number;
  thumb: string;
  versions: number;
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const db = await open();
  if (!db) return [];
  const all = await tx<Project[]>(db, 'projects', 'readonly', (s) => s.getAll()).catch(() => []);
  return all
    .map((p) => ({ id: p.id, name: String(p.name ?? ''), updated: p.updated, thumb: String(p.nodes?.[p.current]?.thumb ?? '').startsWith('data:image/') ? p.nodes[p.current].thumb : '', versions: Object.keys(p.nodes ?? {}).length }))
    .sort((a, b) => b.updated - a.updated);
}

/**
 * Adds a finished video to a stored project that is not the open one, and returns that project's name.
 * Null when the project is not in the store.
 */
export function addVideo(id: string, v: VideoItem): Promise<string | null> {
  // A save of that project may still be waiting for its pause; it goes first.
  if (waiting?.id === id) flushSave();
  return editProject(id, (p) => p.videos.some((x) => x.id === v.id) ? p : { ...p, videos: [...p.videos, v], updated: Date.now() });
}

export function renameProject(id: string, name: string) {
  if (waiting?.id === id) flushSave();
  return editProject(id, (p) => ({ ...p, name }));
}

export function deleteProject(id: string) {
  return inTurn(async () => {
    const db = await open();
    const p = await readProject(id);
    if (!db || !p) return;
    const keys = new Set<string>();
    for (const n of Object.values(p.nodes)) for (const l of n.doc.layers) if (l.blob) keys.add(l.blob);
    for (const r of p.refs) keys.add(r.blob);
    for (const k of p.goneRefs ?? []) keys.add(k);
    await new Promise<void>((resolve) => {
      const t = db.transaction(['projects', 'blobs'], 'readwrite');
      t.objectStore('projects').delete(id);
      for (const k of keys) t.objectStore('blobs').delete(k);
      t.oncomplete = () => resolve();
      t.onerror = () => resolve();
      t.onabort = () => resolve();
    });
  });
}
