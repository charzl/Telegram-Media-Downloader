const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, openPage, preparePage, installScript } = require('./helpers.cjs');
let browser, context;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await context?.close(); context = null; });

const oldUrl = 'https://web.telegram.org/a/progressive/document9007199254740993123:111?account=1&fileSize=6&mimeType=video%2Fmp4';
const freshUrl = oldUrl.replace(':111', ':222').replace('fileSize=6', 'fileSize=6&session=fresh');
const startInterrupted = async (page, url = oldUrl) => {
  await page.evaluate(url => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      if (requests.length === 1) return response('video/mp4', 'bytes 0-2/6', 'abc');
      return new Promise(() => {});
    };
    downloads.video(url);
  }, url);
  await page.waitForFunction(() => requests.length === 2);
};
const resumeRecords = page => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open('tel-media-downloader-resume', 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction('tasks');
    const records = tx.objectStore('tasks').getAll();
    tx.oncomplete = () => { db.close(); resolve(records.result); };
  };
}));

test('Web A refresh retains its checkpoint, explains missing media context, and reconnects a changed session URL', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/a/', { context });
  await startInterrupted(first);
  const originalName = await first.locator('.filename').textContent();
  // A real refresh destroys the old document while its second request is pending.
  await first.reload();
  await preparePage(first);
  await installScript(first);
  await first.evaluate(() => downloadsReady);
  const second = first;
  await second.evaluate(() => {
    fetch = async () => response('video/mp4', null, '', 500);
    document.querySelector('[data-action="retry"]').click();
  });
  await second.waitForSelector('[data-state="failed"]');
  assert.match(await second.locator('.tel-task-resume-hint').textContent(), /reopen the original media/);
  assert.equal((await resumeRecords(second))[0].offset, 3);

  const result = await second.evaluate(async url => {
    fetch = async (url, options) => {
      requests.push({ url, range: options.headers.Range });
      return options.headers.Range === 'bytes=0-2'
        ? response('video/mp4', 'bytes 0-2/6', 'abc') : response('video/mp4', 'bytes 3-5/6', 'def');
    };
    await downloads.video(url);
    return { cards: document.querySelectorAll('.tel-task').length,
      fileName: saved[0].name, body: await blobs[0].text(), requests };
  }, freshUrl);
  assert.deepEqual(result, { cards: 1, fileName: originalName, body: 'abcdef', requests: [
    { url: freshUrl, range: 'bytes=0-2' }, { url: freshUrl, range: 'bytes=3-4194306' },
  ] });
});

test('legacy Web A records preserve their hash filename and choose only the same account, document and size', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/a/', { context, beforeScript: async () => {
    const url = 'https://web.telegram.org/a/progressive/document9007199254740993123:111?account=1';
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('tel-media-downloader-resume', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('tasks', { keyPath: 'id' });
        request.result.createObjectStore('chunks', { keyPath: ['id', 'offset'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(['tasks', 'chunks'], 'readwrite');
        tx.objectStore('tasks').put({ id: 'legacy-a', key: 'video:' + url, url,
          kind: 'video', fileName: '1i0dux2.mp4', offset: 3, total: 6, mime: 'video/mp4', validator: null });
        tx.objectStore('chunks').put({ id: 'legacy-a', offset: 0, data: new TextEncoder().encode('abc') });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
  } });
  await page.evaluate(url => {
    for (const src of [url.replace('account=1', 'account=2'), url + '&size=m',
      url.replace('9007199254740993123', '9007199254740993124'), url]) {
      const video = document.createElement('video');
      video.src = src;
      document.body.appendChild(video);
    }
    fetch = async (url, options) => {
      requests.push(url);
      return options.headers.Range === 'bytes=0-2'
        ? response('video/mp4', 'bytes 0-2/6', 'abc') : response('video/mp4', 'bytes 3-5/6', 'def');
    };
    document.querySelector('[data-action="retry"]').click();
  }, freshUrl);
  await page.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await page.evaluate(async () => ({ name: saved[0].name, body: await blobs[0].text(), requests, errors })), {
    name: '1i0dux2.mp4', body: 'abcdef', requests: [freshUrl, freshUrl], errors: [],
  });
});

test('restored incomplete blob URLs fail with a useful action without requesting a dead source or deleting the task', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/a/', { context });
  await first.evaluate(() => {
    fetch = async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    } }), { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '2097152' } });
    downloads.video('blob:https://web.telegram.org/old-page');
  });
  await first.waitForFunction(() => document.querySelector('.tel-task-details').textContent.includes('1.0 MB'));
  await first.close();
  const second = await openPage(browser, '', '/a/', { context });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="failed"]');
  assert.match(await second.locator('.tel-task-error').textContent(), /temporary media address/);
  assert.equal((await resumeRecords(second)).length, 1);
  assert.deepEqual(await second.evaluate(() => ({ requests, saved })), { requests: [], saved: [] });
});

test('fully cached blob media still saves after refresh without its expired address', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/a/', { context });
  await first.evaluate(() => {
    showSaveFilePicker = async () => ({ createWritable: async () => ({
      write: async () => {}, close: () => new Promise(() => {}), abort: async () => {},
    }) });
    fetch = async () => response('video/mp4', null, 'cached blob', 200);
    downloads.video('blob:https://web.telegram.org/expired-complete');
  });
  await first.waitForSelector('[data-state="saving"]');
  await first.close();
  const second = await openPage(browser, '', '/a/', { context });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(), requests, errors })), {
    body: 'cached blob', requests: [], errors: [],
  });
});
