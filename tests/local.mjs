// Work that stays in the browser: selecting, merging layers and saving the project. Nothing here is paid for.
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
async function scene(name, { w = 1200, h = 800, noise = false, before } = {}, fn) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  try {
    if (before) await before(page, ctx);
    await page.goto(`${BASE}/artifact?payload=structured`);
    await page.waitForSelector('.welcome');
    await paste(page, w, h, noise);
    await page.waitForSelector('.strip .ver', { timeout: 60000 });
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
  await press('Tümünü birleştir');
  await settle();
  check('merging all keeps a hidden layer', (await rows.count()) === 2 && (await names(page)) === `${all.split('|')[0]}|Fotoğraf` && (await rows.nth(0).locator('.btn[aria-label="Göster"]').count()) === 1, await names(page));
  await press('Tümünü birleştir');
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
  await press('Tümünü birleştir');
  await settle();
  check('merging all refuses a locked layer', (await names(page)) === locked, await names(page));
  await lock(1);
  await settle();
  await press('Tümünü birleştir');
  await settle();
  check('visible, unlocked layers still merge', (await names(page)) === 'Fotoğraf', await names(page));
});

await browser.close();
console.log(failed ? `${failed} failed` : 'local work ok');
process.exit(failed ? 1 : 0);
