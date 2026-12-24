// Shared UI pieces: icons, buttons with tooltips, form controls and the
// button that shows a real quoted price before a paid operation.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren, JSX } from 'preact';
import { quoteImage, quoteVideo } from '../hf/tools';
import { credits, PriceChanged } from '../app/ops';
import { writeFailure } from '../app/persist';
import { locked, toast } from '../app/store';

const PATHS: Record<string, string> = {
  move: 'M12 2v20M2 12h20M12 2l-3 3M12 2l3 3M12 22l-3-3M12 22l3-3M2 12l3-3M2 12l3 3M22 12l-3-3M22 12l-3 3',
  hand: 'M8 13V5.5a1.5 1.5 0 0 1 3 0V11M11 11V4a1.5 1.5 0 0 1 3 0v7M14 11V5.5a1.5 1.5 0 0 1 3 0V12M17 12V8.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-2a6 6 0 0 1-5-2.7L4.3 14a1.5 1.5 0 0 1 2.4-1.8L8 13.5',
  object: 'M5 3l4 14 2.5-5.5L17 9zM14 14l5 5M15 3v2M21 9h-2M19.5 4.5L18 6',
  brush: 'M18.4 2.6a2 2 0 0 1 2.9 2.9L12 14.8 9.2 12zM9.2 12a4 4 0 0 0-5 3.9c0 1.6-1 2.8-2.2 3.3 1 1.2 2.6 1.8 4.2 1.8a5 5 0 0 0 5-5c0-.4 0-.8-.2-1.2',
  rect: 'M4 4h3M10 4h4M17 4h3v3M20 10v4M20 17v3h-3M14 20h-4M7 20H4v-3M4 14v-4M4 7V4',
  lasso: 'M7 22a5 5 0 0 1-2-4M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1M5 16a2 2 0 1 0 4 0 2 2 0 0 0-4 0',
  text: 'M4 7V5h16v2M12 5v14M9 19h6',
  scene: 'M3 20l5.5-8 4 5 3-4L21 20zM17 5a2 2 0 1 0 .01 0',
  expand: 'M9 3H3v6M15 3h6v6M9 21H3v-6M15 21h6v-6M8 8h8v8H8z',
  compare: 'M12 3v18M4 6h5v12H4zM15 6h5v12h-5',
  refs: 'M4 5h10v10H4zM8 19h12V9M7 12l2.5-3 2 2.5 1.5-1.5L14 12',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  projects: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  export: 'M12 3v12M7 10l5 5 5-5M4 20h16',
  play: 'M7 4l13 8-13 8z',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  plug: 'M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  eyeOff: 'M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.9M6.5 6.6C3.7 8.5 2 12 2 12s3.5 7 10 7a10 10 0 0 0 4-.9M9.9 9.9a3 3 0 0 0 4.2 4.2',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
  unlock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 7.5-2',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  merge: 'M4 4h16v6H4zM12 12v4M9.5 14l2.5 2.5 2.5-2.5M4 18h16v2H4z',
  center: 'M12 3v5M12 16v5M3 12h5M16 12h5M12 10.5a1.5 1.5 0 1 0 .01 0',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  x: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  refresh: 'M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  upload: 'M12 16V5M7 9l5-5 5 5M5 20h14',
  image: 'M4 5h16v14H4zM4 16l4.5-5 3.5 4 2.5-2.5L20 17M15 9.5a1 1 0 1 0 .01 0',
  film: 'M4 4h16v16H4zM8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4',
  wand: 'M4 20L16 8M14 6l4 4M18 3v3M21 6h-3M7 4v2M8 5H6M20 14v2M21 15h-2',
  split: 'M12 3v18M7 8l-4 4 4 4M17 8l4 4-4 4',
  sides: 'M3 5h8v14H3zM13 5h8v14h-8',
  diff: 'M12 4a8 8 0 1 0 0 16zM12 4a8 8 0 0 1 0 16',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.5',
  alignL: 'M4 6h16M4 12h10M4 18h13',
  alignC: 'M4 6h16M7 12h10M5.5 18h13',
  alignR: 'M4 6h16M10 12h10M7 18h13',
  panel: 'M4 5h16v14H4zM15 5v14',
  strip: 'M4 5h16v14H4zM4 14h16',
  coin: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 0 1 5 0c0 2.5-5 2-5 5a2.5 2.5 0 0 0 5 0M12 6v1.5M12 16.5V18',
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}

