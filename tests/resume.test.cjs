const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, openPage, waitForPage } = require('./helpers.cjs');
let browser;
let context;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await context?.close(); context = null; });

const inspectCache = page => page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('tel-media-downloader-resume', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const read = store => new Promise(resolve => {
    const request = db.transaction(store).objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result);
  });
  const tasks = await read('tasks');
  const chunks = await read('chunks');
  db.close();
  return { offsets: tasks.map(task => task.offset), chunks: chunks.map(chunk => ({ offset: chunk.offset,
    size: chunk.data?.byteLength ?? chunk.blob.size })) };
});

const interruptedDownload = async page => {
  await page.evaluate(async () => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      if (requests.length === 1) return response('video/mp4', 'bytes 0-2/9', 'abc');
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('d'));
      } }), { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 3-5/9' } });
    };
    window.done = downloads.video('https://test.invalid/movie.mp4');
  });
  await page.waitForFunction(() => requests.length === 2);
};

const finishResumedDownload = async page => {
  await page.evaluate(() => {
    fetch = async (url, options) => {
      const range = options.headers.Range;
      requests.push(range);
      if (range === 'bytes=0-2') return response('video/mp4', 'bytes 0-2/9', 'abc');
      if (range.startsWith('bytes=3-')) return response('video/mp4', 'bytes 3-5/9', 'def');
      if (range.startsWith('bytes=6-')) return response('video/mp4', 'bytes 6-8/9', 'ghi');
      throw new Error('Unexpected range: ' + range);
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForFunction(() => ['handedOff', 'failed'].includes(document.querySelector('.tel-task').dataset.state));
  assert.equal(await page.locator('.tel-task').getAttribute('data-state'), 'handedOff',
    await page.locator('.tel-task-error').textContent());
};

test('a new page restores only committed chunks and resumes without duplicating a partial response', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  assert.deepEqual(await inspectCache(first), { offsets: [3], chunks: [{ offset: 0, size: 3 }] });
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  assert.equal(await second.locator('.tel-task').getAttribute('data-state'), 'paused');
  assert.match(await second.locator('.tel-task-details').textContent(), /3 B \/ 9 B/);
  assert.deepEqual(await second.evaluate(() => requests), []);
  await finishResumedDownload(second);
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(), requests, errors })), {
    body: 'abcdefghi', requests: ['bytes=0-2', 'bytes=3-4194306', 'bytes=6-4194309'], errors: [],
  });
  assert.deepEqual(await inspectCache(second), { offsets: [], chunks: [] });
});

test('changed media restarts from zero instead of appending it to cached bytes', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      return requests.length === 1 ? response('video/mp4', 'bytes 0-2/9', 'XYZ')
        : response('video/mp4', null, 'XYZabcdef', 200);
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await second.waitForFunction(() => document.querySelector('.tel-task').dataset.state === 'handedOff');
  assert.deepEqual(await second.evaluate(async () => ({ requests, body: await blobs[0].text(), errors })), {
    requests: ['bytes=0-2', 'bytes=0-4095', 'bytes=0-4194303'], body: 'XYZabcdef', errors: [],
  });
  assert.deepEqual(await inspectCache(second), { offsets: [], chunks: [] });
});

test('storage failure does not advance the checkpoint and retry rebuilds the complete file', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/k/', { context });
  const failed = await page.evaluate(async () => {
    window.originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.name === 'chunks' && value.offset === 3) throw new DOMException('Cache full', 'QuotaExceededError');
      return originalPut.call(this, value, ...args);
    };
    fetch = async (url, options) => options.headers.Range.startsWith('bytes=0-')
      ? response('video/mp4', 'bytes 0-2/9', 'abc') : response('video/mp4', 'bytes 3-5/9', 'def');
    return await downloads.video('https://test.invalid/movie.mp4');
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.received, 3);
  assert.match(await page.locator('.tel-task-error').textContent(), /Cannot save resume data/);
  assert.deepEqual(await inspectCache(page), { offsets: [3], chunks: [{ offset: 0, size: 3 }] });
  await page.evaluate(() => { IDBObjectStore.prototype.put = originalPut; });
  await finishResumedDownload(page);
  assert.equal(await page.evaluate(() => blobs[0].text()), 'abcdefghi');
});

