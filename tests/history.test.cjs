const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, openPage } = require('./helpers.cjs');
let browser, context;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await context?.close(); context = null; });

const exportedRecords = async (page, query) => {
  const launcher = page.locator('#tel-download-history-launcher');
  if (await launcher.isVisible()) await launcher.click();
  else if (!await page.locator('#tel-download-settings').isVisible()) await page.locator('.tel-settings-toggle').click();
  await page.locator('#tel-history-search').fill(query);
  const count = await page.evaluate(() => blobs.length);
  await page.locator('[data-action="history-export"]').click();
  await page.waitForFunction(count => blobs.length > count, count);
  return page.evaluate(async () => JSON.parse(await blobs.at(-1).text()));
};

test('history survives completion, dismissal and reload and can find an original filename after a save rename', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/a/#-123', { context });
  await first.evaluate(async () => {
    showSaveFilePicker = async () => ({ name: 'renamed.mp4', createWritable: async () => ({
      write: async () => {}, close: async () => {}, abort: async () => {},
    }) });
    await downloads.video('https://web.telegram.org/a/1i0dux2.mp4');
    await downloads.video('https://web.telegram.org/a/other.mp4');
  });
  await first.locator('[data-action="dismiss"]').evaluateAll(buttons => buttons.forEach(button => button.click()));
  await first.close();
  const second = await openPage(browser, '', '/a/', { context });
  assert.equal(await second.locator('.tel-task').count(), 0);
  const { records } = await exportedRecords(second, '1i0dux2.mp4');
  assert.equal(records.length, 1);
  assert.equal(records[0].fileName, 'renamed.mp4');
  assert.equal(records[0].originalFileName, '1i0dux2.mp4');
  assert.equal(records[0].url, 'https://web.telegram.org/a/1i0dux2.mp4');
  assert.equal(records[0].pageUrl, 'https://web.telegram.org/a/#-123');
  assert.equal(records[0].state, 'completed');
  assert.equal(records[0].lastRequest.status, 206);
  assert.equal(records[0].offset, 3);
  assert.equal('fileHandle' in records[0], false);
});

test('failure diagnostics retain the HTTP status and source even after a successful manual retry', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/a/', { context });
  await page.evaluate(async () => {
    fetch = async () => response('video/mp4', null, '', 404);
    await downloads.video('https://web.telegram.org/a/1i0dux2.mp4');
  });
  let { records } = await exportedRecords(page, '1i0dux2');
  assert.equal(records[0].error.params.status, 404);
  assert.equal(records[0].lastRequest.status, 404);
  await page.locator('.tel-settings-toggle').click();
  await page.evaluate(() => { fetch = async () => response('video/mp4', 'bytes 0-2/3'); });
  await page.locator('[data-action="retry"]').click();
  await page.waitForSelector('[data-state="handedOff"]');
  ({ records } = await exportedRecords(page, '1i0dux2'));
  assert.equal(records[0].error, null);
  assert.equal(records[0].lastFailure.params.status, 404);
  assert.equal(records[0].lastRequest.status, 206);
  assert.equal(records[0].state, 'handedOff');
});

test('history storage failure does not stop a download and export reports the storage error', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/a/', { context, beforeScript: () => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...args) {
      if (name === 'tel-media-downloader-history') throw new Error('History blocked');
      return open.call(this, name, ...args);
    };
  } });
  assert.equal((await page.evaluate(() => downloads.video('https://test.invalid/video.mp4'))).state, 'handedOff');
  await page.locator('.tel-settings-toggle').click();
  await page.locator('[data-action="history-export"]').click();
  await page.waitForFunction(() => !document.querySelector('.tel-history-status').hidden);
  assert.match(await page.locator('.tel-history-status').textContent(), /History blocked/);
  assert.deepEqual(await page.evaluate(() => errors), []);
});
