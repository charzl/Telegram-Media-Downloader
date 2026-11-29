const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, openPage } = require('./helpers.cjs');
let browser, context;
const url = 'https://web.telegram.org/a/progressive/document6070998506972128261';
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await context?.close(); context = null; });

// Model Web A's native account-scoped read methods, including the document
// information that is lost when a browser document is refreshed.
const nativeFixture = ({ present = true, repair = true, fail = false, hold = false,
  peerId = '-1001234567890', accessHash = '7654321', dropFirstRead = false } = {}) => {
  Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, value: { state: 'activated' } });
  window.nativeHasDocument = present;
  window.nativeAccessHash = accessHash;
  window.nativeDropReads = dropFirstRead ? 1 : 0;
  window.bridgeCalls = [];
  window.bridgeClosed = 0;
  window.BroadcastChannel = class {
    constructor(name) { this.name = name; }
    close() { this.closed = true; bridgeClosed++; }
    postMessage(message) {
      bridgeCalls.push({ channel: this.name, ...message });
      queueMicrotask(() => {
        if (this.closed) return;
        if (message.name === 'broadcastLocalDbUpdateFull') {
          if (nativeDropReads > 0) { nativeDropReads--; return; }
          const id = '6070998506972128261';
          this.onmessage({ data: { type: 'localDbUpdateFull', localDb: {
            documents: nativeHasDocument ? { [id]: { id,
              localRepairInfo: repair ? { type: 'message', peerId, id: 123 } : undefined } } : {},
            chats: nativeAccessHash === null ? {} : { [peerId]: { accessHash: BigInt(nativeAccessHash) } },
          } } });
        } else if (message.name === 'fetchMessagesById' && !hold) {
          if (!fail) nativeHasDocument = true;
          this.onmessage({ data: { type: 'messageResponse', messageId: message.messageId, response: [] } });
        }
      });
    }
  };
};
const pageWithNative = async (options = {}) => openPage(browser, '', '/a/', {
  context, beforeScript: `(${nativeFixture.toString()})(${JSON.stringify(options)})`,
});
const readRecords = page => page.evaluate(() => new Promise(resolve => {
  const request = indexedDB.open('tel-media-downloader-resume', 1);
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction('tasks');
    const records = tx.objectStore('tasks').getAll();
    tx.oncomplete = () => { db.close(); resolve(records.result); };
  };
}));
const interrupted = async options => {
  context = await browser.newContext();
  const page = await pageWithNative(options);
  await page.evaluate(url => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      return requests.length === 1 ? response('video/mp4', 'bytes 0-2/6', 'abc') : new Promise(() => {});
    };
    downloads.video(url);
  }, url);
  await page.waitForFunction(() => requests.length === 2);
  return page;
};
const finishSource = page => page.evaluate(() => {
  fetch = async (url, options) => {
    if (!nativeHasDocument) throw new Error('Native document information is missing');
    requests.push(options.headers.Range);
    return options.headers.Range === 'bytes=0-2' ? response('video/mp4', 'bytes 0-2/6', 'abc')
      : response('video/mp4', 'bytes 3-5/6', 'def');
  };
});

test('downloads remember their native source message and Retry restores missing document information before continuing', async () => {
  const first = await interrupted();
  assert.deepEqual((await readRecords(first))[0].sourceMessage, {
    account: '1', documentId: '6070998506972128261', peerId: '-1001234567890', messageId: 123, accessHash: '7654321',
  });
  await first.close();
  const second = await pageWithNative({ present: false });
  await finishSource(second);
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(), requests,
    methods: bridgeCalls.map(call => call.name), restore: bridgeCalls[1].args, errors })), {
    body: 'abcdef', requests: ['bytes=0-2', 'bytes=3-4194306'],
    methods: ['broadcastLocalDbUpdateFull', 'fetchMessagesById', 'broadcastLocalDbUpdateFull'],
    restore: [{ chat: { id: '-1001234567890', accessHash: '7654321' }, messageIds: [123] }], errors: [],
  });
});

