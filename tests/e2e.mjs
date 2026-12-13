// End-to-end run of the built artifact against the mock backend, in a real
// browser. Usage: node tests/e2e.mjs [direct|csp|content] (see tests/run.sh).
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const MODE = process.argv[2] ?? 'direct';
const BASE = process.env.BASE ?? 'http://127.0.0.1:5299';
// These tests press paid buttons. They only run against an instance that cannot reach a real account.
{
  const state = await (await fetch(`${BASE}/dev/state`)).json().catch(() => null);
  if (!state?.mockOnly || state.backend !== 'mock') {
    console.error('Refusing to run: the harness at ' + BASE + ' is not a mock-only test instance. Use tests/run.sh.');
    process.exit(2);
  }
}
const SHOTS = process.env.SHOTS ?? '/shots';
mkdirSync(SHOTS, { recursive: true });
const query = MODE === 'csp' ? '?csp=1&payload=structured' : MODE === 'content' ? '?csp=1&payload=content' : '?payload=structured';

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
// File names the app asks to upload, read off the connector calls.
const uploads = [];
page.on('request', (r) => {
  if (!r.url().endsWith('/dev/mcp')) return;
  for (const m of (r.postData() ?? '').matchAll(/"filename":"([^"]+)"/g)) uploads.push(m[1]);
  if (/"prompt":/.test(r.postData() ?? '')) lastPrompt = r.postData();
  const body = r.postData() ?? '';
  if (/"prompt":/.test(body)) prompts.push(body);
  if (/"tool":"estimate_video_cost"/.test(body)) videoQuotes.push(body);
  if (/python3 -I \S+ part /.test(body)) sandboxCalls.part++;
  if (/python3 -I \S+ sheet /.test(body)) sandboxCalls.sheet++;
});
// Every request that carried a prompt, and every video price asked.
const prompts = [];
const videoQuotes = [];
/** The parameters of the last generation request. */
const lastParams = () => JSON.parse(lastPrompt).input.requests[0].params;
/** Brightness of the top left pixel of the mask the last request carried, read back from the mock's store. */
const maskCorner = async () => {
  const id = lastParams().medias.find((m) => m.role === 'mask')?.value;
  const res = id ? await fetch(`${BASE.replace(/:\d+$/, ':5298')}/mock-cdn/u-${id}.png`) : null;
  if (!res?.ok) return NaN;
  const png = Buffer.from(await res.arrayBuffer());
  return page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    return g.getImageData(0, 0, 1, 1).data[0];
  }, png.toString('base64'));
};
/** Pastes a small picture, the way a browser hands over a copied image. */
const paste = (w = 320, h = 200) =>
  page.evaluate(async ([w, h]) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = '#c02a5a';
    g.fillRect(0, 0, w, h);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    // Like a real paste, it goes to whatever has focus.
    (document.activeElement ?? window).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
  }, [w, h]);
const sandboxCalls = { part: 0, sheet: 0 };
let lastPrompt = '';
page.on('console', (m) => {
  if (m.type() === 'error' && !/Content Security Policy|Failed to load resource|net::ERR/.test(m.text())) errors.push('console: ' + m.text());
});

const shot = (name) => page.screenshot({ path: `${SHOTS}/${MODE}-${name}.png` });
const idle = async (timeout = 90000) => {
  await page.waitForTimeout(250);
  await page.waitForFunction(() => !document.querySelector('.task'), null, { timeout });
  await page.waitForTimeout(200);
};
const versions = () => page.locator('.strip .ver').count();
const creditsText = () => page.locator('.credits').innerText();
/** Screen position of an image point, given the image is fitted in the workspace. */
const at = async (px, py, w = 1152, h = 864) => {
  const box = await page.locator('.workspace').boundingBox();
  // Same fit as the app: 28 px around, 52 px kept free at the bottom.
  const zoom = Math.min((box.width - 56) / w, (box.height - 80) / h, 8);
  return { x: box.x + (box.width - w * zoom) / 2 + px * zoom, y: box.y + 28 + (box.height - 80 - h * zoom) / 2 + py * zoom };
};
const cost = (label) => page.locator('.cost button', { hasText: label });
const run = async (label) => {
  const b = cost(label);
  await b.waitFor({ timeout: 15000 });
  await page.waitForFunction((l) => [...document.querySelectorAll('.cost button')].some((x) => x.textContent.includes(l) && /krediye/.test(x.textContent) && !x.disabled), label, { timeout: 15000 });
  const text = await b.innerText();
  await b.click();
  await idle();
  return text;
};

