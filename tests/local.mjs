// Work that stays in the browser: selecting, merging layers and saving the project. The one paid button goes to the mock.
// Usage (inside the Playwright container): node tests/local.mjs
import { chromium } from 'playwright';

const BASE = process.env.BASE ?? 'http://127.0.0.1:5299';
{
  const state = await (await fetch(`${BASE}/dev/state`)).json().catch(() => null);
  if (!state?.mockOnly || state.backend !== 'mock') {
    console.error('Refusing to run: the harness at ' + BASE + ' is not a mock-only test instance. Use tests/run.sh.');
    process.exit(2);
  }
}
let failed = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};
const browser = await chromium.launch();

/** Pastes a picture. With `noise` its PNG cannot be compressed, so the file has a real size. */
const paste = (page, w, h, noise = false) =>
  page.evaluate(async ([w, h, noise]) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = '#3a6ea5';
    g.fillRect(0, 0, w, h);
    if (noise) {
      const img = g.getImageData(0, 0, w, h);
      for (let i = 0; i < img.data.length; i++) if (i % 4 !== 3) img.data[i] = Math.random() * 256;
      g.putImageData(img, 0, 0);
    }
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    (document.activeElement ?? window).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
  }, [w, h, noise]);

/** Runs `fn` on a page of its own, with a pasted picture already open. */
async function scene(name, { w = 1200, h = 800, noise = false, viewport = { width: 1440, height: 900 }, before } = {}, fn) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  try {
    if (before) await before(page, ctx);
    await page.goto(`${BASE}/artifact?payload=structured`);
    await page.waitForSelector('.welcome');
    await paste(page, w, h, noise);
    await page.waitForSelector('.strip .ver', { state: 'attached', timeout: 60000 });
    await page.waitForFunction(() => !document.querySelector('.task'));
    const box = await page.locator('.workspace').boundingBox();
    await fn(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, ctx);
  } catch (e) {
    check(name, false, String(e?.message ?? e).split('\n').slice(0, 3).join(' | '));
    await page.screenshot({ path: `${process.env.SHOTS ?? '/shots'}/local-failed.png` }).catch(() => {});
  }
  await ctx.close();
}
const drag = async (page, from, to, button = 'left', steps = 6) => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up({ button });
  await page.waitForTimeout(300);
};
const versions = (page) => page.locator('.strip .ver').count();
const names = async (page) => (await page.locator('.layers li .lname').allInnerTexts()).join('|');
/** The name of the newest version, and whether all of it fits on its tile. */
const lastVersion = (page) => page.locator('.strip .ver span').last().evaluate((el) => ({ name: el.textContent, cut: el.scrollWidth > el.clientWidth }));
const toast = (page, text) => page.locator('.toast', { hasText: text }).first().waitFor({ timeout: 5000 }).then(() => true, () => false);

await scene('right click', {}, async (page, c) => {
  const selected = page.locator('h3', { hasText: 'Seçili alan' });
  const to = { x: c.x + 120, y: c.y + 60 };
  for (const [tool, key] of [['brush', 'b'], ['rectangle', 'm'], ['lasso', 'l'], ['object', 'w']]) {
    await page.keyboard.press(key);
    await drag(page, c, to, 'right');
    check(`a right-button drag does nothing with the ${tool} tool`, !(await selected.isVisible()) && !(await page.locator('.task').count()));
    await page.keyboard.press('Control+d');
  }
  await page.keyboard.press('v');
  await drag(page, c, to, 'right');
  check('a right-button drag does not move a layer', (await versions(page)) === 1);
  await page.keyboard.press('b');
  await drag(page, c, to);
  check('the left button still paints', await selected.isVisible());
});

