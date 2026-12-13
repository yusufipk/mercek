// Top bar, tool rail, layers panel, history strip and the task line.
import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ctx2d } from '../img/canvas';
import type { Layer } from '../app/model';
import { credits, refreshBalance, selBox, separateBlock, separateLayers, separatePlan } from '../app/ops';
import { deleteLayers, downloadLayer, duplicateLayer, mergeDown, mergeVisible, reorderLayer, showLayers } from '../app/media';
import { storage } from '../app/persist';
import { sizeLabel } from '../app/models';
import { FAVICON } from '../icon';
import {
  activeLayer, actualSize, canRedo, canUndo, children, commit, dialog, doc, fitView, goTo, layerPicks, mutate, patchLayer, peekCanvas, pickedLayers, project, redo, redrawTick,
  runTask, safely, strip, tasks, theme, toasts, toggleTheme, tool, undo, updateProject, view, viewport, zoomAt, type Tool,
} from '../app/store';
import { Btn, CostButton, fmtCredits, frozen, Icon, useElapsed, type QuoteReq } from './common';

export function TopBar() {
  const p = project.value;
  const c = credits.value;
  const zoom = Math.round(view.value.zoom * (window.devicePixelRatio || 1) * 100);
  const centre = () => [viewport.value.w / 2, viewport.value.h / 2] as const;
  const rename = (name: string) => updateProject((p) => ({ ...p, name }));
  return (
    <header class="topbar">
      <div class="group" {...frozen()}>
        <span class="brand">
          <img src={FAVICON} width={20} height={20} alt="" />
          Mercek
        </span>
        <Btn icon="folder" tip="Fotoğraf aç" keys="Ctrl+O" onClick={() => (dialog.value = { type: 'open' })} />
        <Btn icon="projects" tip="Projeler" onClick={() => (dialog.value = { type: 'projects' })} />
        <span class="sep" />
        <Btn icon="undo" tip="Geri al" keys="Ctrl+Z" disabled={!canUndo.value} onClick={undo} />
        <Btn icon="redo" tip="Yinele" keys="Ctrl+Shift+Z" disabled={!canRedo.value} onClick={redo} />
      </div>
      <div class="group mid">
        {p && (
          <>
            <input type="text" class="title" value={p.name} aria-label="Proje adı" onChange={(e) => rename(e.currentTarget.value.trim() || 'Adsız')} />
            <span class="sep" />
            <Btn icon="minus" tip="Uzaklaştır" keys="Ctrl+-" onClick={() => zoomAt(1 / 1.25, ...centre())} />
            <button type="button" class="zoom" data-tip="Gerçek boyut" data-keys="Ctrl+1" onClick={actualSize}>
              %{zoom}
            </button>
            <Btn icon="plus" tip="Yakınlaştır" keys="Ctrl++" onClick={() => zoomAt(1.25, ...centre())} />
            <Btn icon="fit" tip="Ekrana sığdır" keys="Ctrl+0" onClick={fitView} />
          </>
        )}
      </div>
      <div class="group end">
        <button type="button" class={`credits ${c.state}`} data-tip={c.state === 'error' ? c.error : 'Bakiyeyi yenile'} onClick={refreshBalance}>
          <Icon name="coin" size={16} />
          {c.value != null ? (
            <>
              {fmtCredits(c.value)}
              <span class="unit"> kredi</span>
            </>
          ) : c.state === 'loading' ? 'Bakiye okunuyor' : c.state === 'error' ? 'Bağlantı yok' : 'Bakiye'}
        </button>
        <Btn kind="accent" icon="film" disabled={!p} tip="Fotoğrafı videoya çevir" onClick={() => (dialog.value = { type: 'animate' })}>
          Canlandır
        </Btn>
        <Btn kind="solid" icon="export" disabled={!p} tip="Dışa aktar" keys="Ctrl+E" onClick={() => (dialog.value = { type: 'export' })}>
          Dışa aktar
        </Btn>
        <Btn icon={theme.value === 'dark' ? 'sun' : 'moon'} tip={theme.value === 'dark' ? 'Açık tema' : 'Koyu tema'} onClick={toggleTheme} />
        <Btn icon="plug" tip="Bağlantı" onClick={() => (dialog.value = { type: 'connection' })} />
      </div>
    </header>
  );
}