try {
  await page.goto(`${BASE}/artifact${query}`);
  await page.waitForFunction(() => /kredi/.test(document.querySelector('.credits')?.textContent ?? ''), null, { timeout: 15000 });
  check('balance is read from the connector', /\d/.test(await creditsText()), await creditsText());
  await shot('01-empty');

  // Open from the account library.
  await page.click('.welcome .btn.accent');
  await page.waitForSelector('.libgrid .tile', { timeout: 20000 });
  if (MODE !== 'direct') await page.waitForSelector('.libgrid .sprite', { timeout: 30000 });
  await shot('02-open');
  if (MODE !== 'direct') {
    // Thumbnails are kept for the page's life: reopening the dialog asks for no new sheet.
    const sheets = sandboxCalls.sheet;
    await page.keyboard.press('Escape');
    await page.waitForSelector('.libgrid', { state: 'detached' });
    await page.click('.welcome .btn.accent');
    await page.waitForSelector('.libgrid .sprite', { timeout: 5000 });
    await page.waitForTimeout(500);
    check('reopening the library reuses its thumbnails', sandboxCalls.sheet === sheets, `${sandboxCalls.sheet - sheets} new sheet calls`);
  }
  const parts = sandboxCalls.part;
  // The fixture is the oldest item, so it is the last tile.
  await page.locator('.libgrid .tile').last().click();
  await page.waitForSelector('.strip .ver', { timeout: 60000 });
  await idle();
  check('image opens from the account library', (await versions()) === 1);
  if (MODE !== 'direct') check('opening reads native image bands, not text chunks', sandboxCalls.part === parts, `${sandboxCalls.part - parts} part calls`);
  check('document size is shown', /1152×864/.test(await page.locator('.corner').innerText()));
  await page.waitForTimeout(400);
  await shot('03-opened');

  // Smart selection of the can by one click, then removal.
  await page.keyboard.press('w');
  const can = await at(560, 470);
  await page.mouse.click(can.x, can.y);
  await idle();
  check('click selects an object', await page.locator('h3', { hasText: 'Seçili alan' }).isVisible());
  // With something selected the next stroke adds to it instead of replacing it.
  check('a second stroke adds to the selection by default', await page.locator('.seg button.on', { hasText: 'Ekle' }).isVisible());
  // Undo steps back through the selection first and leaves the photo alone.
  const area = page.locator('h3', { hasText: 'Seçili alan' });
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(200);
  check('undo takes back the selection', !(await area.isVisible()) && (await versions()) === 1);
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(200);
  check('redo brings the selection back', await area.isVisible());
  // The price shows before the shot, which also serves as the README picture.
  await page.waitForFunction(() => [...document.querySelectorAll('.cost button')].some((x) => /\d krediye kaldır/.test(x.textContent)), null, { timeout: 15000 });
  await page.mouse.move(5, 895);
  await page.waitForTimeout(300);
  await shot('04-selected');
  const before = parseFloat((await creditsText()).replace(',', '.'));
  const label = await run('kaldır');
  check('price is on the button before running', /0,5 krediye kaldır/.test(label), label);
  check('regional edit adds a version', (await versions()) === 2);
  check('the selection is gone after the edit', !(await area.isVisible()));
  await page.waitForFunction((b) => parseFloat(document.querySelector('.credits').textContent.replace(',', '.')) < b, before, { timeout: 10000 }).catch(() => {});
  check('balance drops by the quoted price', Math.abs(before - parseFloat((await creditsText()).replace(',', '.')) - 0.5) < 0.001, await creditsText());
  await shot('05-removed');

  // Compare views are local. The pixel difference must stay inside the edited area.
  await page.keyboard.press('Control+d');
  await page.keyboard.press('c');
  await page.locator('.seg button', { hasText: 'Sürgü' }).click();
  await page.waitForTimeout(500);
  await shot('06-slider');
  await page.locator('.seg button', { hasText: 'Yan yana' }).click();
  await page.waitForTimeout(400);
  await shot('07-side');
  await page.locator('.seg button', { hasText: 'Fark' }).click();
  await page.waitForSelector('.stat', { timeout: 15000 });
  const stat = await page.locator('.stat').innerText();
  const pct = parseFloat(stat.replace(/[^0-9,]/g, '').replace(',', '.'));
  check('pixels outside the selection are untouched', pct > 0.2 && pct < 30, stat);
  await shot('08-diff');
  await page.locator('.seg button', { hasText: 'Kapalı' }).click();

  // Undo and redo.
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  check('undo goes back to the original', (await page.locator('.strip .ver.on span').innerText()) === 'Orijinal');
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(300);
  check('redo returns to the edit', (await page.locator('.strip .ver.on span').innerText()) !== 'Orijinal');

  // Branch: go back to the original and make a different edit from there.
  await page.locator('.strip .ver').first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press('m');
  const a = await at(700, 300), b = await at(1000, 700);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
  await page.locator('.chips button', { hasText: 'Renk' }).click();
  await page.locator('.btn', { hasText: 'Ücretsiz boya' }).click();
  await page.waitForTimeout(800);
  check('free local recolour makes a version without credits', (await versions()) === 2 && (await page.locator('.strip .branch').count()) === 1);
  await shot('09-recolor-branch');

  // Layers: separate the selected object from the background.
  await page.keyboard.press('Control+d');
  await page.keyboard.press('w');
  check('an empty selection starts from a new one again', await page.locator('.seg button.on', { hasText: 'Yeni' }).isVisible());
  // Adding to everything would do nothing, so selecting all keeps the next stroke a new selection.
  await page.keyboard.press('Control+a');
  check('select all keeps the next stroke a new selection', await page.locator('.seg button.on', { hasText: 'Yeni' }).isVisible());
  await page.keyboard.press('Control+d');
  const glass = await at(880, 520);
  await page.mouse.click(glass.x, glass.y);
  await idle();
  const sep = await run('katmanlara ayır');
  check('layer separation quotes a price', /krediye katmanlara ayır/.test(sep), sep);
  check('separation yields an object layer and a background', (await page.locator('.layers li').count()) === 2);
  // Dragging a layer is local and instant.
  await page.keyboard.press('v');
  const creditsBeforeDrag = await creditsText();
  await page.mouse.move(glass.x, glass.y);
  await page.mouse.down();
  await page.mouse.move(glass.x - 180, glass.y - 60, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  check('dragging a layer costs nothing', (await creditsText()) === creditsBeforeDrag);
  // The number beside a slider takes a typed value, and undo works while the slider still has focus.
  const nTyped = await versions();
  await page.locator('.field.slider', { hasText: 'Açı' }).locator('button.num').click();
  await page.keyboard.type('45');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  check('a typed value sets the slider', (await page.locator('.field.slider', { hasText: 'Açı' }).locator('.num').innerText()) === '45°' && (await versions()) === nTyped + 1);
  // Escape drops a half-typed value instead of applying it.
  await page.locator('.field.slider', { hasText: 'Açı' }).locator('button.num').click();
  await page.keyboard.type('90');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(900);
  check('Escape cancels a typed value', (await page.locator('.field.slider', { hasText: 'Açı' }).locator('.num').innerText()) === '45°' && (await versions()) === nTyped + 1);
  await page.locator('.field.slider', { hasText: 'Açı' }).locator('input[type=range]').focus();
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(400);
  check('undo works with a slider focused', (await page.locator('.field.slider', { hasText: 'Açı' }).locator('.num').innerText()) === '0°');
  // Back to a straight history for the steps that follow.
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(300);
  await page.locator('.field.slider', { hasText: 'Açı' }).locator('button.num').click();
  await page.keyboard.type('0');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  await shot('10-layers');

  // An existing layer turns into a selection with one click, which opens the area tools for it.
  await page.locator('.btn', { hasText: 'Katmanı seç' }).click();
  await idle();
  check('a layer can be selected as an area without drawing', await page.locator('h3', { hasText: 'Seçili alan' }).isVisible());
  await page.keyboard.press('Control+d');

  // The dragged layer can be relit for its new place; that is a paid, approved step.
  const nSettle = await versions();
  const settle = await run('sahneye oturt');
  check('settling a moved layer quotes a price and adds a version', /krediye sahneye oturt/.test(settle) && (await versions()) === nSettle + 1 && (await page.locator('.layers li').count()) === 3, settle);
  await shot('10a-settled');

  // With layers showing over the photo, a whole-photo separation is refused before anything is spent.
  const beforeRefusal = await creditsText();
  await run('katmanlara ayır');
  const refusal = await page.locator('.toast.error').last().innerText().catch(() => '');
  check('separation is refused while other layers cover the photo', /üstünde başka katmanlar var/.test(refusal) && (await creditsText()) === beforeRefusal, refusal);

  // Without a selection every object the cutout holds becomes its own layer.
  await page.locator('.strip .ver').first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+d');
  await run('katmanlara ayır');
  check('separation without a selection splits every object', (await page.locator('.layers li').count()) === 3, String(await page.locator('.layers li').count()));
  await shot('10b-objects');

  // Several layers picked in the panel are hidden, shown and deleted together.
  const rows = page.locator('.layers li');
  await rows.nth(0).click();
  await rows.nth(1).click({ modifiers: ['Control'] });
  check('ctrl+click picks several layers', /2 katman seçili/.test(await page.locator('.layers h3').innerText()), await page.locator('.layers h3').innerText());
  await rows.nth(0).locator('.btn').first().click();
  await page.waitForTimeout(300);
  check('the eye hides every picked layer', (await page.locator('.layers li .btn[aria-label="Seçili katmanları göster"]').count()) === 2);
  await shot('10c-picked');
  await rows.nth(1).locator('.btn').first().click();
  await page.waitForTimeout(300);
  check('the eye shows them again', (await page.locator('.layers li .btn[aria-label="Seçili katmanları gizle"]').count()) === 2);
  // A locked layer in the pick stays.
  await rows.nth(0).locator('.btn').last().click();
  await page.waitForTimeout(300);
  await page.locator('.layers header .btn[aria-label="Seçili katmanları sil"]').click();
  await page.waitForTimeout(300);
  check('delete skips a locked layer in the pick', (await rows.count()) === 2 && (await rows.nth(0).locator('.btn[aria-label="Kilidi aç"]').count()) === 1, String(await rows.count()));
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  await rows.nth(0).locator('.btn').last().click();
  await page.waitForTimeout(300);
  await rows.nth(0).click();
  await rows.nth(1).click({ modifiers: ['Control'] });
  await page.locator('.layers header .btn[aria-label="Seçili katmanları sil"]').click();
  await page.waitForTimeout(300);
  check('delete removes every picked layer and keeps the rest', (await rows.count()) === 1 && /Katmanlar/.test(await page.locator('.layers h3').innerText()) && (await page.locator('.layers li.on').count()) === 1, String(await rows.count()));
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  check('undo brings the deleted layers back', (await rows.count()) === 3, String(await rows.count()));

  // Text layer with Turkish characters.
  await page.keyboard.press('t');
  await page.locator('.btn', { hasText: 'Metin ekle' }).click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('ŞEFTALİ değil VİŞNE ığüşöç');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  check('text layer keeps Turkish characters', (await page.locator('.sec textarea').first().inputValue()) === 'ŞEFTALİ değil VİŞNE ığüşöç');
  await shot('11-text');

  // Settling a text layer asks for the lettering to become part of the scene, with its exact wording.
  const nText = await page.locator('.layers li').count();
  await page.keyboard.press('v');
  await run('sahneye oturt');
  check('settling a text layer sends its wording and hides the flat text', /flat graphic/.test(lastPrompt) && lastPrompt.includes('ŞEFTALİ değil VİŞNE ığüşöç') && (await page.locator('.layers li').count()) === nText + 1 && (await page.locator('.layers li .btn[aria-label="Göster"]').count()) === 1, lastPrompt.slice(0, 200));
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  await page.keyboard.press('t');

  // Replace printed text inside a marked area.
  const t1 = await at(450, 525), t2 = await at(705, 620);
  await page.mouse.move(t1.x, t1.y);
  await page.mouse.down();
  await page.mouse.move(t2.x, t2.y, { steps: 4 });
  await page.mouse.up();
  await page.fill('input[placeholder^="Yeni yazı"]', 'VİŞNE');
  await run('yazıyı değiştir');
  const after = await page.locator('.strip .ver.on span').innerText();
  check('printed text replacement runs on the marked area', /Yazı/.test(after), after);
  check('the default model gets a mask that is black outside the area', (await maskCorner()) < 40, String(await maskCorner()));

  // Scene tools.
  await page.keyboard.press('Control+d');
  await page.keyboard.press('s');
  await page.locator('.field', { hasText: 'Günün saati' }).locator('select').selectOption({ label: 'Altın saat' });
  const n1 = await versions();
  await run('sahneyi değiştir');
  check('scene change makes a new version', (await versions()) === n1 + 1);
  await run('arka planı kaldır');
  check('background removal makes a new version', (await versions()) === n1 + 2);
  await shot('12-cutout');
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);

  // Expand to 16:9 without losing the frame.
  await page.keyboard.press('e');
  await page.locator('.chips button', { hasText: /^16:9$/ }).click();
  await page.waitForTimeout(300);
  await shot('13-expand-plan');
  await run('genişlet');
  check('expanding changes the frame to 16:9', /1536×864/.test(await page.locator('.corner').innerText()), await page.locator('.corner').innerText());
  // The model rejected a frame with an alpha channel, so the frame must go out as an opaque JPEG.
  const frame = uploads.filter((n) => n.startsWith('mercek-kadraj')).at(-1);
  check('the expand frame is uploaded opaque', /\.jpg$/.test(frame ?? ''), frame);
  await shot('14-expanded');

  // Variants: two options, pick one.
  await page.keyboard.press('s');
  await page.locator('.seg button', { hasText: /^2$/ }).first().click();
  await page.locator('.field', { hasText: 'Mevsim' }).locator('select').selectOption({ label: 'Kış' });
  const b2 = cost('sahneyi değiştir');
  await page.waitForFunction(() => [...document.querySelectorAll('.cost button')].some((x) => /krediye sahneyi/.test(x.textContent) && !x.disabled), null, { timeout: 15000 });
  const two = await b2.innerText();
  check('total price covers both options', /^1,5 krediye/.test(two) || /^1 krediye/.test(two), two);
  await b2.click();
  await idle();
  // Both options arrive as layers: the first shows, the second covers it once its eye is on.
  const names = await page.locator('.layers li .lname').allInnerTexts();
  check('two options arrive as layers', names.join('|') === 'Seçenek 2|Seçenek 1' && (await page.locator('.layers li').first().locator('.btn[aria-label="Göster"]').count()) === 1, names.join('|'));
  await page.locator('.layers li').first().locator('.btn').first().click();
  await page.waitForTimeout(400);
  check('showing one option hides the other', (await page.locator('.layers li').first().locator('.btn[aria-label="Gizle"]').count()) === 1 && (await page.locator('.layers li').nth(1).locator('.btn[aria-label="Göster"]').count()) === 1 && (await page.locator('.layers li.on .lname').innerText()) === 'Seçenek 2');
  // Deleting the option that shows brings the other one up instead of leaving an empty picture.
  await page.locator('.layers header .btn[aria-label="Katmanı sil"]').click();
  await page.waitForTimeout(400);
  check('deleting the shown option shows its sibling', (await page.locator('.layers li').count()) === 1 && (await page.locator('.layers li .btn[aria-label="Gizle"]').count()) === 1);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(400);
  // The bottom strip can be put away and brought back.
  await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(300);
  check('the versions strip can be hidden', (await page.locator('.history').count()) === 0);
  await page.locator('.corner .btn[aria-label="Sürümleri göster"]').click();
  await page.waitForTimeout(300);
  check('and shown again', await page.locator('.history').isVisible());
  await shot('15-variants');
  await page.locator('.seg button', { hasText: /^1$/ }).first().click();

  // Video.
  await page.locator('.topbar .btn', { hasText: 'Canlandır' }).click();
  // With everything on automatic the button works without a prompt; the controls add their wording and an end frame.
  const free = await page.waitForFunction(() => [...document.querySelectorAll('.dialog .cost button')].some((x) => /krediye canlandır/.test(x.textContent) && !x.disabled && x.getAttribute('aria-disabled') !== 'true'), null, { timeout: 15000 }).then(() => true, () => false);
  check('video needs no prompt on automatic', free);
  // Nothing ends the clip unless it is picked.
  const frames = page.locator('.dialog .frames');
  check('no end frame is set to begin with', (await frames.locator('button[aria-pressed="true"]').innerText()) === 'Yok');
  await page.fill('.dialog textarea', 'buz küpleri erir');
  await page.locator('.dialog .field', { hasText: 'Kamera' }).locator('select').selectOption({ label: 'Yaklaş' });
  await page.locator('.dialog .field', { hasText: 'Tempo' }).locator('button', { hasText: 'Sakin' }).click();
  await frames.locator('button:has(img)').first().click();
  await page.fill('.dialog input[aria-label="Ses tarifi"]', 'buz şıngırtısı');
  await shot('16-animate');
  const vlabel = await run('canlandır');
  check('video price is quoted', /krediye canlandır/.test(vlabel), vlabel);
  check('video controls reach the request', ['buz küpleri erir', 'pushes in', 'slow and gentle', 'Sound: buz şıngırtısı', '"role":"start_image"', '"role":"end_image"'].every((x) => lastPrompt.includes(x)), lastPrompt.slice(0, 400));
  // The clip is made beside the editor. When it is done it is listed in the dialog and opens with a click.
  const clips = page.locator('.dialog .clips .ver');
  check('a finished clip is listed in the dialog', (await clips.count()) === 1);
  await clips.last().click();
  await page.waitForSelector('video.videobox', { timeout: 120000 });
  const playable = await page.evaluate(
    () => new Promise((r) => {
      const v = document.querySelector('video.videobox');
      if (v.readyState >= 1) return r(v.duration > 0);
      v.onloadedmetadata = () => r(v.duration > 0);
      v.onerror = () => r(false);
      setTimeout(() => r(false), 20000);
    }),
  );
  check('video plays inside the app', playable);
  await shot('17-video');
  // Another video model: its own controls, its own parameters, and what it cannot do is said.
  const vmodel = page.locator('.dialog .field', { hasText: 'Video modeli' }).locator('select');
  await vmodel.selectOption('veo3_1');
  check('a model that cannot extend or edit a clip says so', /uzatamıyor/.test(await page.locator('.dialog .warn').innerText().catch(() => '')));
  await page.locator('.dialog .btn', { hasText: 'Fotoğraftan yeni video' }).click();
  const veo = page.locator('.dialog .pane').last();
  check('the video controls follow the model', (await veo.locator('.field', { hasText: 'Kalite' }).count()) === 1 && (await veo.locator('.field', { hasText: 'Ses' }).count()) === 0 && (await page.locator('.dialog .field', { hasText: 'Son kare' }).count()) === 0 && (await page.locator('.dialog .field', { hasText: 'Referans görseller' }).count()) === 0 && (await veo.locator('.field', { hasText: 'Süre' }).locator('button').allInnerTexts()).join() === '4 sn,6 sn,8 sn');
  await shot('17a-veo');
  await run('canlandır');
  const vp = lastParams();
  check('the video request is built for the chosen model', vp.model === 'veo3_1' && vp.quality === 'basic' && vp.aspect_ratio === '16:9' && [4, 6, 8].includes(vp.duration) && vp.medias.map((x) => x.role).join() === 'start_image' && !('generate_audio' in vp) && !('mode' in vp) && !('resolution' in vp), JSON.stringify({ ...vp, prompt: undefined }));
  await clips.last().click();
  await page.waitForSelector('video.videobox', { timeout: 120000 });
  check('a clip remembers the model that made it', /Veo 3\.1/.test(await page.locator('.dialog .pane').first().innerText()));
  await vmodel.selectOption('happy_wan');
  // An edit is priced by the clip's length, so the clip goes with the price question.
  await page.locator('.dialog .seg button', { hasText: 'Düzenle' }).click();
  await page.fill('.dialog textarea', 'gökyüzü pembe olsun');
  await page.waitForFunction(() => [...document.querySelectorAll('.dialog .cost button')].some((x) => /\d krediye düzenle/.test(x.textContent)), null, { timeout: 15000 });
  const editQuote = videoQuotes.filter((x) => x.includes('"mode":"video_edit"')).at(-1) ?? '';
  check('the price of a video edit is asked with the clip', editQuote.includes('"role":"video_references"'), editQuote.slice(0, 300));
  await page.keyboard.press('Escape');

  // Reference images for a clip are picked by hand. On a model that takes either frames or references,
  // the photo goes as a reference too and no first or last frame is set.
  // Starts a clip and waits until its request has gone out, so the request can be read.
  const startClip = async (words) => {
    await page.fill('.dialog textarea', words);
    await page.waitForFunction(() => [...document.querySelectorAll('.dialog .cost button')].some((x) => /\d.* krediye canlandır/.test(x.textContent) && !x.disabled), null, { timeout: 20000 });
    await cost('canlandır').click();
    for (let i = 0; i < 300 && !(lastPrompt.includes('generate_video_batch') && lastPrompt.includes(words)); i++) await page.waitForTimeout(100);
  };
  const jobRows = (n) => page.waitForFunction((k) => document.querySelectorAll('.dialog .job').length === k, n, { timeout: 60000 }).then(() => true, () => false);
  const roles = () => lastParams().medias.map((x) => x.role).join();
  await page.locator('.topbar .btn', { hasText: 'Canlandır' }).click();
  await page.waitForSelector('.dialog .frames');
  // An end frame is picked first: where references replace the frames it is set aside, and that is shown.
  await page.locator('.dialog .frames button:has(img)').first().click();
  await paste();
  const vrefs = page.locator('.dialog .refstrip');
  await vrefs.locator('button[aria-pressed="true"]').waitFor({ timeout: 15000 });
  check('a picture pasted into the video dialog becomes its reference', (await vrefs.locator('button[aria-pressed="true"]').count()) === 1 && /fotoğraf da referans olarak gider/.test(await page.locator('.dialog').innerText()));
  check('the end frame is shown as off where references replace the frames', (await page.locator('.dialog .frames[inert]').count()) === 1 && (await page.locator('.dialog .frames button[aria-pressed="true"]').innerText()) === 'Yok');
  await shot('17b-video-refs');
  await startClip('mock-slow kutu yavaşça döner');
  // The button is free again once the job is on its way, and the next clip can go to another model.
  check('a clip that is being made is listed in the dialog', await jobRows(1));
  let rp = lastParams();
  check('references replace the frames where a model cannot mix them', rp.model === 'happy_wan' && rp.mode === 'generate' && rp.aspect_ratio === '16:9' && roles() === 'image_references,image_references' && /image 1 is the photo to bring to life/.test(rp.prompt) && /image 2 is an object reference/.test(rp.prompt), JSON.stringify(rp).slice(0, 400));
  await vmodel.selectOption('seedance_2_5');
  check('the video model can be changed while a clip is made', (await vmodel.inputValue()) === 'seedance_2_5' && (await page.locator('.dialog .frames[inert]').count()) === 0);
  await startClip('mock-slow ikinci video');
  check('a second clip is made next to the first', await jobRows(2));
  rp = lastParams();
  check('a model that takes both gets the frames and the references', rp.model === 'seedance_2_5' && rp.mode === 'omni_reference' && rp.aspect_ratio === 'auto' && roles() === 'start_image,end_image,image_references' && /in the order given: an object reference\./.test(rp.prompt) && rp.use_unlim === false, JSON.stringify(rp).slice(0, 400));
  await vmodel.selectOption('kling4_0');
  const klingRef = await page.waitForFunction(() => [...document.querySelectorAll('.dialog .cost button')].some((x) => /\d.* krediye canlandır/.test(x.textContent)), null, { timeout: 20000 }).then(() => true, () => false);
  check('Kling takes references in its reference mode', klingRef && videoQuotes.some((x) => x.includes('"kling4_0"') && x.includes('"mode":"reference-to-video"')));
  // With the reference off again the clip keeps its frames, and its last one can be a picture of the user's own.
  await vmodel.selectOption('happy_wan');
  await vrefs.locator('button[aria-pressed="true"]').click();
  const png = Buffer.from(await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 400;
    c.height = 400;
    const g = c.getContext('2d');
    g.fillStyle = '#2a7ac0';
    g.fillRect(0, 0, 400, 400);
    return c.toDataURL('image/png').split(',')[1];
  }), 'base64');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.dialog .frames .btn').click()]);
  await chooser.setFiles({ name: 'son-kare.png', mimeType: 'image/png', buffer: png });
  await page.locator('.dialog .frames button[aria-label="Yüklediğin görselde bitir"][aria-pressed="true"]').waitFor({ timeout: 15000 });
  check('an end frame of another shape is pointed out', /Son kare fotoğrafla aynı oranda değil/.test(await page.locator('.dialog').innerText()));
  await shot('17c-own-end');
  await startClip('kendi son karemde biter');
  check('a third clip is made at the same time', await jobRows(3));
  check('an uploaded picture goes as the end frame', roles() === 'start_image,end_image' && uploads.some((n) => n.startsWith('mercek-son-kare-')), roles());
  await page.keyboard.press('Escape');
  // The editor is not held while clips are made: an edit of the picture runs next to them.
  check('the editor stays free while clips are made', (await page.locator('.layers[inert]').count()) === 0 && (await page.locator('.task').count()) >= 2);
  await page.keyboard.press('Control+d');
  await page.keyboard.press('m');
  const e1 = await at(200, 150, 1536, 864), e2 = await at(420, 330, 1536, 864);
  await page.mouse.move(e1.x, e1.y);
  await page.mouse.down();
  await page.mouse.move(e2.x, e2.y, { steps: 4 });
  await page.mouse.up();
  await page.locator('.chips button', { hasText: 'Değiştir' }).click();
  const what = page.locator('textarea[placeholder^="Yerine ne gelsin"]');
  await what.fill('mock-slow mavi bir vazo');
  const busyVersion = await page.locator('.strip .ver.on span').innerText();
  await page.waitForFunction(() => [...document.querySelectorAll('.cost button')].some((x) => /\d.* krediye değiştir/.test(x.textContent) && !x.disabled), null, { timeout: 20000 });
  await cost('değiştir').click();
  await page.waitForSelector('.layers[inert]', { timeout: 20000 });
  // While the edit runs only the picture is held: the next area can be marked and the next words written.
  const e3 = await at(900, 500, 1536, 864), e4 = await at(1100, 700, 1536, 864);
  await page.mouse.move(e3.x, e3.y);
  await page.mouse.down();
  await page.mouse.move(e4.x, e4.y, { steps: 4 });
  await page.mouse.up();
  await what.fill('sıradaki düzenleme');
  await page.locator('.toolbar .btn[aria-label="Fırça ile seç"]').click();
  const held = { layers: await page.locator('.layers[inert]').count(), versions: await page.locator('.strip[inert]').count(), tool: await page.locator('.toolbar .btn.on[aria-label="Fırça ile seç"]').count(), count: await page.locator('.row.gen[inert]').count() };
  check('an edit holds the picture and nothing else', held.layers === 1 && held.versions === 1 && held.tool === 1 && held.count === 1, JSON.stringify(held));
  // The video dialog opens meanwhile. Its first frame is the picture as it is, also once the edit has landed.
  await page.locator('.topbar .btn', { hasText: 'Canlandır' }).click();
  await page.waitForSelector('.dialog img.videobox', { timeout: 20000 });
  const firstFrame = () => page.locator('.dialog img.videobox').getAttribute('src');
  const frameBefore = await firstFrame();
  const stillRunning = (await page.locator('.layers[inert]').count()) === 1;
  await idle(150000);
  await page.waitForFunction((old) => document.querySelector('.dialog img.videobox')?.getAttribute('src') !== old, frameBefore, { timeout: 15000 }).catch(() => {});
  check('the first frame in the video dialog follows an edit that lands', stillRunning && (await firstFrame()) !== frameBefore);
  await page.keyboard.press('Escape');
  // The version before it had an undone step ahead of it, so the strip is read by its current entry, not its length.
  const landed = { version: await page.locator('.strip .ver.on span').innerText(), area: await page.locator('h3', { hasText: 'Seçili alan' }).isVisible(), words: await what.inputValue(), held: await page.locator('.layers[inert]').count() };
  check('the edit lands, and what was prepared for the next one stays', landed.version === 'Nesne değişti' && landed.version !== busyVersion && landed.area && landed.words === 'sıradaki düzenleme' && landed.held === 0, JSON.stringify(landed));
  check('the clips made meanwhile all arrive', /Videolar 5/.test(await page.locator('.history .tabs').innerText()), await page.locator('.history .tabs').innerText());
  await page.keyboard.press('Control+d');
  // A clip that finishes after another photo was opened goes into the project it was made for.
  await page.locator('.topbar .btn', { hasText: 'Canlandır' }).click();
  await page.waitForSelector('.dialog .frames');
  await page.locator('.dialog .frames button', { hasText: 'Yok' }).click();
  await startClip('mock-slow başka projeye geçince');
  await jobRows(1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+o');
  await page.waitForSelector('.libgrid .tile', { timeout: 30000 });
  await page.locator('.libgrid .tile').last().click();
  await page.waitForFunction(() => document.querySelectorAll('.strip .ver').length === 1, null, { timeout: 150000 });
  const moved = await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((x) => /projesine eklendi/.test(x.textContent)), null, { timeout: 150000 }).then(() => true, () => false);
  await idle(150000);
  await page.locator('.topbar .btn[aria-label="Projeler"]').click();
  await page.locator('.proj').filter({ hasNotText: /(^|\D)1 sürüm/ }).first().locator('.pthumb').click();
  await page.waitForFunction(() => document.querySelectorAll('.strip .ver').length > 1, null, { timeout: 30000 });
  check('a clip made for another project is added to that project', moved && /Videolar 6/.test(await page.locator('.history .tabs').innerText()), await page.locator('.history .tabs').innerText());
  await idle();

  // Export.
  await page.keyboard.press('Control+e');
  await page.waitForSelector('.dialog .pane');
  await shot('18-export');
  await page.locator('.dialog .btn', { hasText: 'Ücretsiz kaydet' }).click();
  await page.waitForFunction(() => (window.__saved ?? []).length > 0, null, { timeout: 20000 });
  const saved = await page.evaluate(() => window.__saved[0]);
  check('free export saves a file locally', saved.size > 10000 && saved.filename === 'Adsız proje.png', JSON.stringify(saved));
  await page.keyboard.press('Escape');

  // A pasted picture asks what it is for. As a layer it lands on top and costs nothing.
  const nPaste = await page.locator('.layers li').count();
  const creditsBeforePaste = await creditsText();
  await paste();
  await page.waitForSelector('.dialog .incoming', { timeout: 10000 });
  await shot('18a-paste');
  await page.locator('.dialog .btn', { hasText: 'Katman olarak ekle' }).click();
  await idle();
  check('a pasted picture becomes a layer for free', (await page.locator('.layers li').count()) === nPaste + 1 && (await page.locator('.layers li.on .lname').innerText()) === 'Yapıştırılan görsel' && (await creditsText()) === creditsBeforePaste);
  // Ctrl+C puts the active layer on the system clipboard.
  await page.keyboard.press('Control+c');
  const copied = await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((x) => /Katman kopyalandı/.test(x.textContent)), null, { timeout: 10000 }).then(() => true, () => false);
  const onClipboard = await page.evaluate(async () => (await navigator.clipboard.read()).some((i) => i.types.includes('image/png'))).catch((e) => String(e));
  check('Ctrl+C copies the layer as a picture', copied && onClipboard === true, String(onClipboard));
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  // As a reference it shows under the edit it will be sent with, and travels with the request.
  await paste();
  await page.waitForSelector('.dialog .incoming', { timeout: 10000 });
  await page.locator('.dialog .btn', { hasText: 'Referans olarak ekle' }).click();
  await idle();
  await page.keyboard.press('s');
  const strip = page.locator('.sec', { hasText: 'Günün saati' }).locator('.refstrip');
  check('a pasted reference shows under the edit', (await strip.locator('button[aria-pressed="true"]').count()) === 1);
  // Pasted into the box where the edit is written, a picture goes straight in as one more reference.
  const note = page.locator('textarea[placeholder^="Ek not"]');
  await note.click();
  await paste();
  await idle();
  check('a picture pasted into the edit text becomes another reference', (await strip.locator('button[aria-pressed="true"]').count()) === 2 && (await page.locator('.dialog').count()) === 0 && (await note.inputValue()) === '');
  await page.locator('.field', { hasText: 'Günün saati' }).locator('select').selectOption({ label: 'Gece' });
  await shot('18b-reference');
  await run('sahneyi değiştir');
  check('both references travel with the request', (lastPrompt.match(/"role":"image_references"/g) ?? []).length === 3 && /image 3 is an object reference/.test(lastPrompt), lastPrompt.slice(0, 300));
  await strip.locator('button[aria-pressed="true"]').first().click();
  await strip.locator('button[aria-pressed="true"]').first().click();
  await page.waitForTimeout(200);
  check('a click on the strip turns a reference off', (await strip.locator('button[aria-pressed="true"]').count()) === 0);

  // Another image model: requests go to it with its own parameters, and what it cannot do is said before any price.
  const model = page.locator('.modelbar select');
  check('the image model starts on Nano Banana 3', (await model.inputValue()) === 'nano_banana_3');
  await model.selectOption('gpt_image_2_6');
  await page.locator('.field', { hasText: 'Mevsim' }).locator('select').selectOption({ label: 'Yaz' });
  await run('sahneyi değiştir');
  const gp = lastParams();
  check('a whole-photo edit goes to the chosen model', gp.model === 'gpt_image_2_6' && gp.use_unlim === false && gp.output_format === 'png' && !('thinking_level' in gp) && gp.medias.every((x) => x.role === 'image_references'), JSON.stringify({ ...gp, prompt: undefined }));
  await page.keyboard.press('m');
  await page.keyboard.press('Control+a');
  await page.waitForTimeout(300);
  const creditsBeforeBlock = await creditsText();
  check('a model without masks says so instead of quoting', /GPT Image 2\.6 seçili alanı düzenleyemiyor/.test(await page.locator('.props .warn').first().innerText().catch(() => '')) && /^Kaldır$/.test(await cost('aldır').innerText()), await cost('aldır').innerText().catch(() => ''));
  await cost('aldır').click({ force: true });
  await page.waitForTimeout(400);
  check('and its button spends nothing', (await creditsText()) === creditsBeforeBlock && (await page.locator('.task').count()) === 0);
  check('layer separation says so too', /katmanlara ayıramıyor/.test(await page.locator('.layers footer .warn').innerText().catch(() => '')));
  await shot('18c-no-mask');
  // A model whose mask is the other way round gets it that way, at a size it has.
  await model.selectOption('ideogram_4_6');
  check('the quality choice follows the model', (await page.locator('.row.gen .field', { hasText: 'Kalite' }).locator('button').allInnerTexts()).join() === '2K,4K');
  await page.keyboard.press('Control+d');
  const i1 = await at(300, 200, 1536, 864), i2 = await at(520, 380, 1536, 864);
  await page.mouse.move(i1.x, i1.y);
  await page.mouse.down();
  await page.mouse.move(i2.x, i2.y, { steps: 4 });
  await page.mouse.up();
  await page.locator('.chips button', { hasText: 'Değiştir' }).click();
  await page.fill('textarea[placeholder^="Yerine ne gelsin"]', 'mavi bir vazo');
  await run('değiştir');
  const ip = lastParams();
  check('a regional edit goes to the chosen model', ip.model === 'ideogram_4_6' && ip.resolution === '2k' && ip.medias.at(-1).role === 'mask' && !('output_format' in ip), JSON.stringify({ ...ip, prompt: undefined }));
  check('its mask is white outside the area', (await maskCorner()) > 215, String(await maskCorner()));
  await model.selectOption('nano_banana_3');

  // Separation can be told which things to take out.
  await page.locator('.strip .ver').first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+d');
  await page.fill('.layers footer input', 'kutu ve bardak mock-fill-fail');
  prompts.length = 0;
  const price = (label) => parseFloat(label.replace(',', '.'));
  // The fill fails after the cutout was paid for: the cutout is kept, and the next try pays for the fill alone.
  const nSep = await versions();
  const both = await run('katmanlara ayır');
  const kept = await page.waitForFunction(() => [...document.querySelectorAll('.toast.error')].some((x) => /Tekrar denersen/.test(x.textContent)), null, { timeout: 5000 }).then(() => true, () => false);
  check('a fill that fails keeps the paid cutout for another try', kept && (await versions()) === nSep);
  const fillOnly = await run('katmanlara ayır');
  const cutouts = prompts.filter((x) => /generate_image_batch/.test(x) && /Isolate only these things/.test(x));
  check('the next try pays for the fill alone', price(fillOnly) < price(both) && cutouts.length === 1 && (await page.locator('.layers li').count()) >= 2, `${both} / ${fillOnly} / ${cutouts.length} cutouts`);
  check('separation sends the named things', cutouts[0]?.includes('kutu ve bardak') ?? false);

  // Connection panel.
  await page.locator('.topbar .btn[aria-label="Bağlantı"]').click();
  await page.waitForFunction(() => /Çalışıyor/.test(document.querySelector('.report')?.textContent ?? ''), null, { timeout: 30000 });
  await shot('19-connection');
  await page.locator('.more summary').click();
  const report = await page.locator('.more .report').innerText();
  check('connection panel reports the transport', MODE === 'direct' ? /doğrudan/.test(report) : /metin parçaları|tek çağrı|bulut/.test(report), report.replace(/\s+/g, ' ').slice(0, 260));
  await page.keyboard.press('Escape');

  // A failed generation leaves the document as it was and shows a clear message.
  await page.keyboard.press('s');
  await page.fill('textarea[placeholder^="Ek not"]', 'mock-fail');
  const n2 = await versions();
  const b3 = cost('sahneyi değiştir');
  await page.waitForFunction(() => [...document.querySelectorAll('.cost button')].some((x) => /krediye sahneyi/.test(x.textContent) && !x.disabled), null, { timeout: 15000 });
  await b3.click();
  // An error from an earlier step can still be on screen, so the one for this step is picked by its name.
  const failure = page.locator('.toast.error', { hasText: 'Sahne değiştirme' });
  await failure.waitFor({ timeout: 60000 });
  check('a failed job keeps the last version and reports it', (await versions()) === n2 && /Sahne değiştirme tamamlanamadı\. \S/.test(await failure.innerText()), await failure.innerText());
  await shot('20-failure');

  // Persistence across a reload.
  await page.waitForTimeout(1200);
  await page.reload();
  await page.waitForSelector('.recent button', { timeout: 15000 });
  await page.click('.recent button');
  await page.waitForSelector('.strip .ver', { timeout: 20000 });
  check('project and history survive a reload', (await versions()) >= 2);

  // The file of a removed reference stays for running operations and other tabs, and goes with the project.
  /** What the browser store holds: every file key, and for each project the files of its references and of its removed ones. */
  const stored = () =>
    page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('mercek');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const t = db.transaction(['blobs', 'projects']);
          const files = t.objectStore('blobs').getAllKeys();
          const all = t.objectStore('projects').getAll();
          t.oncomplete = () => (db.close(), resolve({ files: files.result, projects: all.result.map((p) => ({
            id: p.id, name: p.name, current: p.current, versions: Object.keys(p.nodes).length,
            refs: (p.refs ?? []).map((r) => r.blob), gone: p.goneRefs ?? [],
          })) }));
          t.onabort = () => (db.close(), reject(t.error));
        } catch (e) {
          db.close();
          reject(e);
        }
      };
    }));
  /** The store once it is as expected, or null when it does not get there. */
  const storedWhen = async (ok) => {
    for (let i = 0; i < 60; i++) {
      const s = await stored();
      if (ok(s)) return s;
      await page.waitForTimeout(150);
    }
    return null;
  };
  const filesBefore = (await stored()).files;
  await paste();
  await page.locator('.dialog .btn', { hasText: 'Referans olarak ekle' }).click();
  await idle();
  // The reference is the new file that a stored project lists.
  const fresh = (p) => p.refs.find((k) => !filesBefore.includes(k));
  const added = await storedWhen((s) => s.projects.some((p) => fresh(p) && s.files.includes(fresh(p))));
  const owner = added?.projects.find(fresh);
  const refKey = owner && fresh(owner);
  await page.keyboard.press('r');
  await page.locator('.ref .btn[aria-label="Referansı sil"]').last().click();
  // Leaving at once: the project is written before another one opens, so the removed file is not forgotten.
  await page.locator('.topbar .btn[aria-label="Projeler"]').click();
  await page.locator('.proj:not(.on) .pthumb').first().click();
  await idle();
  const remembered = await storedWhen((s) => s.projects.some((p) => p.id === owner?.id && !p.refs.includes(refKey) && p.gone.includes(refKey)));
  const stayed = !!remembered && remembered.files.includes(refKey);
  await page.locator('.topbar .btn[aria-label="Projeler"]').click();
  const others = page.locator('.proj:not(.on)');
  const row = others.nth(await others.locator('input').evaluateAll((els, name) => els.findIndex((el) => el.value === name), owner?.name));
  await row.locator('.btn[aria-label="Projeyi sil"]').click();
  await row.locator('.btn', { hasText: 'Sil' }).click();
  const left = await storedWhen((s) => !s.projects.some((p) => p.id === owner?.id));
  check('the file of a removed reference goes with its project', !!refKey && stayed && !!left && !left.files.includes(refKey), JSON.stringify({ refKey, stayed, deleted: !!left }));
  await page.keyboard.press('Escape');

  // The second tab knows only the original. Renaming it must leave the first tab's edit in place.
  const known = new Set((await stored()).projects.map((p) => p.id));
  await paste();
  await page.locator('.dialog .btn', { hasText: 'Yeni proje olarak aç' }).click();
  const freshProject = (s) => s?.projects.find((p) => !known.has(p.id));
  const original = freshProject(await storedWhen(freshProject));
  if (!original) throw new Error('The new project was not saved');
  const other = await ctx.newPage();
  await other.goto(page.url());
  await other.locator('.recent button').first().click();
  await other.waitForSelector('.strip .ver');
  const opacity = (tab) => tab.locator('input[aria-label="Opaklık"]');
  await page.keyboard.press('v');
  await opacity(page).fill('40');
  const edited = freshProject(await storedWhen((s) => freshProject(s)?.versions === 2));
  if (!edited) throw new Error('The first edit was not saved');
  await other.locator('.topbar .title').fill('İkinci sekme');
  await other.locator('.topbar .title').blur();
  const renamed = await storedWhen((s) => freshProject(s)?.name === 'İkinci sekme');
  check('renaming in another tab keeps the latest version', !!renamed && freshProject(renamed).current === edited.current && edited.current !== original.current);

  // An actual edit in that tab makes a sibling of the first edit, not a replacement for it.
  await opacity(other).fill('70');
  const branched = await storedWhen((s) => freshProject(s)?.versions === 3);
  await other.close();
  await page.reload();
  await page.locator('.recent button').first().click();
  await page.waitForSelector('.strip .ver');
  const branch = page.locator('.strip .branch');
  check('both edits survive a reload as branches', !!branched && (await branch.count()) === 1 && (await opacity(page).inputValue()) === '70');
  if (await branch.count()) {
    await branch.click();
    check('the edit from the first tab still opens', (await opacity(page).inputValue()) === '40');
  }

  // Light theme and phone width.
  await page.locator('.topbar .btn[aria-label="Açık tema"]').click();
  await page.waitForTimeout(400);
  await shot('21-light');
  await page.locator('.topbar .btn[aria-label="Koyu tema"]').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(600);
  await shot('22-phone');
  // The dialogs this build added, at phone width.
  await paste();
  await page.waitForSelector('.dialog .incoming', { timeout: 10000 });
  await shot('23-phone-paste');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+e');
  await page.waitForSelector('.dialog .pane');
  await shot('24-phone-export');
  await page.keyboard.press('Escape');
  await page.locator('.topbar .btn[aria-label="Fotoğrafı videoya çevir"]').click();
  await page.waitForSelector('.dialog .pane');
  await page.locator('.dialog .body').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await shot('25-phone-animate');
  await page.keyboard.press('Escape');

  // On a Turkish keyboard Shift+i is İ. Playwright has no such layout, so the key is sent by hand.
  await page.keyboard.press('Control+a');
  const inverted = await page.evaluate(() => !document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'İ', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })));
  check('the invert shortcut works on a Turkish keyboard', inverted);
  // A photo over the working size is scaled down, and that is said.
  await paste(5000, 100);
  await page.locator('.dialog .btn', { hasText: 'Yeni proje olarak aç' }).click();
  const told = await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((x) => /4096×82\. Orijinal 5000×100\.$/.test(x.textContent.trim())), null, { timeout: 10000 }).then(() => true, () => false);
  check('opening a photo over the working size says so', told);
} catch (e) {
  check('run completed', false, String(e?.message ?? e).split('\n')[0]);
  await shot('error').catch(() => {});
}

check('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed (${MODE})`);
process.exit(failed.length ? 1 : 0);