await scene('merging', {}, async (page) => {
  const rows = page.locator('.layers li');
  const press = (name) => page.locator(`.layers header .btn[aria-label="${name}"]`).click();
  const eye = (n) => rows.nth(n).locator('.btn').first().click();
  const lock = (n) => rows.nth(n).locator('.btn').last().click();
  const settle = () => page.waitForTimeout(400);
  await press('Çoğalt');
  await settle();
  await press('Çoğalt');
  await settle();
  const all = await names(page);
  check('three layers to merge', (await rows.count()) === 3, all);

  // The top layer is hidden: its pixels are not on screen, so merging would throw them away.
  await eye(0);
  await settle();
  await rows.nth(0).click();
  await press('Alttakiyle birleştir');
  check('merging down refuses a hidden layer', (await toast(page, 'Gizli katman birleştirilmez')) && (await names(page)) === all, await names(page));
  await press('Görünenleri birleştir');
  await settle();
  check('merging all keeps a hidden layer', (await rows.count()) === 2 && (await names(page)) === `${all.split('|')[0]}|Fotoğraf` && (await rows.nth(0).locator('.btn[aria-label="Göster"]').count()) === 1, await names(page));
  await press('Görünenleri birleştir');
  await settle();
  check('one visible layer has nothing to merge with', (await rows.count()) === 2, await names(page));

  await eye(0);
  await settle();
  await lock(1);
  await settle();
  const locked = await names(page);
  await rows.nth(0).click();
  await press('Alttakiyle birleştir');
  check('merging down refuses a locked layer', (await toast(page, 'Kilitli katman birleştirilmez')) && (await names(page)) === locked, await names(page));
  await press('Görünenleri birleştir');
  await settle();
  check('merging all refuses a locked layer', (await names(page)) === locked, await names(page));
  await lock(1);
  await settle();
  await press('Görünenleri birleştir');
  await settle();
  check('visible, unlocked layers still merge', (await names(page)) === 'Fotoğraf', await names(page));
  const version = await lastVersion(page);
  check('the name of the merged version is not cut off', /irleş/.test(version.name) && !version.cut, version.name);
});

await scene('layers on a phone', { viewport: { width: 390, height: 844 } }, async (page) => {
  await page.keyboard.press('v');
  const panel = page.locator('.corner .btn[aria-label="Paneli göster"]');
  if (await panel.isVisible()) await panel.click();
  await page.waitForTimeout(300);
  const [button, row] = [await page.locator('.layers header .btn').first().boundingBox(), await page.locator('.layers li').first().boundingBox()];
  check('the first layer does not cover the buttons above it', button.y + button.height <= row.y, `buttons end at ${button.y + button.height}, the row starts at ${row.y}`);
  await page.locator('.layers header .btn[aria-label="Çoğalt"]').click();
  await page.waitForTimeout(400);
  await page.locator('.layers header .btn[aria-label="Görünenleri birleştir"]').click();
  await page.waitForTimeout(400);
  const version = await lastVersion(page);
  check('the name of the merged version fits on a phone too', /irleş/.test(version.name) && !version.cut, version.name);
});