test('another tab cannot resume or delete an active download', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  const second = await openPage(browser, '', '/k/', { context });
  await second.locator('[data-action="retry"]').click();
  await second.waitForFunction(() => document.querySelector('.tel-task').dataset.state === 'failed');
  assert.match(await second.locator('.tel-task-error').textContent(), /another tab/);
  // Await the asynchronous handler, not just dispatching its click. Otherwise
  // the first tab could close before the delete attempt checks its lock.
  await second.evaluate(() => document.querySelector('[data-action="dismiss"]').onclick());
  assert.equal(await second.locator('.tel-task').count(), 1);
  assert.deepEqual(await inspectCache(first), { offsets: [3], chunks: [{ offset: 0, size: 3 }] });
  assert.deepEqual(await second.evaluate(() => requests), []);
  await first.close();
  // Closing a page and the browser process releasing its locks are separate
  // events. Wait for the latter before simulating the next user attempt.
  await waitForPage(second, async () => {
    const { held } = await navigator.locks.query();
    return !held.some(lock => lock.name.startsWith('tel-media-download:'));
  });
  await finishResumedDownload(second);
  assert.equal(await second.evaluate(() => blobs[0].text()), 'abcdefghi');
});

test('resuming waits for a short lock handover instead of rejecting the new owner', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.evaluate(() => {
    const id = document.querySelector('.tel-task').id.replace('tel-downloader-progress-', '');
    window.handover = navigator.locks.request('tel-media-download:' + id, () => new Promise(resolve => {
      window.releaseHandover = resolve;
    }));
  });
  await second.waitForFunction(() => typeof releaseHandover === 'function');
  const done = finishResumedDownload(second);
  // Attach a rejection handler immediately while coordinating the lock owner.
  done.catch(() => {});
  await waitForPage(second, async () => {
    const { pending } = await navigator.locks.query();
    return pending.some(lock => lock.name.startsWith('tel-media-download:'));
  });
  await second.evaluate(() => releaseHandover());
  await done;
  assert.equal(await second.evaluate(() => blobs[0].text()), 'abcdefghi');
});

test('removing an interrupted task deletes its saved bytes and it is not restored', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.locator('[data-action="dismiss"]').click();
  await second.waitForFunction(() => !document.querySelector('.tel-task'));
  assert.deepEqual(await inspectCache(second), { offsets: [], chunks: [] });
  await second.close();
  const third = await openPage(browser, '', '/k/', { context });
  assert.equal(await third.locator('.tel-task').count(), 0);
});

test('a refreshed Telegram file reference reconnects to the same document checkpoint', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await first.evaluate(async () => {
    fetch = async (url, options) => options.headers.Range.startsWith('bytes=0-')
      ? response('video/mp4', 'bytes 0-2/6', 'abc') : response('video/mp4', null, 'expired', 404);
    const metadata = { dcId: 5, location: { _: 'inputDocumentFileLocation', id: '42', file_reference: 'old' }, fileName: 'movie.mp4' };
    await downloads.video('https://test.invalid/stream/' + encodeURIComponent(JSON.stringify(metadata)));
  });
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  const result = await second.evaluate(async () => {
    const metadata = { dcId: 5, location: { _: 'inputDocumentFileLocation', id: '42', file_reference: 'fresh' }, fileName: 'movie.mp4' };
    const url = 'https://test.invalid/stream/' + encodeURIComponent(JSON.stringify(metadata));
    fetch = async (requestedUrl, options) => {
      requests.push(requestedUrl === url);
      return options.headers.Range === 'bytes=0-2'
        ? response('video/mp4', 'bytes 0-2/6', 'abc') : response('video/mp4', 'bytes 3-5/6', 'def');
    };
    await downloads.video(url);
    return { cards: document.querySelectorAll('.tel-task').length, requests, body: await blobs[0]?.text(), errors };
  });
  assert.deepEqual(result, { cards: 1, requests: [true, true], body: 'abcdef', errors: [] });
});

test('fully cached media can be saved after a restart without fetching the source again', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await first.evaluate(() => {
    window.showSaveFilePicker = async () => ({ name: 'chosen.mp4', createWritable: async () => ({
      write: async () => {}, close: () => new Promise(() => {}), abort: async () => {},
    }) });
    downloads.video('https://test.invalid/movie.mp4');
  });
  await first.waitForFunction(() => document.querySelector('.tel-task')?.dataset.state === 'saving');
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.locator('[data-action="retry"]').click();
  await second.waitForFunction(() => saved.length === 1);
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(), requests, name: saved[0].name })), {
    body: 'abc', requests: [], name: 'chosen.mp4',
  });
});