export const fmtCredits = (n: number) => n.toLocaleString('tr-TR', { maximumFractionDigits: 2 });

type BtnProps = {
  tip?: string;
  keys?: string;
  active?: boolean;
  icon?: string;
  kind?: 'ghost' | 'solid' | 'accent' | 'danger';
  children?: ComponentChildren;
} & Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'icon' | 'kind'> & { disabled?: boolean };

/** Why projects are not being kept, for the places that say so while `storage` is 'none'. */
export const storageLoss = () =>
  writeFailure.value === 'full' ? 'Tarayıcı deposunda yer kalmadı' : writeFailure.value ? 'Tarayıcı deposuna yazılamadı' : 'Bu görünüm tarayıcı deposuna izin vermiyor';

/** Button. `tip` and `keys` feed the shared tooltip (name plus shortcut). */
export function Btn({ tip, keys, active, icon, kind = 'ghost', children, class: cls, ...rest }: BtnProps) {
  return (
    <button type="button" {...rest} class={`btn ${kind} ${active ? 'on' : ''} ${children ? '' : 'sq'} ${cls ?? ''}`} data-tip={tip} data-keys={keys} aria-label={tip} aria-pressed={active}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

/** One tooltip element for the whole app, driven by data-tip / data-keys attributes. */
export function Tooltips() {
  const [tip, setTip] = useState<{ text: string; keys: string; x: number; y: number; pos: 'above' | 'below' | 'side' } | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = (e: Event) => {
      // A finger has no hover; a tooltip there would only show up after the tap it explains.
      if ((e as PointerEvent).pointerType === 'touch') return;
      const el = (e.target as HTMLElement).closest?.('[data-tip]') as HTMLElement | null;
      clearTimeout(timer);
      if (!el || !el.dataset.tip) return setTip(null);
      timer = setTimeout(() => {
        const r = el.getBoundingClientRect();
        const side = el.dataset.tipSide;
        if (side === 'right') setTip({ text: el.dataset.tip!, keys: el.dataset.keys ?? '', x: r.right + 8, y: r.top + r.height / 2, pos: 'side' });
        else {
          const below = r.top < 60;
          setTip({ text: el.dataset.tip!, keys: el.dataset.keys ?? '', x: Math.min(window.innerWidth - 90, Math.max(90, r.left + r.width / 2)), y: below ? r.bottom + 6 : r.top - 6, pos: below ? 'below' : 'above' });
        }
      }, 350);
    };
    const out = () => {
      clearTimeout(timer);
      setTip(null);
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerdown', out);
    document.addEventListener('keydown', out);
    return () => {
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerdown', out);
      document.removeEventListener('keydown', out);
    };
  }, []);
  if (!tip) return null;
  return (
    <div class={`tooltip ${tip.pos}`} style={{ left: `${tip.x}px`, top: `${tip.y}px` }} role="tooltip">
      {tip.text}
      {tip.keys && <kbd>{tip.keys}</kbd>}
    </div>
  );
}

/** Marks a region that changes the picture as untouchable while an operation holds the picture. */
export const frozen = () => (locked.value ? ({ inert: true } as Record<string, unknown>) : {});

export function Section({ title, children, action, hold }: { title: string; children: ComponentChildren; action?: ComponentChildren; /** Its controls change the picture. */ hold?: boolean }) {
  return (
    <section class="sec" {...(hold ? frozen() : {})}>
      <header>
        <h3>{title}</h3>
        {action}
      </header>
      {children}
    </section>
  );
}

export function Field({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <label class="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Slider({ label, value, min, max, step = 1, unit = '', onInput, onDone }: { label: string; value: number; min: number; max: number; step?: number; unit?: string; onInput: (v: number) => void; onDone?: () => void }) {
  // The number beside the slider can be clicked and typed over.
  const [typed, setTyped] = useState<string | null>(null);
  const whole = Number.isInteger(step);
  const shown = whole ? String(Math.round(value)) : value.toFixed(1);
  // Leaving the field applies the value once; Escape, or an apply that already ran, makes the blur that follows do nothing.
  const closed = useRef(false);
  const apply = () => {
    if (typed == null || closed.current) return;
    closed.current = true;
    const n = Number(typed.replace(',', '.').replace(/[^0-9.-]/g, ''));
    setTyped(null);
    if (!/\d/.test(typed) || !Number.isFinite(n)) return;
    // The slider only knows values on its step, so a typed one goes to the nearest.
    onInput(Math.min(max, Math.max(min, min + Math.round((n - min) / step) * step)));
    onDone?.();
  };
  return (
    <div class="field slider">
      <span>{label}</span>
      <input type="range" aria-label={label} min={min} max={max} step={step} value={value} onInput={(e) => onInput(Number(e.currentTarget.value))} onChange={onDone} />
      {typed != null ? (
        <input
          class="num"
          type="text"
          inputMode="decimal"
          aria-label={`${label} değeri`}
          value={typed}
          ref={(el) => {
            if (el && document.activeElement !== el) {
              el.focus();
              el.select();
            }
          }}
          onInput={(e) => setTyped(e.currentTarget.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') apply();
            else if (e.key === 'Escape') {
              closed.current = true;
              setTyped(null);
            }
          }}
          onBlur={apply}
        />
      ) : (
        <button type="button" class="num" data-tip="Değer yazmak için tıkla" aria-label={`${label} değeri, ${shown}`} onClick={() => ((closed.current = false), setTyped(shown))}>
          {unit === '%' ? '%' : ''}
          {shown}
          {unit === '%' ? '' : unit}
        </button>
      )}
    </div>
  );
}

export function Segmented<T extends string | number>({ value, options, onChange }: { value: T; options: { value: T; label: string; tip?: string }[]; onChange: (v: T) => void }) {
  return (
    <div class="seg" role="group">
      {options.map((o) => (
        <button type="button" class={o.value === value ? 'on' : ''} aria-pressed={o.value === value} data-tip={o.tip} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface QuoteReq {
  kind: 'image' | 'video';
  params: Record<string, unknown>;
  count: number;
}

const quoteCache = new Map<string, { at: number; credits: number }>();

async function unitPrice(r: QuoteReq): Promise<number> {
  const key = r.kind + JSON.stringify(r.params);
  const hit = quoteCache.get(key);
  if (hit && Date.now() - hit.at < 120000) return hit.credits;
  const q = await (r.kind === 'image' ? quoteImage : quoteVideo)(r.params);
  quoteCache.set(key, { at: Date.now(), credits: q.credits });
  return q.credits;
}

/**
 * The only way a paid operation starts. It asks Higgsfield for the price of
 * the exact request, shows it on the button, and runs only on a click. With no
 * verified price the button stays disabled: no price is ever made up.
 */
export function CostButton({
  requests,
  label,
  disabled,
  kind = 'accent',
  tip,
  side,
  onRun,
}: {
  requests: QuoteReq[] | null;
  label: string;
  /** Why the operation cannot run yet. Shown as a tooltip, and as a message when the button is pressed anyway. */
  disabled?: string | false;
  kind?: 'accent' | 'solid';
  /** What the button does, when its label alone leaves that open. */
  tip?: string;
  /** The operation leaves the picture alone (a video, an export file), so it can start while another one runs. */
  side?: boolean;
  /** Gets the quoted price of one result per request, and the number of results that price was shown for. */
  onRun: (units: number[], counts: number[]) => Promise<unknown>;
}) {
  const [quoted, setQuoted] = useState<{ key: string; units: number[] } | null>(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [nonce, setNonce] = useState(0);
  const key = requests ? JSON.stringify(requests) : '';
  const seq = useRef(0);
  // The request the button stands for right now; a run that started on an earlier one must not write its price here.
  const keyNow = useRef(key);
  keyNow.current = key;
  useEffect(() => {
    setQuoted(null);
    setError('');
    if (!requests) return;
    const mine = ++seq.current;
    const timer = setTimeout(async () => {
      try {
        const u = await Promise.all(requests.map(unitPrice));
        if (seq.current === mine) setQuoted({ key, units: u });
      } catch (e: any) {
        if (seq.current === mine) setError(e?.message ?? 'Maliyet doğrulanamadı.');
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [key, nonce]);

  // Prices belong to one exact request; a quote for an earlier request is never shown for a new one.
  const units = quoted && quoted.key === key ? quoted.units : null;
  const total = units && requests ? units.reduce((s, u, i) => s + u * requests[i].count, 0) : null;
  const bal = credits.value.value;
  const short = total != null && bal != null && total > bal;
  const busy = running || (!side && locked.value);
  const blocked = disabled || (short ? `Bakiye yetersiz (${fmtCredits(total!)} kredi gerekiyor)` : '');

  const run = async () => {
    if (blocked) return toast(blocked);
    if (!units || !requests || busy) return;
    setRunning(true);
    try {
      await onRun(units, requests.map((r) => r.count));
      // A side operation hands the button back as soon as its job is on its way. The price is asked again first,
      // so a second job is approved on a price shown for it, not on a click that was meant for the first.
      if (side) {
        for (const r of requests) quoteCache.delete(r.kind + JSON.stringify(r.params));
        setNonce((n) => n + 1);
      }
    } catch (e: any) {
      if (e instanceof PriceChanged || e?.name === 'PriceChanged') {
        // The refused price is the exact one for what would be sent (references and frames included),
        // so a button for a single request shows it for the next click. Otherwise the prices are asked again.
        if (requests.length === 1 && typeof e.credits === 'number' && keyNow.current === key) setQuoted({ key, units: [e.credits] });
        else {
          quoteCache.clear();
          setNonce((n) => n + 1);
        }
        toast('Fiyat değişti. Yeni fiyatı görüp tekrar onayla.', 'error');
      } else toast(e?.message ?? String(e), 'error');
    } finally {
      setRunning(false);
    }
  };

  if (error)
    return (
      <div class="cost" data-tip={error}>
        <button type="button" class={`btn ${kind} wide`} disabled>
          Maliyet doğrulanamadı
        </button>
        <Btn icon="refresh" tip="Maliyeti yeniden sor" onClick={() => setNonce((n) => n + 1)} />
      </div>
    );
  // The button always says what it does and what it costs. Why it cannot run is in the tooltip.
  const text = !requests ? label.charAt(0).toLocaleUpperCase('tr') + label.slice(1) : `${total == null ? '…' : fmtCredits(total)} krediye ${label}`;
  return (
    <div class="cost" data-tip={blocked || tip || undefined}>
      <button type="button" class={`btn ${kind} wide ${blocked ? 'blocked' : ''}`} disabled={!blocked && (!units || busy)} aria-disabled={!!blocked} onClick={run}>
        {text}
      </button>
    </div>
  );
}

export function Dialog({ title, onClose, children, wide, footer }: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean; footer?: ComponentChildren }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [onClose]);
  return (
    <div class="scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class={`dialog ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <Btn icon="x" tip="Kapat" keys="Esc" onClick={onClose} />
        </header>
        <div class="body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}

/** Hidden file input opened by a button. */
export function pickFiles(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

export function useElapsed(started: number): string {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.round((Date.now() - started) / 1000));
  return s < 60 ? `${s} sn` : `${Math.floor(s / 60)} dk ${s % 60} sn`;
}