// Settling a text hides the flat original right under the result; showing it again would spoil the new lettering.
await scene('merging a settled text', {}, async (page) => {
  const rows = page.locator('.layers li');
  const press = (name) => page.locator(`.layers header .btn[aria-label="${name}"]`).click();
  const settle = () => page.waitForTimeout(400);
  await page.keyboard.press('t');
  await page.locator('.btn', { hasText: 'Metin ekle' }).click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Taze sıkım');
  await page.keyboard.press('Escape');
  await settle();
  await page.keyboard.press('v');
  await page.waitForFunction(() => [...document.querySelectorAll('.cost button')].some((x) => /krediye sahneye oturt/.test(x.textContent) && !x.disabled));
  await page.locator('.cost button', { hasText: 'sahneye oturt' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.layers li').length === 3, null, { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('.task'));
  await press('Alttakiyle birleştir');
  check('the refusal over a hidden text also names deleting it', (await toast(page, 'Önce göster ya da sil')) && (await rows.count()) === 3, (await page.locator('.toast').allInnerTexts()).join(' / '));
  await rows.nth(1).click();
  await press('Katmanı sil');
  await settle();
  await rows.nth(0).click();
  await press('Alttakiyle birleştir');
  await settle();
  check('without the hidden text the result merges into the photo', (await names(page)) === 'Fotoğraf', await names(page));
});

// Options of one request take turns on screen, so the hidden ones must not stand in the way of the chosen one.
await scene('merging an option', {}, async (page, c) => {
  const rows = page.locator('.layers li');
  const state = async () => (await rows.evaluateAll((els) => els.map((e) => e.querySelector('.lname').textContent + (e.querySelector('.btn[aria-label="Göster"]') ? ' (hidden)' : '')))).join('|');
  const press = (name) => page.locator(`.layers header .btn[aria-label="${name}"]`).click();
  const settle = () => page.waitForTimeout(400);
  await page.keyboard.press('b');
  await drag(page, c, { x: c.x + 120, y: c.y + 60 });
  await page.locator('.seg button', { hasText: /^2$/ }).first().click();
  const ready = (l) => [...document.querySelectorAll('.cost button')].some((x) => x.textContent.includes(l) && /krediye/.test(x.textContent) && !x.disabled);
  await page.waitForFunction(ready, 'kaldır');
  await page.locator('.cost button', { hasText: 'kaldır' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.layers li').length === 3, null, { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('.task'));
  await rows.nth(0).locator('.btn').first().click();
  await settle();
  const chosen = await state();
  check('the second option is chosen', chosen === 'Seçenek 2|Seçenek 1 (hidden)|Fotoğraf', chosen);
  await press('Alttakiyle birleştir');
  await settle();
  check('merging the chosen option down puts it on the photo', (await state()) === 'Fotoğraf', await state());
  await page.keyboard.press('Control+z');
  await settle();
  check('undo brings both options back', (await state()) === chosen, await state());
  await press('Görünenleri birleştir');
  await settle();
  check('merging what shows keeps the hidden option', (await state()) === 'Seçenek 1 (hidden)|Fotoğraf', await state());
  await rows.nth(0).locator('.btn').first().click();
  await settle();
  check('and it can still be shown over the photo', (await state()) === 'Seçenek 1|Fotoğraf', await state());
});

// The browser store runs out of room and gets it back. The limit is the browser's own, set through its debugging interface.
const quota = async (page, ctx, bytes) => {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(BASE).origin, ...(bytes ? { quotaSize: bytes } : {}) });
};
// The browser remembers how much room it had for a while, so later on the writes are refused in the page instead.
// `what` is true for every write, or the name of the one project that does not fit.
const refuse = (page, what) => page.evaluate((what) => (what ? localStorage.setItem('test.full', what) : localStorage.removeItem('test.full')), what);
const refusable = () => {
  const put = IDBObjectStore.prototype.put;
  const refused = new WeakMap();
  IDBObjectStore.prototype.put = function (...args) {
    const full = localStorage.getItem('test.full');
    if (!full || (full !== 'true' && args[0]?.name !== full)) return put.apply(this, args);
    refused.set(this.transaction, new DOMException('refused by the test', 'QuotaExceededError'));
    throw refused.get(this.transaction);
  };
  // As with a store that is really full, the transaction knows the reason.
  const error = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'error').get;
  Object.defineProperty(IDBTransaction.prototype, 'error', { get() { return refused.get(this) ?? error.call(this); } });
};
const stored = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('mercek');
        open.onsuccess = () => {
          const t = open.result.transaction(['blobs', 'projects']);
          const files = t.objectStore('blobs').getAllKeys();
          const projects = t.objectStore('projects').getAll();
          t.oncomplete = () => {
            open.result.close();
            resolve({ files: files.result.filter((k) => k !== '__probe'), projects: projects.result.map((p) => ({ name: p.name, opacity: p.nodes[p.current].doc.layers[0].opacity })) });
          };
        };
      }),
  );