const TOOLS: [Tool, string, string, string][] = [
  ['move', 'move', 'Taşı ve dönüştür', 'V'],
  ['hand', 'hand', 'Kaydır', 'H'],
  ['object', 'object', 'Nesne seç', 'W'],
  ['brush', 'brush', 'Fırça ile seç', 'B'],
  ['rect', 'rect', 'Dikdörtgen seç', 'M'],
  ['lasso', 'lasso', 'Kement ile seç', 'L'],
  ['text', 'text', 'Metin', 'T'],
  ['scene', 'scene', 'Arka plan ve sahne', 'S'],
  ['expand', 'expand', 'Kadrajı genişlet', 'E'],
  ['compare', 'compare', 'Karşılaştır', 'C'],
  ['refs', 'refs', 'Referanslar', 'R'],
];
export const TOOL_KEYS: Record<string, Tool> = Object.fromEntries(TOOLS.map(([id, , , key]) => [key.toLowerCase(), id]));

export function Toolbar() {
  return (
    <nav class="toolbar" aria-label="Araçlar">
      {TOOLS.map(([id, icon, name, key]) => (
        <button type="button" class={`btn ghost sq ${tool.value === id ? 'on' : ''}`} data-tip={name} data-keys={key} data-tip-side="right" aria-label={name} aria-pressed={tool.value === id} disabled={!doc.value} onClick={() => (tool.value = id)}>
          <Icon name={icon} size={20} />
        </button>
      ))}
    </nav>
  );
}

function LayerThumb({ l }: { l: Layer }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const tick = redrawTick.value;
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const ctx = ctx2d(c);
    ctx.clearRect(0, 0, c.width, c.height);
    if (l.kind === 'text') {
      ctx.fillStyle = l.text!.color;
      ctx.font = '700 20px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('T', c.width / 2, c.height / 2 + 1);
      return;
    }
    const bmp = peekCanvas(l.blob);
    if (!bmp) return;
    const s = Math.min(c.width / bmp.width, c.height / bmp.height);
    ctx.drawImage(bmp, (c.width - bmp.width * s) / 2, (c.height - bmp.height * s) / 2, bmp.width * s, bmp.height * s);
  }, [l.blob, l.text?.color, tick]);
  return <canvas ref={ref} width={64} height={48} class="lthumb" />;
}