test('removing an active download discards committed chunks', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(page);
  await page.evaluate(() => document.querySelector('[data-action="dismiss"]').onclick());
  await page.evaluate(() => done);
  assert.equal(await page.locator('.tel-task').count(), 0);
  assert.deepEqual(await inspectCache(page), { offsets: [], chunks: [] });
});

test('cancelling the resume save picker keeps the checkpoint for later', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.evaluate(() => {
    window.showSaveFilePicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    document.querySelector('[data-action="retry"]').click();
  });
  await second.waitForFunction(() => document.querySelector('.tel-task').dataset.state === 'paused');
  assert.deepEqual(await inspectCache(second), { offsets: [3], chunks: [{ offset: 0, size: 3 }] });
  assert.deepEqual(await second.evaluate(() => ({ requests, errors })), { requests: [], errors: [] });
});

test('a missing cached chunk restarts from the source without assembling damaged cached data', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('tel-media-downloader-resume', 1);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('chunks', 'readwrite');
        tx.objectStore('chunks').clear();
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      return response('video/mp4', null, 'abcdefghi', 200);
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await second.waitForFunction(() => document.querySelector('.tel-task').dataset.state === 'handedOff');
  assert.deepEqual(await second.evaluate(async () => ({ requests, body: await blobs[0].text() })), {
    requests: ['bytes=0-4095', 'bytes=0-4194303'], body: 'abcdefghi',
  });
});

test('a changed strong ETag triggers a fresh download even when the overlap bytes match', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await first.evaluate(async () => {
    fetch = async (url, options) => {
      if (!options.headers.Range.startsWith('bytes=0-')) return response('video/mp4', null, 'failed', 500);
      const res = response('video/mp4', 'bytes 0-2/6', 'abc');
      res.headers.set('ETag', '"original"');
      return res;
    };
    await downloads.video('https://test.invalid/movie.mp4');
  });
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  await second.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers['If-Range']);
      const res = requests.length === 1 ? response('video/mp4', 'bytes 0-2/6', 'abc')
        : response('video/mp4', null, 'abcdef', 200);
      res.headers.set('ETag', '"changed"');
      return res;
    };
    document.querySelector('[data-action="retry"]').click();
  });
  await second.waitForFunction(() => document.querySelector('.tel-task').dataset.state === 'handedOff');
  assert.deepEqual(await second.evaluate(async () => ({ requests, body: await blobs[0].text() })), {
    requests: ['"original"', undefined, undefined], body: 'abcdef',
  });
});

for (const action of ['dismiss']) {
  test(`${action} deletes active task data and reopening the page cannot restore it`, async () => {
    context = await browser.newContext();
    const first = await openPage(browser, '', '/k/', { context });
    await interruptedDownload(first);
    assert.deepEqual((await inspectCache(first)).offsets, [3]);
    await first.evaluate(action => document.querySelector(`[data-action="${action}"]`).onclick(), action);
    await first.evaluate(() => done);
    assert.deepEqual(await inspectCache(first), { offsets: [], chunks: [] });
    assert.equal(await first.locator('.tel-task').count(), action === 'dismiss' ? 0 : 1);
    await first.close();
    const second = await openPage(browser, '', '/k/', { context });
    assert.equal(await second.locator('.tel-task').count(), 0);
    assert.deepEqual(await inspectCache(second), { offsets: [], chunks: [] });
    assert.deepEqual(await second.evaluate(() => requests), []);
  });

  test(`${action} waits for pending registration before deleting the record`, async () => {
    context = await browser.newContext();
    const page = await openPage(browser, '', '/k/', { context });
    await page.evaluate(() => {
      const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
      let hold = true;
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
        ...descriptor,
        set(callback) {
          if (hold && this.mode === 'readwrite' && this.objectStoreNames.contains('tasks')) {
            hold = false;
            descriptor.set.call(this, event => { window.releaseRegistration = () => callback.call(this, event); });
          } else descriptor.set.call(this, callback);
        },
      });
      window.done = downloads.video('https://test.invalid/pending.mp4');
    });
    await page.waitForFunction(() => typeof releaseRegistration === 'function');
    await page.evaluate(action => { window.removal = document.querySelector(`[data-action="${action}"]`).onclick(); }, action);
    await page.evaluate(async () => { releaseRegistration(); await removal; await done; });
    assert.deepEqual(await inspectCache(page), { offsets: [], chunks: [] });
    assert.deepEqual(await page.evaluate(() => requests), []);
    await page.close();
    const reopened = await openPage(browser, '', '/k/', { context });
    assert.equal(await reopened.locator('.tel-task').count(), 0);
  });
}