/** What the Bağlantı window says about saving on a full store, and after "Tekrar dene" once there is room. */
const retried = async (page) => {
  const says = async () => {
    await page.waitForFunction(() => !document.querySelector('.dialog footer .btn')?.disabled);
    return page.locator('.report tr', { hasText: 'Proje kaydı' }).locator('td').innerText();
  };
  await page.locator('.topbar .btn[aria-label="Bağlantı"]').click();
  const full = await says();
  await refuse(page, '');
  await page.locator('.dialog .btn', { hasText: 'Tekrar dene' }).click();
  return `${full}, ${await says()}`;
};
await scene('full store', { noise: true, before: async (page, ctx) => (await page.addInitScript(refusable), await quota(page, ctx, 600_000)) }, async (page, c, ctx) => {
  const note = page.locator('.storagenote');
  await note.waitFor();
  check('a full browser store is named as the reason', /yer kalmadı/.test((await note.getAttribute('data-tip')) ?? ''), await note.getAttribute('data-tip'));
  // The project itself is small and still fits, but its photo does not: the warning has to stay.
  const opacity = page.locator('input[aria-label="Opaklık"]');
  await page.keyboard.press('v');
  await opacity.fill('60');
  await page.waitForTimeout(2500);
  check('the warning stays while the photo is not saved', await note.isVisible());
  await quota(page, ctx, 0);
  await opacity.fill('40');
  check('the warning goes once everything is saved', await note.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false));
  // A change that did not fit is not forgotten when another photo is opened: it is written before the new project.
  await refuse(page, true);
  await opacity.fill('25');
  await note.waitFor({ timeout: 10000 });
  await refuse(page, false);
  await paste(page, 300, 200);
  await page.locator('.dialog .btn', { hasText: 'Yeni proje olarak aç' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.strip .ver').length === 1);
  check('the warning goes after the next project is saved', await note.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false));
  // Full again: what is already saved must stay within reach, or no room could ever be made by deleting.
  await refuse(page, true);
  await page.reload();
  await page.waitForSelector('.welcome');
  check('a store that is full at the start still lists its projects', await page.locator('.recent button').first().waitFor({ timeout: 5000 }).then(() => true, () => false));
  const rows = await retried(page);
  check('with nothing waiting, trying again finds out that there is room', rows === 'Depo dolu, Bu tarayıcıda', rows);
  await page.reload();
  await page.locator('.recent button').nth(1).click();
  await page.waitForSelector('.strip .ver');
  await page.waitForTimeout(800);
  check('the photo and the change that did not fit at first are there after a reload', !(await page.locator('.toast.error').count()) && (await opacity.inputValue()) === '25', (await page.locator('.toast').allInnerTexts()).join(' / '));
});

/** Two saved projects, "Sahil" and then "Orman", which is left open. */
const twoProjects = async (page) => {
  const rename = async (name) => {
    await page.fill('.topbar input.title', name);
    await page.keyboard.press('Tab');
    await page.waitForTimeout(1200);
  };
  await rename('Sahil');
  await paste(page, 300, 200);
  await page.locator('.dialog .btn', { hasText: 'Yeni proje olarak aç' }).click();
  await page.waitForFunction(() => document.querySelector('.topbar input.title')?.value !== 'Sahil');
  await rename('Orman');
};
const projects = async (page) => {
  await page.locator('.topbar .btn[aria-label="Projeler"]').click();
  await page.waitForSelector('.projects .proj');
  return page.locator('.projects .proj input').evaluateAll((els) => els.map((e) => e.value));
};
const openNamed = async (page, name) => {
  const at = (await projects(page)).indexOf(name);
  await page.locator('.projects .pthumb').nth(at).click();
  await page.waitForFunction((n) => document.querySelector('.topbar input.title')?.value === n, name);
  await page.waitForTimeout(400);
};
const opacityOf = (page) => page.locator('input[aria-label="Opaklık"]');