export function Layers() {
  const d = doc.value;
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [what, setWhat] = useState('');
  if (!d) return null;
  const act = activeLayer.value;
  const idx = d.layers.findIndex((l) => l.id === act);
  const top = [...d.layers].reverse();
  const picked = pickedLayers.value;
  const many = picked.length > 1;
  // Ctrl or Cmd adds or drops one layer, Shift takes everything between the active layer and this one.
  const pick = (e: MouseEvent, id: string) => {
    if (e.shiftKey && idx >= 0 && act !== id) {
      const a = idx;
      const b = d.layers.findIndex((l) => l.id === id);
      layerPicks.value = d.layers.slice(Math.min(a, b), Math.max(a, b) + 1).map((l) => l.id);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
      if (!next.length) return;
      layerPicks.value = next.length > 1 ? next : [];
      if (!act || !next.includes(act)) activeLayer.value = next.at(-1)!;
      else if (!picked.includes(id)) activeLayer.value = id;
      return;
    }
    layerPicks.value = [];
    activeLayer.value = id;
  };
  const plan = separatePlan(d, selBox.value, what);
  const blocked = separateBlock(selBox.value);
  const requests: QuoteReq[] | null = blocked ? null : [...(plan.cutoutParams ? [{ kind: 'image' as const, params: plan.cutoutParams, count: 1 }] : []), { kind: 'image' as const, params: plan.fillParams, count: 1 }];
  return (
    <section class="layers" {...frozen()}>
      <header>
        <h3 data-tip="Birden fazla katman için Ctrl ile tıkla, aralık için Shift ile tıkla">{many ? `${picked.length} katman seçili` : 'Katmanlar'}</h3>
        <div class="row">
          <Btn icon="up" tip="Öne getir" keys="Ctrl+]" disabled={many || idx < 0 || idx === d.layers.length - 1} onClick={() => reorderLayer(act!, idx + 1)} />
          <Btn icon="down" tip="Arkaya gönder" keys="Ctrl+[" disabled={many || idx <= 0} onClick={() => reorderLayer(act!, idx - 1)} />
          <Btn icon="copy" tip="Çoğalt" keys="Ctrl+J" disabled={many || idx < 0} onClick={() => duplicateLayer(act!)} />
          <Btn icon="merge" tip="Alttakiyle birleştir" keys="Ctrl+G" disabled={many || idx <= 0} onClick={() => safely('Birleştirme', () => mergeDown(act!))} />
          <Btn icon="layers" tip="Tümünü birleştir" disabled={d.layers.length < 2} onClick={() => safely('Birleştirme', mergeVisible)} />
          <Btn icon="download" tip="PNG olarak indir" disabled={many || idx < 0} onClick={() => safely('İndirme', () => downloadLayer(act!))} />
          <Btn icon="trash" tip={many ? 'Seçili katmanları sil' : 'Katmanı sil'} keys="Del" disabled={!picked.length || picked.length >= d.layers.length} onClick={() => deleteLayers(picked)} />
        </div>
      </header>
      <ul>
        {top.map((l, i) => {
          const index = d.layers.length - 1 - i;
          const group = many && picked.includes(l.id);
          return (
            <li
              class={`${l.id === act ? 'on' : ''} ${group ? 'sel' : ''} ${over === index && dragId && dragId !== l.id ? 'drop' : ''}`}
              draggable
              onDragStart={(e) => {
                setDragId(l.id);
                e.dataTransfer!.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(index);
              }}
              onDragEnd={() => (setDragId(null), setOver(null))}
              onDrop={(e) => {
                e.preventDefault();
                if (dragId && dragId !== l.id) reorderLayer(dragId, index);
                setDragId(null);
                setOver(null);
              }}
              onClick={(e) => pick(e, l.id)}
            >
              <Btn icon={l.visible ? 'eye' : 'eyeOff'} tip={group ? (l.visible ? 'Seçili katmanları gizle' : 'Seçili katmanları göster') : l.visible ? 'Gizle' : 'Göster'} onClick={(e) => (e.stopPropagation(), showLayers(group ? picked : [l.id], !l.visible))} />
              <LayerThumb l={l} />
              {renaming === l.id ? (
                <input
                  class="lname"
                  ref={(el) => el?.focus()}
                  defaultValue={l.name}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
                  }}
                  onBlur={(e) => {
                    const name = e.currentTarget.value.trim();
                    setRenaming(null);
                    if (name && name !== l.name) mutate((nd) => (nd.layers.find((x) => x.id === l.id)!.name = name), 'Katman adı değişti');
                  }}
                />
              ) : (
                <span class="lname" onDblClick={() => setRenaming(l.id)} data-tip={l.name.length > 22 ? l.name : 'Adını değiştirmek için çift tıkla'}>
                  {l.name}
                </span>
              )}
              <Btn icon={l.locked ? 'lock' : 'unlock'} class={l.locked ? '' : 'faint'} tip={l.locked ? 'Kilidi aç' : 'Kilitle'} onClick={(e) => (e.stopPropagation(), patchLayer(l.id, { locked: !l.locked }), commit(l.locked ? 'Kilit açıldı' : 'Katman kilitlendi'))} />
            </li>
          );
        })}
      </ul>
      <footer>
        {blocked && <p class="warn">{blocked}</p>}
        {!blocked && !selBox.value && <input type="text" value={what} maxLength={300} placeholder="Neler ayrılsın? Örn. bardak, tabak" data-tip="Boş bırakırsan bütün nesneler ayrılır" aria-label="Ayrılacak nesneler" onInput={(e) => setWhat(e.currentTarget.value)} />}
        <CostButton
          kind="solid"
          requests={requests}
          label="katmanlara ayır"
          disabled={blocked}
          tip={selBox.value ? 'Seçtiğin her nesne ayrı katman olur, arkası tamamlanır' : what.trim() ? 'Yazdığın nesneler ayrı katman olur, arkaları tamamlanır' : 'Fotoğraftaki nesneleri bulur, her biri ayrı katman olur. Yalnızca bazılarını istiyorsan adlarını yaz ya da seç'}
          onRun={(u) => runTask('Katmanlara ayırma', (t) => separateLayers(t, plan.cutoutParams ? u[0] : 0, u[u.length - 1], selBox.value ? '' : what))}
        />
      </footer>
    </section>
  );
}