test('removing a task before its picker resolves prevents late database registration', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/k/', { context });
  await page.evaluate(async () => {
    showSaveFilePicker = () => new Promise(resolve => { window.finishPicker = resolve; });
    window.done = downloads.video('https://test.invalid/picker.mp4');
    await document.querySelector('[data-action="dismiss"]').onclick();
    finishPicker(null);
    await done;
    await settle();
  });
  assert.deepEqual(await inspectCache(page), { offsets: [], chunks: [] });
  assert.equal(await page.locator('.tel-task').count(), 0);
  assert.deepEqual(await page.evaluate(() => requests), []);
});

test('Pause retains committed data, survives reopening, and Resume continues from its checkpoint', async () => {
  context = await browser.newContext();
  const first = await openPage(browser, '', '/k/', { context });
  await interruptedDownload(first);
  assert.equal(await first.locator('[data-action="cancel"]').count(), 0);
  await first.evaluate(() => document.querySelector('[data-action="pause"]').onclick());
  assert.equal(await first.locator('.tel-task').getAttribute('data-state'), 'paused');
  assert.deepEqual(await inspectCache(first), { offsets: [3], chunks: [{ offset: 0, size: 3 }] });
  assert.equal(await first.locator('[data-action="retry"]').textContent(), 'Resume');
  await first.close();
  const second = await openPage(browser, '', '/k/', { context });
  assert.equal(await second.locator('.tel-task').getAttribute('data-state'), 'paused');
  await finishResumedDownload(second);
  assert.equal(await second.evaluate(() => blobs[0].text()), 'abcdefghi');
  assert.deepEqual(await second.evaluate(() => requests), ['bytes=0-2', 'bytes=3-4194306', 'bytes=6-4194309']);
  assert.deepEqual(await inspectCache(second), { offsets: [], chunks: [] });
});

test('Pause during retry backoff preserves the task and Resume can finish it', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/k/', { context });
  await page.evaluate(() => {
    accelerateRetries = false;
    fetch = async () => { requests.push('failed'); throw new TypeError('Offline'); };
    window.done = downloads.video('https://test.invalid/retry.mp4');
  });
  await page.waitForSelector('[data-state="retrying"]');
  await page.evaluate(() => document.querySelector('[data-action="pause"]').onclick());
  assert.deepEqual((await inspectCache(page)).offsets, [0]);
  assert.equal(await page.locator('.tel-task').getAttribute('data-state'), 'paused');
  await page.evaluate(() => {
    fetch = async () => { requests.push('resumed'); return response('video/mp4', 'bytes 0-2/3'); };
    document.querySelector('[data-action="retry"]').click();
  });
  await page.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await page.evaluate(() => requests), ['failed', 'resumed']);
  assert.deepEqual(await inspectCache(page), { offsets: [], chunks: [] });
});

test('Pause then Resume ignores a late picker result from the previous run', async () => {
  context = await browser.newContext();
  const page = await openPage(browser, '', '/k/', { context });
  await page.evaluate(async () => {
    showSaveFilePicker = () => new Promise(resolve => { window.oldPicker = resolve; });
    downloads.video('https://test.invalid/picker.mp4');
    await document.querySelector('[data-action="pause"]').onclick();
  });
  assert.equal(await page.locator('.tel-task').getAttribute('data-state'), 'paused');
  await page.evaluate(() => {
    delete window.showSaveFilePicker;
    document.querySelector('[data-action="retry"]').click();
    oldPicker(null);
  });
  await page.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await page.evaluate(() => ({ requests: requests.length, saved: saved.length, errors })),
    { requests: 1, saved: 1, errors: [] });
  assert.deepEqual(await inspectCache(page), { offsets: [], chunks: [] });
});
