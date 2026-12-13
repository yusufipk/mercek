// Run after bun run build with Playwright installed. No server or account needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const html = readFileSync(new URL('../dist/mercek.html', import.meta.url));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const url = 'http://localhost/mercek';

async function check(name, run) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  try {
    await page.route('**/*', (r) => r.request().url() === url ? r.fulfill({ body: html, contentType: 'text/html' }) : r.abort());
    await page.goto(url);
    await page.waitForSelector('.welcome');
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 300;
      canvas.height = 100;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#204090';
      ctx.fillRect(200, 0, 100, 100);
      ctx.globalAlpha = 0.5;
      ctx.fillRect(100, 0, 100, 100);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const data = new DataTransfer();
      data.items.add(new File([blob], 'local.png', { type: 'image/png' }));
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    });
    await page.waitForSelector('.strip .ver');
    await run(page);
    console.log('PASS', name);
  } catch (error) {
    console.error('FAIL', name, error);
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}

await check('reload during the typing pause', async (page) => {
  await page.keyboard.press('t');
  await page.getByText('Metin ekle', { exact: true }).click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('ilk');
  await page.keyboard.press('Escape');
  await page.keyboard.press('v');
  const field = page.getByLabel('Metin içeriği');
  await page.waitForTimeout(1800); // let the original version reach IndexedDB
  await field.fill('son düzenlemem');
  await page.reload();
  await page.locator('.recent button').first().click();
  await page.locator('.layers li').first().click();
  await page.keyboard.press('v');
  assert.equal(await field.inputValue(), 'son düzenlemem');
  await field.fill('ikinci düzenleme');
  await page.waitForTimeout(950); // after the typing pause, before the old save timer
  await page.reload();
  await page.locator('.recent button').first().click();
  await page.locator('.layers li').first().click();
  await page.keyboard.press('v');
  assert.equal(await field.inputValue(), 'ikinci düzenleme');
});

await check('a locked photo allows copying but not cutting', async (page) => {
  await page.locator('.layers [aria-label="Kilitle"]').click();
  await page.keyboard.press('Control+a');
  await page.getByText('Katmana kes', { exact: true }).click();
  await page.getByText(/Kilitli katmandan kesilemez/).first().waitFor();
  assert.equal(await page.locator('.layers li').count(), 1);
  await page.getByText('Katmana kopyala', { exact: true }).click();
  await page.locator('.layers li').nth(1).waitFor();
});

for (const layered of [false, true]) {
  await check('recolor preserves PNG alpha ' + (layered ? 'with layers' : 'on a single image'), async (page) => {
    if (layered) {
      await page.keyboard.press('Control+j');
      await page.locator('.layers li').first().locator('[aria-label="Gizle"]').click();
    }
    await page.keyboard.press('Control+a');
    await page.locator('.chips button', { hasText: 'Renk' }).click();
    await page.getByText('Ücretsiz boya', { exact: true }).click();
    await page.locator('.strip .ver', { hasText: 'Renk değişti' }).waitFor();
    await page.keyboard.press('Control+e');
    const download = page.waitForEvent('download');
    await page.getByText('Ücretsiz kaydet', { exact: true }).click();
    const bytes = readFileSync(await (await download).path());
    const pixels = await page.evaluate(async (data) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(image, 0, 0);
      return [50, 150, 250].map((x) => [...ctx.getImageData(x, 50, 1, 1).data]);
    }, bytes.toString('base64'));
    assert.deepEqual(pixels.map((p) => p[3]), [0, 128, 255]);
    assert.notDeepEqual(pixels[2].slice(0, 3), [32, 64, 144]);
  });
}
await browser.close();