await scene('one project does not fit', { before: (page) => page.addInitScript(refusable) }, async (page) => {
  const note = page.locator('.storagenote');
  await twoProjects(page);
  await openNamed(page, 'Sahil');
  await page.keyboard.press('v');
  await refuse(page, 'Sahil');
  await opacityOf(page).fill('35');
  await note.waitFor({ timeout: 10000 });
  await openNamed(page, 'Orman');
  await opacityOf(page).fill('70');
  await page.waitForTimeout(2500);
  const kept = (await stored(page)).projects.find((p) => p.name === 'Orman')?.opacity;
  check('the warning stays while another project is not saved', kept === 0.7 && (await note.isVisible()), `the open project is stored with ${kept}`);
  await openNamed(page, 'Sahil');
  check('a project that did not fit opens with its last change', (await opacityOf(page).inputValue()) === '35', await opacityOf(page).inputValue());
  await openNamed(page, 'Orman');
  await refuse(page, '');
  await opacityOf(page).fill('80');
  const gone = await note.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false);
  const after = Object.fromEntries((await stored(page)).projects.map((p) => [p.name, p.opacity]));
  check('it is saved as soon as there is room', gone && after.Sahil === 0.35 && after.Orman === 0.8, JSON.stringify(after));
  await refuse(page, true);
  await opacityOf(page).fill('65');
  await note.waitFor({ timeout: 10000 });
  const rows = await retried(page);
  const written = (await stored(page)).projects.find((p) => p.name === 'Orman')?.opacity;
  check('trying again in the connection window writes what did not fit', rows === 'Depo dolu, Bu tarayıcıda' && written === 0.65, `${rows}, stored with ${written}`);
  await page.keyboard.press('Escape');
  await refuse(page, true);
  const at = (await projects(page)).indexOf('Sahil');
  await page.locator('.projects .proj input').nth(at).fill('Kumsal');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(500);
  await page.keyboard.press('Escape');
  check('a new name given on a full store is not lost', (await projects(page)).includes('Kumsal') && (await note.isVisible()));
  check('and the reason stays the real one', /yer kalmadı/.test((await note.getAttribute('data-tip')) ?? ''), await note.getAttribute('data-tip'));
  await page.keyboard.press('Escape');
  await refuse(page, '');
  await opacityOf(page).fill('90');
  await note.waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
  check('the new name is written later', (await stored(page)).projects.map((p) => p.name).sort().join() === 'Kumsal,Orman', (await stored(page)).projects.map((p) => p.name).join());
});

// Two names that start alike have to be told apart before one of them is deleted.
await scene('project names on a phone', { viewport: { width: 390, height: 844 } }, async (page) => {
  await projects(page);
  const name = page.locator('.projects .proj input').first();
  await name.fill('Tezgahtaki şeftaliler');
  const cut = await name.evaluate((el) => el.scrollWidth > el.clientWidth);
  check('a project name fits on a phone', !cut, `${(await name.boundingBox()).width} px wide`);
});

await scene('deleting a project that did not fit', { before: (page) => page.addInitScript(refusable) }, async (page) => {
  const note = page.locator('.storagenote');
  await twoProjects(page);
  const before = (await stored(page)).files.length;
  await openNamed(page, 'Sahil');
  await refuse(page, true);
  await paste(page, 200, 100);
  await page.locator('.dialog .btn', { hasText: 'Katman olarak ekle' }).click();
  await note.waitFor({ timeout: 10000 });
  await page.waitForTimeout(1500);
  await openNamed(page, 'Orman');
  const at = (await projects(page)).indexOf('Sahil');
  const text = await page.locator('.dialog .empty').innerText();
  check('a full store names the way out', /eski bir projeyi sil/.test(text), text);
  await refuse(page, '');
  await page.locator('.projects .proj').nth(at).locator('.btn').click();
  await page.locator('.projects .proj .btn', { hasText: 'Sil' }).click();
  const gone = await note.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false);
  await page.waitForTimeout(1000);
  const left = await stored(page);
  check('the warning goes with the project it was about', gone);
  check('no file of a deleted project comes back', before === 2 && left.files.length === 1 && left.projects.map((p) => p.name).join() === 'Orman', `${before} files before, ${left.files.length} after`);
});