test('legacy tasks missing their source stop clearly and keep progress for both Retry and Restart', async () => {
  const first = await interrupted({ repair: false });
  await first.close();
  const second = await pageWithNative({ present: false });
  for (const action of ['retry', 'restart']) {
    await second.locator(`[data-action="${action}"]`).click();
    await second.waitForSelector('[data-state="failed"]');
    assert.match(await second.locator('.tel-task-error').textContent(), /original video\/message/);
    assert.equal((await readRecords(second))[0].offset, 3);
  }
  assert.deepEqual(await second.evaluate(() => requests), []);
  // Reopening the original video supplies its native document again. The same
  // Retry now saves the source reference and continues the existing checkpoint.
  await second.evaluate(() => { nativeHasDocument = true; });
  await finishSource(second);
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="handedOff"]');
  assert.equal(await second.evaluate(() => blobs[0].text()), 'abcdef');
});

test('source restoration failure preserves old parts instead of restarting from a cached prefix', async () => {
  const first = await interrupted();
  await first.close();
  const second = await pageWithNative({ present: false, fail: true });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="failed"]');
  assert.match(await second.locator('.tel-task-error').textContent(), /Could not restore/);
  assert.equal((await readRecords(second))[0].offset, 3);
  assert.deepEqual(await second.evaluate(() => requests), []);
});

test('Pause interrupts source restoration without discarding its checkpoint', async () => {
  const first = await interrupted();
  await first.close();
  const second = await pageWithNative({ present: false, hold: true });
  await second.locator('[data-action="retry"]').click();
  await second.waitForFunction(() => bridgeCalls.some(call => call.name === 'fetchMessagesById'));
  await second.locator('[data-action="pause"]').click();
  await second.waitForSelector('[data-state="paused"]');
  assert.equal((await readRecords(second))[0].offset, 3);
  assert.equal(await second.evaluate(() => bridgeClosed), 2);
});

test('diagnostic exports include the source message reference without its access hash', async () => {
  const page = await interrupted();
  await page.locator('[data-action="details"]').click();
  const record = await page.evaluate(async () => JSON.parse(await blobs[0].text()).records[0]);
  assert.deepEqual(record.sourceMessage, { account: '1', documentId: '6070998506972128261', peerId: '-1001234567890', messageId: 123 });
  assert.equal(JSON.stringify(record).includes('7654321'), false);
});

test('a source reference from another account is never used to fetch a message', async () => {
  const first = await interrupted();
  await first.evaluate(() => new Promise(resolve => {
    const request = indexedDB.open('tel-media-downloader-resume', 1);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('tasks', 'readwrite');
      const records = tx.objectStore('tasks').getAll();
      records.onsuccess = () => {
        const task = records.result[0];
        task.sourceMessage.account = '2';
        tx.objectStore('tasks').put(task);
      };
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  }));
  await first.close();
  const second = await pageWithNative({ present: false });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="failed"]');
  assert.deepEqual(await second.evaluate(() => bridgeCalls.map(call => call.name)), ['broadcastLocalDbUpdateFull']);
  assert.equal((await readRecords(second))[0].offset, 3);
});

test('fully cached Web A files can be saved without restoring any native document information', async () => {
  context = await browser.newContext();
  const first = await pageWithNative();
  await first.evaluate(url => {
    showSaveFilePicker = async () => ({ createWritable: async () => ({
      write: async () => {}, close: () => new Promise(() => {}), abort: async () => {},
    }) });
    fetch = async () => response('video/mp4', null, 'abcdef', 200);
    downloads.video(url);
  }, url);
  await first.waitForSelector('[data-state="saving"]');
  await first.close();
  const second = await pageWithNative({ present: false });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(), bridgeCalls, requests })), {
    body: 'abcdef', bridgeCalls: [], requests: [],
  });
});

