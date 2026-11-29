const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, openPage } = require('./helpers.cjs');
let browser, context;
const url = 'https://web.telegram.org/a/progressive/document6070998506972128261';
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await context?.close(); context = null; });
const newPage = async () => {
  context = await browser.newContext();
  return openPage(browser, '', '/a/', { context });
};
const submitLink = async (page, address = url, kind = 'video') => {
  if (await page.locator('#tel-download-history-launcher').isVisible()) {
    await page.locator('#tel-download-history-launcher').click();
  } else if (!await page.locator('#tel-download-settings').isVisible()) {
    await page.locator('.tel-settings-toggle').click();
  }
  await page.locator('#tel-media-link').fill(address);
  await page.locator('#tel-media-kind').selectOption(kind);
  await page.locator('[data-action="link-download"]').click();
};

test('a pasted Web A document downloads through ranged streaming and keeps the save-picker gesture', async () => {
  const page = await newPage();
  await page.evaluate(() => {
    window.writes = [];
    window.pickerGestures = [];
    showSaveFilePicker = () => {
      pickerGestures.push(navigator.userActivation.isActive);
      return Promise.resolve({ name: 'chosen.mp4', createWritable: async () => ({
        write: async bytes => writes.push(new TextDecoder().decode(bytes)), close: async () => {}, abort: async () => {},
      }) });
    };
    fetch = async (url, options) => {
      requests.push({ url, range: options.headers.Range });
      return requests.length === 1 ? response('video/mp4', 'bytes 0-2/6', 'abc')
        : response('video/mp4', 'bytes 3-5/6', 'def');
    };
  });
  await submitLink(page);
  await page.waitForSelector('[data-state="completed"]');
  assert.deepEqual(await page.evaluate(() => ({ body: writes.join(''), pickerGestures, requests, errors })), {
    body: 'abcdef', pickerGestures: [true], requests: [
      { url, range: 'bytes=0-4194303' }, { url, range: 'bytes=3-4194306' },
    ], errors: [],
  });
});

test('pasting the same document after interruption resumes its saved task instead of downloading its prefix again', async () => {
  const first = await newPage();
  await first.evaluate(url => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      return requests.length === 1 ? response('video/mp4', 'bytes 0-2/6', 'abc') : new Promise(() => {});
    };
    downloads.video(url);
  }, url);
  await first.waitForFunction(() => requests.length === 2);
  const originalId = await first.locator('.tel-task').getAttribute('id');
  await first.close();
  const second = await openPage(browser, '', '/a/', { context });
  await second.evaluate(() => {
    fetch = async (url, options) => {
      requests.push(options.headers.Range);
      return options.headers.Range === 'bytes=0-2' ? response('video/mp4', 'bytes 0-2/6', 'abc')
        : response('video/mp4', 'bytes 3-5/6', 'def');
    };
  });
  await submitLink(second, url + ':123?session=new');
  await second.waitForSelector('[data-state="handedOff"]');
  assert.equal(await second.locator('.tel-task').count(), 1);
  assert.equal(await second.locator('.tel-task').getAttribute('id'), originalId);
  assert.deepEqual(await second.evaluate(async () => ({ body: await blobs[0].text(), requests, errors })), {
    body: 'abcdef', requests: ['bytes=0-2', 'bytes=3-4194306'], errors: [],
  });
});

test('unrecognized, cross-site and blob links report an error without creating a task or sending requests', async () => {
  const page = await newPage();
  for (const address of ['', '1i0dux2.mp4', url.replace('web.telegram.org', 'example.org'),
    'https://web.telegram.org/a/#123', 'blob:https://web.telegram.org/expired']) {
    await submitLink(page, address);
    assert.equal(await page.locator('.tel-link-error').isVisible(), true);
  }
  assert.deepEqual(await page.evaluate(() => ({ requests, tasks: document.querySelectorAll('.tel-task').length, errors })), {
    requests: [], tasks: 0, errors: [],
  });
});

test('pasted media without Telegram context exposes its real failure and the reopen-media action', async () => {
  const page = await newPage();
  await page.evaluate(() => { fetch = async () => response('video/mp4', null, '', 500); });
  await submitLink(page);
  await page.waitForSelector('[data-state="failed"]');
  assert.match(await page.locator('.tel-task-error').textContent(), /HTTP 500/);
  assert.match(await page.locator('.tel-task-resume-hint').textContent(), /reopen the original media/);
  assert.equal(await page.evaluate(() => saved.length), 0);
});

test('the media type selector supports audio and the Web A link form fits a narrow screen', async () => {
  const page = await newPage();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => { fetch = async () => response('audio/ogg', 'bytes 0-2/3', 'ogg'); });
  await submitLink(page, url, 'audio');
  await page.waitForSelector('[data-state="handedOff"]');
  assert.equal(await page.evaluate(() => blobs[0].type), 'audio/ogg');
  await page.locator('.tel-settings-toggle').click();
  assert.equal(await page.locator('#tel-link-download').evaluate(node => node.scrollWidth <= node.clientWidth), true);
});