await scene('selection line on a large photo', { w: 4096, h: 2304 }, async (page, c) => {
  await page.keyboard.press('Control+1');
  await page.keyboard.press('l');
  await page.waitForTimeout(400);
  // The upper side of the triangle runs slightly downhill across the whole measured width.
  await page.mouse.move(c.x - 300, c.y - 120);
  await page.mouse.down();
  await page.mouse.move(c.x + 300, c.y - 20, { steps: 4 });
  await page.mouse.move(c.x - 200, c.y + 200, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  const line = await page.evaluate(() => {
    const el = document.querySelector('.workspace canvas');
    const w = 400;
    const h = 300;
    const { data } = el.getContext('2d').getImageData(el.width / 2 - 200, el.height / 2 - 200, w, h);
    const px = (x, y) => [0, 1, 2].map((i) => data[(y * w + x) * 4 + i]);
    // Where the photo turns into the white line in each column, between two pixels: blue rises from 165 to 255.
    const edge = [];
    let pale = 0;
    for (let x = 0; x < w; x++) {
      let y = 1;
      while (y < h && px(x, y)[2] < 210) y++;
      const [a, b] = [px(x, y - 1)[2], px(x, y)[2]];
      edge.push(y - (b - 210) / Math.max(1, b - a));
      // From the orange line inwards the blue only rises to that of the tinted area. White showing through would go past it.
      while (y < h && px(x, y)[2] > 60) y++;
      const inside = px(x, y + 20)[2];
      for (let i = 0; i < 20; i++) pale = Math.max(pale, px(x, y + i)[2] - inside);
    }
    const n = edge.length;
    const mx = (n - 1) / 2;
    const my = edge.reduce((a, b) => a + b, 0) / n;
    const slope = edge.reduce((s, y, x) => s + (x - mx) * (y - my), 0) / edge.reduce((s, _, x) => s + (x - mx) ** 2, 0);
    return { off: Math.sqrt(edge.reduce((s, y, x) => s + (y - my - slope * (x - mx)) ** 2, 0) / n), pale };
  });
  check('the line around a selection has no steps in it', line.off < 0.35, `${line.off.toFixed(2)} px off a straight line`);
  check('no pale stripe shows between the line and the area', line.pale < 5, `${line.pale} levels`);
});

await scene('brush on a large photo', { w: 4096, h: 2304 }, async (page, c) => {
  await page.keyboard.press('b');
  await page.mouse.move(c.x - 150, c.y);
  await page.mouse.down();
  // Every canvas made from here on, so the ones a stroke needs per frame are counted.
  await page.evaluate(() => {
    window.__made = 0;
    const make = document.createElement.bind(document);
    document.createElement = (tag, ...rest) => (String(tag).toLowerCase() === 'canvas' && window.__made++, make(tag, ...rest));
  });
  for (let i = 1; i <= 30; i++) {
    await page.mouse.move(c.x - 150 + i * 10, c.y);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
  }
  const made = await page.evaluate(() => window.__made);
  check('a brush stroke draws its overlay into one canvas', made <= 2, `${made} canvases for 30 moves`);
  await page.mouse.up();
  await page.locator('h3', { hasText: 'Seçili alan' }).waitFor();
});

await browser.close();
console.log(failed ? `${failed} failed` : 'local work ok');
process.exit(failed ? 1 : 0);