test('basic groups whose ID starts with -100 restore without requiring a channel access hash', async () => {
  const first = await interrupted({ peerId: '-10042', accessHash: null });
  assert.deepEqual((await readRecords(first))[0].sourceMessage, {
    account: '1', documentId: '6070998506972128261', peerId: '-10042', messageId: 123, accessHash: undefined,
  });
  await first.close();
  const second = await pageWithNative({ present: false, peerId: '-10042', accessHash: null });
  await finishSource(second);
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(),
    methods: bridgeCalls.map(call => call.name), restore: bridgeCalls[1].args })), {
    body: 'abcdef',
    methods: ['broadcastLocalDbUpdateFull', 'fetchMessagesById', 'broadcastLocalDbUpdateFull'],
    restore: [{ chat: { id: '-10042', accessHash: undefined }, messageIds: [123] }],
  });
});

test('channels missing a saved access hash recover it from live localDb chats or fail cleanly', async () => {
  const first = await interrupted({ peerId: '-1001234567890', accessHash: null });
  await first.close();
  // Without accessHash in either the saved record or live localDb, Retry stops cleanly.
  const missing = await pageWithNative({ present: false, peerId: '-1001234567890', accessHash: null });
  await missing.locator('[data-action="retry"]').click();
  await missing.waitForSelector('[data-state="failed"]');
  assert.match(await missing.locator('.tel-task-error').textContent(), /original video\/message/);
  assert.equal((await readRecords(missing))[0].offset, 3);
  await missing.close();
  // When live localDb.chats has the channel's accessHash, Retry uses it and continues.
  const recovered = await pageWithNative({ present: false, peerId: '-1001234567890', accessHash: '7654321' });
  await finishSource(recovered);
  await recovered.locator('[data-action="retry"]').click();
  await recovered.waitForSelector('[data-state="handedOff"]');
  assert.equal(await recovered.evaluate(() => blobs[0].text()), 'abcdef');
});

test('Retry survives a Web A startup race where the first localDb query is dropped before multitab init', async () => {
  const first = await interrupted();
  await first.close();
  const second = await pageWithNative({ present: false, dropFirstRead: true });
  await finishSource(second);
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="handedOff"]');
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(),
    methods: bridgeCalls.map(call => call.name), errors })), {
    body: 'abcdef',
    methods: ['broadcastLocalDbUpdateFull', 'broadcastLocalDbUpdateFull', 'fetchMessagesById', 'broadcastLocalDbUpdateFull'],
    errors: [],
  });
});

test('auto-restart checks Web A source before probing byte zero so a cached prefix never wipes progress', async () => {
  const first = await interrupted({ repair: false });
  await first.close();
  // Start with the document present so initial preparation passes, then simulate
  // the document disappearing mid-resume while byte 0 remains in the SW cache.
  const second = await pageWithNative({ present: true, repair: false });
  await second.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      if (options.headers.Range === 'bytes=0-2') {
        nativeHasDocument = false;
        return response('video/mp4', 'bytes 0-2/6', 'xxx');
      }
      return response('video/mp4', 'bytes 0-2/6', 'abc');
    };
  });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="failed"]');
  assert.match(await second.locator('.tel-task-error').textContent(), /original video\/message/);
  assert.equal((await readRecords(second))[0].offset, 3);
  assert.deepEqual(await second.evaluate(() => requests), ['bytes=0-2']);
});

test('a task with a saved source fails safely if the Web A worker bridge is unavailable instead of wiping progress', async () => {
  const first = await interrupted();
  await first.close();
  const second = await openPage(browser, '', '/a/', {
    context,
    beforeScript: () => {
      Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, value: { state: 'activated' } });
      window.BroadcastChannel = class {
        close() {}
        postMessage() { throw new Error('Bridge closed'); }
      };
    },
  });
  await second.locator('[data-action="retry"]').click();
  await second.waitForSelector('[data-state="failed"]');
  assert.match(await second.locator('.tel-task-error').textContent(), /Could not restore/);
  assert.equal((await readRecords(second))[0].offset, 3);
  assert.deepEqual(await second.evaluate(() => requests), []);
});
