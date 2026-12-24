// Dialogs: open, export, video, projects and connection check.
import { signal } from '@preact/signals';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { RATIOS, nearestRatio } from '../img/composite';
import { connectorName, inspectRuntime, setConnectorName, type RuntimeReport } from '../hf/bridge';
import { helperInfo } from '../hf/sandbox';
import { listGenerations, listMedias, okUrl, type LibItem } from '../hf/tools';
import { directLoads, thumbSheet, transportState, videoPreview, type Sheet, type VideoPreview } from '../hf/transport';
import { addImageLayer, addReference, animate, CAMERA, endFrameFrom, exportRegen, fetchFile, followUpParams, lastExport, MAX_REFS, openFile, openLibraryItem, openUrl, PACE, previewOf, regenParams, renderExport, safeName, saveFile, videoFollowUp, videoParams, videoPlan, VIDEO_DEFAULTS, type EndFrame, type LocalExport, type RegenExport, type VideoOpts } from '../app/media';
import { canFollowUp, fitDuration, fitResolution, fitSize, imageModel, reshapes, setVideoModel, sizeLabel, VIDEO_MODELS, videoModel, videoRatio, videoRefRoom, type Format } from '../app/models';
import { credits, refreshBalance } from '../app/ops';
import { deleteProject, listProjects, renameProject, retrySave, storage, writeFailure, type ProjectSummary } from '../app/persist';
import { dialog, doc, flatten, locked, openProject, project, runTask, startSide, strip, tasks, toast, updateProject, type Task } from '../app/store';
import { Btn, CostButton, Dialog, Field, fmtCredits, Icon, pickFiles, Segmented, Slider, storageLoss, useElapsed } from './common';
import { ImageModelPick } from './Panels';

const close = () => (dialog.value = null);

/** The operations that run beside the editor, listed inside a dialog, where the task line is out of sight. */
function Jobs() {
  const list = tasks.value.filter((t) => t.scope === 'side');
  if (!list.length) return null;
  return (
    <div class="jobs" aria-live="polite">
      {list.map((t) => (
        <JobRow key={t.id} t={t} />
      ))}
    </div>
  );
}

function JobRow({ t }: { t: Task }) {
  const elapsed = useElapsed(t.started);
  return (
    <div class="job">
      <span class="spin" />
      <b>{t.title}</b>
      <span class="grow">{t.status}</span>
      <span class="dim mono">{elapsed}</span>
      <Btn icon="x" tip="İzlemeyi bırak. Gönderilmiş iş Higgsfield'de sürer" onClick={t.cancel} />
    </div>
  );
}

// ---------------------------------------------------------------- open

type LibSource = 'generations' | 'uploads';
type Thumb = { sheet: Sheet; url: string; index: number };

// Kept for the life of the page, so reopening the dialog or switching tabs shows
// what was already fetched at once instead of asking the sandbox again.
const libCache: Partial<Record<LibSource, { items: LibItem[]; next: number | string | null }>> = {};
const thumbs = signal<Record<string, Thumb>>({});
const thumbsInFlight = new Set<string>();
/** Set once an <img> thumbnail failed to load, so later grids go straight to sheets. */
let preferSheets = false;
/** Shared by every grid, so one that mounts while another's sheet fails still stops its spinners. */
const thumbError = signal('');