/** Which tab of the strip is open. Kept outside the component so hiding the strip does not reset it. */
const historyTab = signal<'versions' | 'videos'>('versions');

export function History() {
  const p = project.value;
  const tab = historyTab.value;
  const setTab = (v: 'versions' | 'videos') => (historyTab.value = v);
  const list = useRef<HTMLDivElement>(null);
  const current = p?.current;
  useEffect(() => {
    list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current, tab]);
  if (!p) return null;
  const nodes = strip.value;
  const kids = children.value;
  const nextBranch = (id: string) => {
    // Cycle through the versions that were made from this one.
    const list = kids[id] ?? [];
    const on = nodes.find((n) => n.parent === id)?.id;
    const next = list[(list.indexOf(on ?? '') + 1) % list.length];
    if (next) goTo(next);
  };
  return (
    <footer class="history">
      <div class="tabs">
        <button type="button" class={tab === 'versions' ? 'on' : ''} onClick={() => setTab('versions')}>
          Sürümler
        </button>
        <button type="button" class={tab === 'videos' ? 'on' : ''} onClick={() => setTab('videos')}>
          Videolar{p.videos.length ? ` ${p.videos.length}` : ''}
        </button>
      </div>
      <div class="strip" ref={list} {...(tab === 'versions' ? frozen() : {})}>
        {tab === 'versions' &&
          nodes.map((n, i) => (
            <button type="button" class={`ver ${n.id === p.current ? 'on' : ''} ${nodes.findIndex((x) => x.id === p.current) < i ? 'ahead' : ''}`} onClick={() => goTo(n.id)} data-tip={`${n.label}${n.credits ? ` · ${fmtCredits(n.credits)} kredi` : ''}`}>
              <img src={n.thumb} alt="" />
              <span>{n.label}</span>
              {(kids[n.id]?.length ?? 0) > 1 && (
                <i
                  class="branch"
                  data-tip="Bu sürümden ayrılan diğer dala geç"
                  onClick={(e) => {
                    e.stopPropagation();
                    nextBranch(n.id);
                  }}
                >
                  {kids[n.id].length}
                </i>
              )}
            </button>
          ))}
        {tab === 'videos' && !p.videos.length && <p class="empty">Henüz video yok</p>}
        {tab === 'videos' &&
          p.videos.map((v) => (
            <button type="button" class="ver" onClick={() => (dialog.value = { type: 'animate', videoId: v.id })} data-tip={v.prompt}>
              <img src={v.thumb} alt="" />
              <span>
                {v.duration} sn · {sizeLabel(v.resolution)}
              </span>
              <i class="playmark">
                <Icon name="play" size={11} />
              </i>
            </button>
          ))}
      </div>
    </footer>
  );
}

function TaskRow({ id }: { id: string }) {
  const t = tasks.value.find((x) => x.id === id)!;
  const elapsed = useElapsed(t.started);
  return (
    <div class="task">
      <span class="spin" />
      <b>{t.title}</b>
      <span>{t.status}</span>
      <span class="dim mono">{elapsed}</span>
      <Btn icon="x" tip="İzlemeyi bırak. Gönderilmiş iş Higgsfield'de sürer" onClick={t.cancel} />
    </div>
  );
}

export function Status() {
  return (
    <div class="status" aria-live="polite">
      {tasks.value.map((t) => (
        <TaskRow key={t.id} id={t.id} />
      ))}
      {toasts.value.map((t) => (
        <div class={`toast ${t.kind}`} key={t.id} role={t.kind === 'error' ? 'alert' : 'status'}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function StorageNote() {
  if (storage.value !== 'none') return null;
  return (
    <span class="storagenote" data-tip="Bu görünüm tarayıcı deposuna izin vermiyor. Sekme kapanınca proje gider">
      Proje kaydedilmiyor
    </span>
  );
}
