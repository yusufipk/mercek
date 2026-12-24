// Project persistence in the browser's IndexedDB. It is per viewer and never
// leaves their browser. When the frame the page runs in does not allow
// IndexedDB, `storage` says so and projects live for the session only.
import { signal } from '@preact/signals';
import { okUrl } from '../hf/tools';
import type { Project, VideoItem } from './model';

export const storage = signal<'checking' | 'browser' | 'none'>('checking');
/** Set while `storage` is 'none' because a write failed: the store is out of room, or something else went wrong. */
export const writeFailure = signal<'' | 'full' | 'failed'>('');

/** Files whose write failed. They are tried again when a later write goes through. */
const unsaved = new Map<string, Blob>();
/** Set while the last project write is one that failed. */
let projectBehind = false;

function writeFailed(e: any) {
  writeFailure.value = e?.name === 'QuotaExceededError' ? 'full' : 'failed';
  storage.value = 'none';
}

/** After a write that went through: the store counts as working again once everything left behind is in. */
function wrote() {
  if (!writeFailure.value) return;
  const [next] = unsaved;
  if (next) {
    unsaved.delete(next[0]);
    void saveBlob(...next);
  } else if (!projectBehind) {
    writeFailure.value = '';
    storage.value = 'browser';
  }
}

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
      } catch (e) {
        writeFailed(e);
        // A store that is only full can still be read, and deleting a project makes room in it.
        return writeFailure.value === 'full' ? db : null;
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
    // A failed request aborts its transaction, and only then is the reason known.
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
    wrote();
    return true;
  } catch (e) {
    unsaved.set(key, blob);
    writeFailed(e);
    return false;
  }
}

export async function loadBlob(key: string): Promise<Blob | undefined> {
  const db = await open();
  if (!db) return undefined;
  return tx<Blob | undefined>(db, 'blobs', 'readonly', (s) => s.get(key)).catch(() => undefined);
}

let timer: ReturnType<typeof setTimeout> | undefined;
let waiting: Project | null = null;

// Project writes go one after another, so one that reads a project first cannot be overtaken by an older copy.
let writes: Promise<unknown> = Promise.resolve();
const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = writes.then(fn);
  writes = run.catch(() => {});
  return run;
};

function write(p: Project) {
  return inTurn(async () => {
    const db = await open();
    if (!db) return;
    try {
      await tx(db, 'projects', 'readwrite', (s) => s.put(JSON.parse(JSON.stringify(p))));
      projectBehind = false;
      wrote();
    } catch (e) {
      // It goes with the next save, unless a newer one is waiting already.
      waiting ??= p;
      projectBehind = true;
      writeFailed(e);
    }
  });
}

/** Writes the project that is waiting to be saved, now. */
export function flushSave() {
  clearTimeout(timer);
  const p = waiting;
  waiting = null;
  if (p) write(p);
}

/** Saves after a short pause. The project is captured now, so switching projects cannot lose it. */
export function saveProjectSoon(get: () => Project | null, delay = 800) {
  const p = get();
  if (!p) return;
  if (waiting && waiting.id !== p.id) flushSave();
  waiting = p;
  clearTimeout(timer);
  timer = setTimeout(flushSave, delay);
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
  return inTurn(async () => {
    const db = await open();
    if (!db) return null;
    // Read and written in one transaction, so nothing else changes the project in between.
    return new Promise<string | null>((resolve) => {
      let name: string | null = null;
      const t = db.transaction('projects', 'readwrite');
      const store = t.objectStore('projects');
      const req = store.get(id);
      req.onsuccess = () => {
        const p = req.result as Project | undefined;
        if (!p) return;
        const videos = Array.isArray(p.videos) ? p.videos : [];
        if (!videos.some((x) => x?.id === v.id)) store.put(JSON.parse(JSON.stringify({ ...p, videos: [...videos, v], updated: Date.now() })));
        name = String(p.name ?? '');
      };
      t.oncomplete = () => resolve(name);
      t.onerror = () => resolve(null);
      t.onabort = () => resolve(null);
    });
  });
}

export function renameProject(id: string, name: string) {
  return inTurn(async () => {
    const db = await open();
    const p = await readProject(id);
    if (!db || !p) return;
    await tx(db, 'projects', 'readwrite', (s) => s.put({ ...p, name }));
  });
}

export function deleteProject(id: string) {
  return inTurn(async () => {
    // A save that failed earlier must not bring the project back.
    if (waiting?.id === id) waiting = null;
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
      for (const k of keys) {
        unsaved.delete(k);
        t.objectStore('blobs').delete(k);
      }
      t.oncomplete = () => {
        // There is room again, so a project that did not fit is written now.
        if (projectBehind) flushSave();
        wrote();
        resolve();
      };
      t.onerror = () => resolve();
      t.onabort = () => resolve();
    });
  });
}