function LibGrid({ source }: { source: LibSource }) {
  const cached = libCache[source];
  const [items, setItems] = useState<LibItem[]>(cached?.items ?? []);
  const [next, setNext] = useState<number | string | null>(cached?.next ?? null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>(cached ? 'ready' : 'loading');
  const [error, setError] = useState('');
  const [useSheet, setUseSheet] = useState(preferSheets || directLoads() === false);
  const sheetError = thumbError.value;
  const setSheetError = (msg: string) => (thumbError.value = msg);
  const sheets = thumbs.value;

  // Only a list that finished loading is remembered; an unfinished or failed one loads again next time.
  useEffect(() => {
    if (state === 'ready') libCache[source] = { items, next };
  }, [items, next, state]);
  // A fresh dialog tries the thumbnails again after an earlier failure.
  useEffect(() => {
    thumbError.value = '';
  }, []);

  const load = async (cursor: number | string | null) => {
    setState('loading');
    try {
      const page = await (source === 'generations' ? listGenerations : listMedias)('image', cursor);
      setItems((old) => (cursor == null ? page.items : [...old, ...page.items]));
      setNext(page.next);
      setState('ready');
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setState('error');
    }
  };
  useEffect(() => {
    if (!cached) {
      load(null);
      return;
    }
    // A cached list is shown as is; only items made since then are added in front.
    (source === 'generations' ? listGenerations : listMedias)('image', null)
      .then((page) => {
        const known = new Set(cached.items.map((i) => i.id));
        const fresh = page.items.filter((i) => !known.has(i.id));
        if (fresh.length === page.items.length) {
          // More is new than one page holds, so the list starts over from this page.
          setItems(page.items);
          setNext(page.next);
        } else if (fresh.length) setItems((old) => [...fresh, ...old]);
      })
      .catch(() => {});
  }, [source]);

  // When the page cannot load thumbnails itself, fetch them as one contact sheet per page.
  useEffect(() => {
    if (!useSheet || sheetError) return;
    const todo = items.filter((i) => !thumbs.peek()[i.id] && !thumbsInFlight.has(i.id));
    if (!todo.length) return;
    todo.forEach((i) => thumbsInFlight.add(i.id));
    // One sheet per library page: the helper refuses more than 60 addresses in one sheet.
    const groups: LibItem[][] = [];
    for (let i = 0; i < todo.length; i += 24) groups.push(todo.slice(i, i + 24));
    (async () => {
      for (const [n, group] of groups.entries()) {
        try {
          const sheet = await thumbSheet(group.map((i) => i.thumb));
          const url = sheet.canvas.toDataURL('image/jpeg', 0.8);
          thumbs.value = { ...thumbs.peek(), ...Object.fromEntries(group.map((i, index) => [i.id, { sheet, url, index }])) };
          group.forEach((i) => thumbsInFlight.delete(i.id));
        } catch (e: any) {
          // Release this group and the ones not tried yet so a retry fetches them again, and stop the spinners.
          groups.slice(n).flat().forEach((i) => thumbsInFlight.delete(i.id));
          setSheetError(e?.message ?? String(e));
          return;
        }
      }
    })();
  }, [items, useSheet, sheetError]);

  const open = (item: LibItem) => {
    close();
    runTask('Fotoğraf açılıyor', (t) => openLibraryItem(item, t));
  };
  if (state === 'error') return <p class="empty">{error}</p>;
  return (
    <>
      <div class="libgrid">
        {items.map((item) => {
          const s = sheets[item.id];
          const cell = 132;
          return (
            <button type="button" class="tile" onClick={() => open(item)} data-tip={item.w ? `${item.w}×${item.h}` : item.name}>
              {useSheet ? (
                s ? (
                  <span
                    class="sprite"
                    style={{
                      backgroundImage: `url(${s.url})`,
                      backgroundSize: `${s.sheet.cols * cell}px auto`,
                      backgroundPosition: `-${(s.index % s.sheet.cols) * cell}px -${Math.floor(s.index / s.sheet.cols) * cell}px`,
                    }}
                  />
                ) : sheetError ? (
                  <span class="tilename">{item.name}</span>
                ) : (
                  <span class="spin" />
                )
              ) : (
                <img src={item.thumb} alt={item.name} loading="lazy" onError={() => {
                    preferSheets = true;
                    setUseSheet(true);
                  }} />
              )}
            </button>
          );
        })}
      </div>
      {sheetError && (
        <div class="row sheeterr" data-tip={sheetError}>
          <span class="grow">Küçük resimler getirilemedi</span>
          <Btn
            kind="solid"
            icon="refresh"
            onClick={() => setSheetError('')}
          >
            Tekrar dene
          </Btn>
        </div>
      )}
      {state === 'loading' && <p class="empty">Yükleniyor</p>}
      {state === 'ready' && !items.length && <p class="empty">{source === 'generations' ? 'Hesapta üretim yok' : 'Hesapta yükleme yok'}</p>}
      {state === 'ready' && next != null && (
        <Btn kind="solid" class="wide" onClick={() => load(next)}>
          Daha fazla
        </Btn>
      )}
    </>
  );
}

export function OpenDialog() {
  const [tab, setTab] = useState<'generations' | 'uploads' | 'url' | 'file'>('generations');
  const [url, setUrl] = useState('');
  const pick = async () => {
    const [f] = await pickFiles('image/*', false);
    if (!f) return;
    close();
    runTask('Fotoğraf açılıyor', () => openFile(f, f.name));
  };
  const go = () => {
    if (!url.trim()) return;
    close();
    runTask('Fotoğraf açılıyor', (t) => openUrl(url, t));
  };
  return (
    <Dialog title="Fotoğraf aç" onClose={close} wide>
      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          { value: 'generations', label: 'Higgsfield üretimleri' },
          { value: 'uploads', label: 'Higgsfield yüklemeleri' },
          { value: 'url', label: 'Adres' },
          { value: 'file', label: 'Bilgisayar' },
        ]}
      />
      {(tab === 'generations' || tab === 'uploads') && <LibGrid key={tab} source={tab} />}
      {tab === 'url' && (
        <div class="row pad">
          <input type="url" class="grow" placeholder="https://..." value={url} onInput={(e) => setUrl(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && go()} aria-label="Görsel adresi" />
          <Btn kind="accent" onClick={go} disabled={!url.trim()}>
            Aç
          </Btn>
        </div>
      )}
      {tab === 'file' && (
        <button type="button" class="dropzone" onClick={pick}>
          <Icon name="upload" size={28} />
          Dosya seç ya da fotoğrafı çalışma alanına sürükle
        </button>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- export

const PRESETS: [string, number | null][] = [['Orijinal', null], ['16:9', 16 / 9], ['9:16', 9 / 16], ['1:1', 1], ['4:3', 4 / 3], ['3:2', 3 / 2], ['8:1', 8], ['Özel', 0]];

export function ExportDialog() {
  const d = doc.value!;
  const p = project.value!;
  const [format, setFormat] = useState<LocalExport['format']>('png');
  const [preset, setPreset] = useState('Orijinal');
  const [w, setW] = useState(d.w);
  const [h, setH] = useState(d.h);
  const [fit, setFit] = useState<LocalExport['fit']>('contain');
  const [quality, setQuality] = useState(92);
  const [regen, setRegen] = useState<RegenExport>({ resolution: '4k', format: 'png', ratio: nearestRatio(d.w, d.h).name, transparent: false });
  // Read from outside the dialog, so a paid file is still here after the dialog was closed and reopened.
  const file = lastExport.value?.project === p.id ? lastExport.value : null;
  const ratio = PRESETS.find((x) => x[0] === preset)![1];
  const long = Math.max(d.w, d.h);
  const choose = (name: string) => {
    setPreset(name);
    const r = PRESETS.find((x) => x[0] === name)![1];
    if (r == null) (setW(d.w), setH(d.h));
    else if (r > 0) (setW(Math.round(r >= 1 ? long : long * r)), setH(Math.round(r >= 1 ? long / r : long)));
  };
  const setWidth = (v: number) => {
    v = Math.max(1, Math.min(16384, Math.round(v) || 1));
    setW(v);
    if (ratio == null) setH(Math.round((v * d.h) / d.w));
    else if (ratio > 0) setH(Math.round(v / ratio));
  };
  const sameShape = Math.abs(w / h / (d.w / d.h) - 1) < 0.01;
  // The paid side offers what the chosen model can make; a choice it does not have falls back to one it has.
  const m = imageModel.value;
  const formats = (['png', 'jpg', 'webp', 'svg'] as Format[]).filter((f) => m.formats[f]);
  const shapes = RATIOS.filter((x) => m.ratios.includes(x[0]));
  const paidFormat: Format = formats.includes(regen.format) ? regen.format : 'png';
  const clear = m.transparent && paidFormat !== 'jpg' && paidFormat !== 'svg';
  const ask: RegenExport = {
    resolution: fitResolution(regen.resolution, m) as RegenExport['resolution'],
    format: paidFormat,
    // A shape the model does not make gives way to its nearest one to the photo.
    ratio: shapes.some((x) => x[0] === regen.ratio) ? regen.ratio : shapes.reduce((best, x) => (Math.abs(Math.log((x[1] * d.h) / d.w)) < Math.abs(Math.log((best[1] * d.h) / d.w)) ? x : best))[0],
    transparent: clear && regen.transparent,
  };
  // Saving reads the picture and changes nothing, so it runs next to anything else.
  const save = () =>
    runTask(
      'Dosya hazırlanıyor',
      async () => {
        const blob = await renderExport({ format, quality: quality / 100, w, h, fit: sameShape ? 'stretch' : fit, background: null });
        const ok = await saveFile(`${safeName(p.name, 'mercek')}.${format === 'jpeg' ? 'jpg' : format}`, blob);
        if (!ok) toast('Dosya kaydedilmedi.', 'error');
      },
      { side: true, only: 'save' },
    );
  const download = async () => {
    if (!file) return;
    const blob = await fetchFile(file.url);
    if (!blob) return toast('Bu görünümde dosya doğrudan indirilemiyor, yeni sekmede aç.', 'error');
    if (!(await saveFile(file.fileName, blob))) toast('Dosya kaydedilmedi.', 'error');
  };
  return (
    <Dialog title="Dışa aktar" onClose={close} wide>
      <div class="cols">
        <section class="pane">
          <h3>Bu görüntüyü kaydet</h3>
          <Segmented value={format} onChange={setFormat} options={[{ value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPG', tip: 'Şeffaflığı tutmaz, boş alan beyaz olur' }, { value: 'webp', label: 'WebP' }]} />
          <div class="chips four">
            {PRESETS.map(([name]) => (
              <button type="button" class={preset === name ? 'on' : ''} onClick={() => choose(name)}>
                {name}
              </button>
            ))}
          </div>
          <div class="row">
            <Field label="Genişlik">
              <input type="number" min={1} value={w} onInput={(e) => setWidth(Number(e.currentTarget.value))} />
            </Field>
            <Field label="Yükseklik">
              <input type="number" min={1} value={h} disabled={preset !== 'Özel'} onInput={(e) => setH(Math.max(1, Math.min(16384, Math.round(Number(e.currentTarget.value)) || 1)))} />
            </Field>
          </div>
          {!sameShape && <Segmented value={fit} onChange={setFit} options={[{ value: 'contain', label: 'Sığdır' }, { value: 'cover', label: 'Doldur' }, { value: 'stretch', label: 'Esnet' }]} />}
          {format !== 'png' && <Slider label="Kalite" value={quality} min={40} max={100} unit="%" onInput={setQuality} />}
          <Btn kind="accent" class="wide" icon="download" onClick={save}>
            Ücretsiz kaydet
          </Btn>
        </section>
        <section class="pane">
          <h3>{['Büyüt', formats.includes('svg') && 'SVG', m.transparent && 'şeffaf'].filter(Boolean).join(', ').replace(/, ([^,]+)$/, ' ya da $1')} üret</h3>
          <ImageModelPick />
          <Segmented<RegenExport['resolution']>
            value={ask.resolution}
            onChange={(v) => setRegen({ ...regen, resolution: v })}
            options={(['1k', '2k', '4k', '8k'] as RegenExport['resolution'][]).filter((r) => m.resolutions.includes(r)).map((r) => ({ value: r, label: sizeLabel(r) }))}
          />
          {formats.length > 0 && (
            <Segmented<Format> value={paidFormat} onChange={(v) => setRegen({ ...regen, format: v })} options={formats.map((f) => ({ value: f, label: f === 'webp' ? 'WebP' : f.toUpperCase() }))} />
          )}
          <Field label="Oran">
            <select value={ask.ratio} onChange={(e) => setRegen({ ...regen, ratio: e.currentTarget.value })}>
              {shapes.map(([name]) => (
                <option value={name}>{name}</option>
              ))}
            </select>
          </Field>
          {clear && (
            <label class="check">
              <input type="checkbox" checked={regen.transparent} onChange={(e) => setRegen({ ...regen, transparent: e.currentTarget.checked })} />
              Şeffaf arka plan
            </label>
          )}
          <p class="hint">Görsel yeniden çizilir, küçük ayrıntılar değişebilir</p>
          <CostButton side requests={[{ kind: 'image', params: regenParams(ask), count: 1 }]} label="üret" onRun={(u) => startSide('Dışa aktarım', (t) => exportRegen(t, ask, u[0]), 'regen')} />
          <Jobs />
          {file && (
            <div class="row filerow">
              <span class="grow mono">{file.fileName}</span>
              {directLoads() !== false && <Btn kind="solid" icon="download" tip="İndir" onClick={download} />}
              {okUrl(file.url) && (
                <a class="btn solid sq" href={file.url} target="_blank" rel="noopener noreferrer" data-tip="Dosyayı yeni sekmede aç" aria-label="Dosyayı yeni sekmede aç">
                  <Icon name="external" />
                </a>
              )}
            </div>
          )}
        </section>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- video

function Player({ url, onReduced }: { url: string; onReduced: (reduced: boolean) => void }) {
  const [pv, setPv] = useState<VideoPreview | null>(null);
  const [status, setStatus] = useState('Video hazırlanıyor');
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    let made: VideoPreview | null = null;
    // Local copies are held as blob addresses; they are released when the player goes away.
    const release = (v: VideoPreview) => [v.src, v.poster].forEach((u) => u?.startsWith('blob:') && URL.revokeObjectURL(u));
    setPv(null);
    setError('');
    onReduced(false);
    videoPreview(url, (s) => live && setStatus(s))
      .then((v) => {
        if (!live) return release(v);
        made = v;
        setPv(v);
        onReduced(v.reduced);
      })
      .catch((e) => live && setError(e?.message ?? String(e)));
    return () => {
      live = false;
      if (made) release(made);
    };
  }, [url]);
  if (error) return <p class="empty">{error}</p>;
  if (!pv)
    return (
      <div class="videobox wait">
        <span class="spin" />
        {status}
      </div>
    );
  return <video class="videobox" src={pv.src} poster={pv.poster} controls loop playsInline />;
}

/** A picture the user gave as the last frame. Kept for the page's life, so closing the dialog does not lose it. */
const ownEnd = signal<{ project: string; frame: Exclude<EndFrame, null | { node: string }> } | null>(null);

export function AnimateDialog({ videoId }: { videoId?: string }) {
  const p = project.value!;
  const [current, setCurrent] = useState(videoId);
  const item = p.videos.find((v) => v.id === current);
  const [o, setO] = useState<VideoOpts>(VIDEO_DEFAULTS);
  const [mode, setMode] = useState<'video_edit' | 'video_extend'>('video_extend');
  const [still, setStill] = useState('');
  const [reduced, setReduced] = useState(false);
  // The first frame shown is the picture as it is now: an edit can land while the dialog is open.
  const shown = doc.value!;
  useEffect(() => {
    let live = true;
    if (!item) flatten(shown).then((c) => live && setStill(previewOf(c, 640)));
    return () => void (live = false);
  }, [item, shown]);
  // What the last render worked out, for handlers that outlive it.
  const fits = useRef({ count: 0, room: 0, name: '' });
  const set = (patch: Partial<VideoOpts>) => setO((old) => ({ ...old, ...patch }));
  const m = videoModel.value;
  // The controls show what will really be sent: a value the model does not take is brought to one it does.
  const duration = fitDuration(m, o.duration);
  const size = fitSize(m, o.resolution);
  // What can be done to a finished clip depends on the model.
  const kinds = (['video_extend', 'video_edit'] as const).filter((k) => canFollowUp(m, k));
  const kind = kinds.includes(mode) ? mode : kinds[0];
  const able = VIDEO_MODELS.filter((x) => x.modes?.edit || x.modes?.extend).map((x) => x.name);
  // Versions the clip can end on: the others on this branch that have the photo's shape.
  const d = doc.value!;
  const ends = strip.value
    .map((n, i) => ({ id: n.id, label: `${i + 1}. ${n.label}`, doc: n.doc, thumb: n.thumb }))
    .filter((n) => n.id !== p.current && Math.abs(n.doc.w / n.doc.h / (d.w / d.h) - 1) < 0.02);
  const own = ownEnd.value?.project === p.id ? ownEnd.value.frame : null;
  // A version that is no longer on offer is not sent as the end frame.
  const chosen = o.end && 'node' in o.end && !ends.some((n) => n.id === (o.end as { node: string }).node) ? null : o.end;
  // What goes out is what the model can take of the choices; the controls below show exactly that.
  const plan = videoPlan({ ...o, end: chosen }, m, p);
  const opts: VideoOpts = { ...o, end: plan.end, refs: plan.refs.map((r) => r.id) };
  const room = videoRefRoom(m, !!plan.end);
  const endNode = plan.end && 'node' in plan.end ? plan.end.node : '';
  const ownOn = !!plan.end && 'file' in plan.end;
  fits.current = { count: plan.refs.length, room, name: m.name };
  const takeRefs = async (files: { file: Blob; name: string }[]) => {
    let { count } = fits.current;
    let over = 0;
    for (const f of files) {
      // Added for the video: image edits do not pick it up unless it is switched on there.
      const id = await addReference(f.file, f.name, 'nesne', false).catch((e) => void toast(e.message, 'error'));
      if (!id) continue;
      if (count >= fits.current.room) over++;
      else {
        count++;
        setO((old) => ({ ...old, refs: [...old.refs, id] }));
      }
    }
    if (over) toast(`${fits.current.name} burada en fazla ${fits.current.room} referans alıyor, ${over} görsel eklendi ama seçilmedi.`);
  };
  const uploadRefs = async () => takeRefs((await pickFiles('image/*', true)).map((f) => ({ file: f, name: f.name })));
  const uploadEnd = async () => {
    const [f] = await pickFiles('image/*', false);
    if (!f) return;
    try {
      const frame = (await endFrameFrom(f)) as Exclude<EndFrame, null | { node: string }>;
      ownEnd.value = { project: p.id, frame };
      set({ end: frame });
    } catch (e: any) {
      toast(e?.message ?? 'Görsel açılamadı.', 'error');
    }
  };
  const toggleRef = (id: string) => {
    if (opts.refs.includes(id)) return set({ refs: o.refs.filter((x) => x !== id) });
    if (plan.refs.length >= room) return toast(`${m.name} burada en fazla ${room} referans alıyor.`);
    set({ refs: [...opts.refs, id] });
  };
  // A picture pasted while a new clip is set up is a reference for it.
  const fresh = !item;
  const canRef = !!m.refs;
  useEffect(() => {
    if (!fresh) return;
    const paste = (e: ClipboardEvent) => {
      const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
      // Office programs put a picture of copied text next to the text itself: that paste is text.
      if (!file || e.clipboardData?.getData('text/plain').trim()) return;
      e.preventDefault();
      if (!canRef) return toast(`${videoModel.value.name} referans görsel almıyor.`);
      takeRefs([{ file, name: !file.name || /^image\.\w+$/i.test(file.name) ? 'Yapıştırılan görsel' : file.name }]);
    };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  }, [fresh, canRef]);
  const download = async () => {
    if (!item) return;
    const blob = await fetchFile(item.url);
    if (!blob) return toast('Bu görünümde video doğrudan indirilemiyor, yeni sekmede aç.', 'error');
    if (!(await saveFile(`${safeName(p.name, 'mercek')}.mp4`, blob))) toast('Dosya kaydedilmedi.', 'error');
  };
  const controls = (
    <>
      <textarea rows={3} placeholder={item ? (kind === 'video_edit' ? 'Videoda ne değişsin?' : 'Video nasıl devam etsin?') : 'Ne olsun? (isteğe bağlı) Örn. buz küpleri erir, bardaktan buhar yükselir'} value={o.prompt} onInput={(e) => set({ prompt: e.currentTarget.value })} />
      {(!item || kind === 'video_extend') &&
        (Array.isArray(m.duration) ? (
          <Field label="Süre">
            <Segmented value={duration} onChange={(v) => set({ duration: v })} options={m.duration.map((s) => ({ value: s, label: `${s} sn` }))} />
          </Field>
        ) : (
          <Slider label="Süre" value={duration} min={m.duration.min} max={m.duration.max} unit=" sn" onInput={(v) => set({ duration: v })} />
        ))}
      {(!item || kind === 'video_extend') && (
        <div class="row two">
          <Field label="Kamera">
            <select value={o.camera} onChange={(e) => set({ camera: e.currentTarget.value as VideoOpts['camera'] })}>
              <option value="auto">Otomatik</option>
              {Object.entries(CAMERA).map(([k, v]) => (
                <option value={k}>{v[0]}</option>
              ))}
            </select>
          </Field>
          <Field label="Tempo">
            <Segmented value={o.pace} onChange={(v) => set({ pace: v })} options={[{ value: 'auto' as VideoOpts['pace'], label: 'Otomatik' }, ...Object.entries(PACE).map(([k, v]) => ({ value: k as VideoOpts['pace'], label: v[0] }))]} />
          </Field>
        </div>
      )}
      <div class="row">
        <Field label={m.size.param === 'quality' ? 'Kalite' : 'Çözünürlük'}>
          <Segmented value={size} onChange={(v) => set({ resolution: v })} options={m.size.options.map((v) => ({ value: v, label: sizeLabel(v) }))} />
        </Field>
        {m.audio && (
          <Field label="Ses">
            <Segmented value={o.audio ? 'on' : 'off'} onChange={(v) => set({ audio: v === 'on' })} options={[{ value: 'on', label: 'Sesli' }, { value: 'off', label: 'Sessiz' }]} />
          </Field>
        )}
      </div>
      {!item && reshapes(m, d, plan.asRefs) && <p class="hint">{m.name} bu oranı üretmiyor, video {videoRatio(m, d, plan.asRefs)} olur</p>}
      {m.audio && o.audio && <input type="text" placeholder="Ses nasıl olsun? (isteğe bağlı) Örn. buz şıngırtısı" value={o.sound} onInput={(e) => set({ sound: e.currentTarget.value })} aria-label="Ses tarifi" />}
    </>
  );
  // The pictures a new clip is made from sit under its first frame.
  const pictures = (
    <>
      {m.endFrame && (
        <div class="field">
          <span>Son kare</span>
          <div class="frames" role="group" aria-label="Son kare" {...(plan.asRefs ? { inert: true } : {})}>
            <button type="button" class={plan.end ? '' : 'on'} aria-pressed={!plan.end} data-tip="Video modelin seçtiği karede biter" onClick={() => set({ end: null })}>
              Yok
            </button>
            {ends.map((n) => (
              <button type="button" class={endNode === n.id ? 'on' : ''} aria-pressed={endNode === n.id} aria-label={`${n.label} sürümünde bitir`} data-tip={n.label} onClick={() => set({ end: { node: n.id } })}>
                <img src={n.thumb} alt="" />
              </button>
            ))}
            {own && (
              <button type="button" class={ownOn ? 'on' : ''} aria-pressed={ownOn} aria-label="Yüklediğin görselde bitir" data-tip="Yüklediğin görsel" onClick={() => set({ end: own })}>
                <img src={own.thumb} alt="" />
              </button>
            )}
            <Btn kind="solid" icon="upload" tip="Son kare için kendi görselini yükle" onClick={uploadEnd} />
          </div>
        </div>
      )}
      {m.refs && (
        <div class="field">
          <span>Referans görseller</span>
          {p.refs.length ? (
            <div class="refstrip" role="group" aria-label="Videonun referans görselleri">
              {p.refs.map((r) => {
                const on = opts.refs.includes(r.id);
                const tip = on ? 'Bu videoda kullanılacak, çıkarmak için tıkla' : 'Bu videoda kullanmak için tıkla';
                return (
                  <button type="button" class={on ? '' : 'off'} data-tip={tip} aria-label={`${r.name}. ${tip}`} aria-pressed={on} onClick={() => toggleRef(r.id)}>
                    <img src={r.thumb} alt="" />
                  </button>
                );
              })}
              <Btn kind="solid" icon="plus" tip="Referans görsel yükle. Kopyaladığın görseli Ctrl+V ile de yapıştırabilirsin" disabled={p.refs.length >= MAX_REFS} onClick={uploadRefs} />
            </div>
          ) : (
            <Btn kind="solid" class="wide" icon="image" tip="Videoya örnek olacak görseller. Kopyaladığın görseli Ctrl+V ile de yapıştırabilirsin" onClick={uploadRefs}>
              Referans görsel ekle
            </Btn>
          )}
        </div>
      )}
      {plan.asRefs && <p class="hint">{m.name} referansla birlikte ilk ve son kareyi sabitlemiyor, fotoğraf da referans olarak gider</p>}
      {ownOn && Math.abs((plan.end as { w: number; h: number }).w / (plan.end as { w: number; h: number }).h / (d.w / d.h) - 1) > 0.02 && <p class="hint">Son kare fotoğrafla aynı oranda değil</p>}
    </>
  );
  const pick = (
    <Field label="Video modeli">
      <select value={m.id} onChange={(e) => setVideoModel(e.currentTarget.value)}>
        {VIDEO_MODELS.map((x) => (
          <option value={x.id}>{x.name}</option>
        ))}
      </select>
    </Field>
  );
  return (
    <Dialog title={item ? 'Video' : 'Canlandır'} onClose={close} wide>
      <div class="cols">
        <section class="pane">
          {item ? <Player url={item.url} onReduced={setReduced} /> : still ? <img class="videobox" src={still} alt="İlk kare" /> : <div class="videobox wait" />}
          {item && (
            <div class="row">
              <span class="grow dim">
                {[`${item.duration} sn`, sizeLabel(item.resolution), item.audio == null ? '' : item.audio ? 'sesli' : 'sessiz', VIDEO_MODELS.find((x) => x.id === item.model)?.name].filter(Boolean).join(' · ')}
              </span>
              {reduced && (
                <span class="tag" data-tip="Oynatılan kopya küçültüldü. Orijinal kalite için dosyayı aç">
                  Önizleme
                </span>
              )}
              {directLoads() !== false && <Btn kind="solid" icon="download" tip="Orijinal kalitede indir" onClick={download} />}
              {okUrl(item.url) && (
                <a class="btn solid sq" href={item.url} target="_blank" rel="noopener noreferrer" data-tip="Orijinal dosyayı yeni sekmede aç" aria-label="Orijinal dosyayı yeni sekmede aç">
                  <Icon name="external" />
                </a>
              )}
            </div>
          )}
          {!item && pictures}
          <Jobs />
          {p.videos.length > 0 && (
            <div class="clips" role="group" aria-label="Bu projenin videoları">
              {p.videos.map((v) => (
                <button type="button" class={`ver ${v.id === current ? 'on' : ''}`} aria-pressed={v.id === current} onClick={() => setCurrent(v.id)} data-tip={v.prompt || 'Videoyu aç'}>
                  <img src={v.thumb} alt="" />
                  <span>
                    {v.duration} sn · {sizeLabel(v.resolution)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
        <section class="pane">
          {pick}
          {item ? (
            <>
              {kinds.length > 1 && <Segmented value={kind} onChange={setMode} options={[{ value: 'video_extend', label: 'Uzat' }, { value: 'video_edit', label: 'Düzenle' }]} />}
              {kind ? (
                <>
                  {controls}
                  <CostButton
                    side
                    key={item.id + kind + m.id}
                    requests={[{ kind: 'video', params: followUpParams(o, kind, item), count: 1 }]}
                    label={kind === 'video_edit' ? 'düzenle' : 'uzat'}
                    disabled={!o.prompt.trim() && 'Ne olacağını yaz'}
                    onRun={(u) => startSide(kind === 'video_edit' ? 'Video düzenleme' : 'Video uzatma', (t) => videoFollowUp(t, item, kind, o, u[0]))}
                  />
                </>
              ) : (
                <p class="warn">
                  {m.name} bitmiş bir videoyu uzatamıyor ya da düzenleyemiyor. {able.slice(0, -1).join(', ')} ya da {able[able.length - 1]} seç.
                </p>
              )}
              <Btn kind="solid" class="wide" icon="plus" onClick={() => setCurrent(undefined)}>
                Fotoğraftan yeni video
              </Btn>
            </>
          ) : (
            <>
              {controls}
              <CostButton side key={m.id + (plan.end ? 'e' : '') + plan.refs.length} requests={[{ kind: 'video', params: videoParams(opts), count: 1 }]} label="canlandır" onRun={(u) => startSide('Video üretimi', (t) => animate(t, opts, u[0], shown))} />
            </>
          )}
        </section>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- pasted or dropped image

function IncomingDialog({ file, name, preview }: { file: Blob; name: string; preview: string }) {
  const full = (project.value?.refs.length ?? 0) >= MAX_REFS;
  // A layer or another photo changes the picture, which waits for a running operation; a reference does not.
  const held = locked.value && 'Süren işlem bitince yapılabilir';
  const run = (title: string, fn: () => Promise<unknown>, side = false) => {
    close();
    runTask(title, fn, { side });
  };
  return (
    <Dialog title="Görsel ne olsun?" onClose={close}>
      <img class="incoming" src={preview} alt="" />
      <Btn kind="accent" class="wide" icon="layers" disabled={!!held} tip={held || 'Fotoğrafın üstüne ayrı bir katman olarak gelir, taşıyıp boyutlandırabilirsin'} onClick={() => run('Katman ekleniyor', () => addImageLayer(file, name))}>
        Katman olarak ekle
      </Btn>
      <Btn
        kind="solid"
        class="wide"
        icon="refs"
        disabled={full}
        tip={full ? `En fazla ${MAX_REFS} referans eklenebilir` : 'Fotoğrafa girmez, yapay zekaya örnek olarak gider'}
        onClick={() => run('Referans ekleniyor', async () => void ((await addReference(file, name)) && toast('Referans eklendi.')), true)}
      >
        Referans olarak ekle
      </Btn>
      <Btn kind="solid" class="wide" icon="folder" disabled={!!held} tip={held || undefined} onClick={() => run('Fotoğraf açılıyor', () => openFile(file, name))}>
        Yeni proje olarak aç
      </Btn>
    </Dialog>
  );
}

// ---------------------------------------------------------------- projects

export function ProjectsDialog() {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const refresh = () => listProjects().then(setList);
  const rename = (id: string, name: string) => {
    // The open project is renamed in memory too; otherwise its next save would bring the old name back.
    if (id === project.value?.id) updateProject((pp) => ({ ...pp, name }));
    return renameProject(id, name).then(refresh);
  };
  useEffect(() => {
    refresh();
  }, []);
  const open = async (id: string) => {
    close();
    if (!(await openProject(id))) toast('Proje açılamadı.', 'error');
  };
  // The open project cannot be deleted, so the way out is only named when there is another one.
  const canFree = writeFailure.value === 'full' && !!list?.some((s) => s.id !== project.value?.id);
  return (
    <Dialog
      title="Projeler"
      onClose={close}
      wide
      footer={
        <Btn kind="accent" icon="plus" onClick={() => (dialog.value = { type: 'open' })}>
          Yeni proje
        </Btn>
      }
    >
      {storage.value === 'none' && <p class="empty lost">{storageLoss()}, {canFree ? 'yer açmak için eski bir projeyi sil' : 'değişiklikler yalnızca sekme açıkken durur'}</p>}
      {list && !list.length && storage.value !== 'none' && <p class="empty">Kayıtlı proje yok</p>}
      <div class="projects">
        {list?.map((s) => (
          <div class={`proj ${s.id === project.value?.id ? 'on' : ''}`}>
            <button type="button" class="pthumb" onClick={() => open(s.id)} aria-label={`${s.name} projesini aç`}>
              {s.thumb && <img src={s.thumb} alt="" />}
            </button>
            <input type="text" value={s.name} aria-label="Proje adı" onChange={(e) => rename(s.id, e.currentTarget.value.trim() || 'Adsız proje')} />
            <span class="dim">
              {s.versions} sürüm · {new Date(s.updated).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' })}
            </span>
            {asking === s.id ? (
              <Btn kind="danger" tip="Geri alınamaz" onClick={() => (setAsking(null), deleteProject(s.id).then(refresh))} onBlur={() => setAsking(null)}>
                Sil
              </Btn>
            ) : (
              <Btn icon="trash" tip={s.id === project.value?.id ? 'Açık proje silinemez' : 'Projeyi sil'} disabled={s.id === project.value?.id} onClick={() => setAsking(s.id)} />
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- connection

export function ConnectionDialog() {
  const [report, setReport] = useState<RuntimeReport | null>(null);
  const [helper, setHelper] = useState<Record<string, any> | null>(null);
  const [helperError, setHelperError] = useState('');
  const [name, setName] = useState(connectorName() ?? '');
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    setHelper(null);
    setHelperError('');
    await retrySave();
    setReport(await inspectRuntime());
    await refreshBalance();
    setName(connectorName() ?? name);
    try {
      setHelper(await helperInfo());
    } catch (e: any) {
      setHelperError(e?.message ?? String(e));
    }
    setReport(await inspectRuntime());
    setBusy(false);
  };
  useEffect(() => {
    check();
  }, []);
  const c = credits.value;
  const tr = transportState();
  const row = (label: string, value: string, ok: boolean | null) => (
    <tr>
      <th>{label}</th>
      <td class={ok === true ? 'ok' : ok === false ? 'bad' : ''}>{value}</td>
    </tr>
  );
  return (
    <Dialog
      title="Bağlantı"
      onClose={close}
      footer={
        <Btn kind="accent" icon="refresh" disabled={busy} onClick={check}>
          Tekrar dene
        </Btn>
      }
    >
      <table class="report">
        <tbody>
          {row('Higgsfield hesabı', c.value != null ? `${fmtCredits(c.value)} kredi` : c.state === 'loading' ? '...' : (c.error ?? 'Bağlı değil'), c.value != null ? true : c.state === 'loading' ? null : false)}
          {row('Fotoğraf aktarımı', helper ? (helper.PIL && helper.cv2 ? 'Çalışıyor' : 'Eksik araç var') : helperError || '...', helper ? !!(helper.PIL && helper.cv2) : helperError ? false : null)}
          {row('Proje kaydı', storage.value === 'browser' ? 'Bu tarayıcıda' : storage.value === 'none' ? (writeFailure.value === 'full' ? 'Depo dolu' : 'Yalnızca bu sekmede') : '...', storage.value === 'checking' ? null : storage.value === 'browser')}
        </tbody>
      </table>
      <details class="more" open={c.value == null && c.state !== 'loading'}>
        <summary>Ayrıntılar</summary>
        <table class="report">
          <tbody>
            {row('Claude çalışma ortamı', report ? (report.hasClaude ? 'Var' : 'Yok') : '...', report ? report.hasClaude : null)}
            {row('Higgsfield bağlantısı', report ? (report.capabilities.mcp ? 'Açık' : 'Kapalı') : '...', report ? !!report.capabilities.mcp : null)}
            {row('Abonelik', c.plan || '...', null)}
            {row('Bulut araçları', helper ? [helper.PIL && 'Pillow', helper.cv2 && 'OpenCV', helper.ffmpeg && 'ffmpeg'].filter(Boolean).join(', ') || 'Eksik' : helperError || '...', null)}
            {row('Görsel indirme', tr.down, null)}
            {row('Görsel yükleme', tr.up, null)}
            {row('Dosya kaydetme', report ? (report.capabilities.downloads ? 'Claude üzerinden' : 'Tarayıcı') : '...', null)}
            {row('Yazı algılama', report ? (report.capabilities.sample ? 'Açık' : 'Kapalı') : '...', null)}
          </tbody>
        </table>
        <Field label="Higgsfield bağlantısının Claude'daki adı">
          <div class="row">
            <input type="text" class="grow" value={name} placeholder="Higgsfield" onInput={(e) => setName(e.currentTarget.value)} />
            <Btn kind="solid" disabled={tasks.value.length > 0} tip={tasks.value.length > 0 ? 'Süren işler bitince değiştirilebilir' : undefined} onClick={() => (setConnectorName(name), check())}>
              Kullan
            </Btn>
          </div>
        </Field>
      </details>
    </Dialog>
  );
}

export function Dialogs() {
  const d = dialog.value;
  if (!d) return null;
  switch (d.type) {
    case 'open':
      return <OpenDialog />;
    case 'export':
      // Its sizes start from the picture's own, so a picture that changed shape gets a fresh dialog.
      return doc.value ? <ExportDialog key={`${doc.value.w}x${doc.value.h}`} /> : null;
    case 'animate':
      return doc.value ? <AnimateDialog videoId={d.videoId} /> : null;
    case 'projects':
      return <ProjectsDialog />;
    case 'connection':
      return <ConnectionDialog />;
    case 'incoming':
      return doc.value ? <IncomingDialog file={d.file} name={d.name} preview={d.preview} /> : null;
  }
}
