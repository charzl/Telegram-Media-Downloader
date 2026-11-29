const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, openPage } = require('./helpers.cjs');
let browser, context;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await context?.close(); context = null; });

const restoredPage = async () => {
  context = await browser.newContext();
  return openPage(browser, '', '/a/', { context, beforeScript: async () => {
    const url = 'https://web.telegram.org/a/progressive/document6070998506972128261';
    const handle = await (await navigator.storage.getDirectory()).getFileHandle('original.mp4', { create: true });
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('tel-media-downloader-resume', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('tasks', { keyPath: 'id' });
        request.result.createObjectStore('chunks', { keyPath: ['id', 'offset'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(['tasks', 'chunks'], 'readwrite');
        tx.objectStore('tasks').put({ id: 'retry-original', key: 'video:' + url, url, kind: 'video',
          fileName: 'original.mp4', fileHandle: handle, offset: 6, total: 9, mime: 'video/mp4', validator: null });
        for (const [offset, text] of [[0, 'abc'], [3, 'def']]) {
          tx.objectStore('chunks').put({ id: 'retry-original', offset, data: new TextEncoder().encode(text) });
        }
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
    window.pickerCalls = 0;
    showSaveFilePicker = () => { pickerCalls++; throw new Error('Retry must use the remembered file'); };
  } });
};
const checkpoint = page => page.evaluate(() => new Promise(resolve => {
  const request = indexedDB.open('tel-media-downloader-resume', 1);
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction(['tasks', 'chunks']);
    const task = tx.objectStore('tasks').get('retry-original');
    const chunks = tx.objectStore('chunks').getAll();
    tx.oncomplete = () => { db.close(); resolve({ offset: task.result?.offset,
      offsets: chunks.result.map(chunk => chunk.offset) }); };
  };
}));
const output = page => page.evaluate(async () => ({
  body: await (await (await (await navigator.storage.getDirectory()).getFileHandle('original.mp4')).getFile()).text(),
  requests, pickerCalls, errors,
}));

test('Retry automatically starts over when continuation is unsupported, while keeping old parts until byte zero validates', async () => {
  const page = await restoredPage();
  assert.equal(await page.locator('[data-action="location"]').count(), 0);
  await page.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      if (requests.length === 2) return new Promise(resolve => {
        window.allowRestart = () => resolve(response('video/mp4', null, 'NEW', 200));
      });
      return response('video/mp4', null, 'NEW', 200);
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForFunction(() => typeof allowRestart === 'function');
  assert.equal(await page.locator('.tel-task').getAttribute('data-state'), 'restarting');
  assert.deepEqual(await checkpoint(page), { offset: 6, offsets: [0, 3] });
  await page.evaluate(() => allowRestart());
  await page.waitForSelector('[data-state="completed"]');
  assert.deepEqual(await output(page), {
    body: 'NEW', requests: ['bytes=3-5', 'bytes=0-4095', 'bytes=0-4194303'], pickerCalls: 0, errors: [],
  });
  assert.equal(await page.locator('.tel-task').count(), 1);
  assert.deepEqual(await checkpoint(page), { offset: undefined, offsets: [] });
});

test('Retry preserves cached parts if continuation and the fresh-source check both fail', async () => {
  const page = await restoredPage();
  await page.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      return response('video/mp4', null, '', requests.length === 1 ? 416 : 403);
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForSelector('[data-state="failed"]');
  assert.deepEqual(await checkpoint(page), { offset: 6, offsets: [0, 3] });
  assert.deepEqual(await page.evaluate(() => ({ requests, pickerCalls, saved })), {
    requests: ['bytes=3-5', 'bytes=0-4095'], pickerCalls: 0, saved: [],
  });
  assert.match(await page.locator('.tel-task-error').textContent(), /HTTP 403/);
});

test('a failed fresh download does not enter another start-over loop', async () => {
  const page = await restoredPage();
  await page.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      if (requests.length <= 2) return response('video/mp4', null, '123456789', 200);
      return response('video/mp4', 'bytes 1-3/9', 'BAD');
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForSelector('[data-state="failed"]');
  assert.deepEqual(await page.evaluate(() => ({ requests, pickerCalls, saved })), {
    requests: ['bytes=3-5', 'bytes=0-4095', 'bytes=0-4194303'], pickerCalls: 0, saved: [],
  });
  assert.deepEqual(await checkpoint(page), { offset: 0, offsets: [] });
});

test('Pause during the fresh-source check keeps the original checkpoint', async () => {
  const page = await restoredPage();
  await page.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      if (requests.length === 1) return response('video/mp4', null, '123456789', 200);
      window.checkingStart = true;
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForFunction(() => window.checkingStart);
  await page.locator('[data-action="pause"]').click();
  await page.waitForSelector('[data-state="paused"]');
  assert.deepEqual(await checkpoint(page), { offset: 6, offsets: [0, 3] });
});

test('a destination error does not restart the network transfer or discard progress', async () => {
  const page = await restoredPage();
  await page.evaluate(() => {
    FileSystemFileHandle.prototype.createWritable = async () => { throw new Error('Disk unavailable'); };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForSelector('[data-state="failed"]');
  assert.deepEqual(await checkpoint(page), { offset: 6, offsets: [0, 3] });
  assert.deepEqual(await page.evaluate(() => ({ requests, pickerCalls })), { requests: [], pickerCalls: 0 });
});
