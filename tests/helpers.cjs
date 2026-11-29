const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const source = fs.readFileSync(path.join(__dirname, '../src/tel_download.js'), 'utf8')
  .replace('logger.info("Completed script setup.");',
    'window.downloads = { video: tel_download_video, audio: tel_download_audio, image: tel_download_image }; window.downloadsReady = resumeTasksReady; window.downloadI18n = { messages: UI_MESSAGES, languages: UI_LANGUAGES, translate };');

exports.launch = () => chromium.launch({
  headless: true,
  ...(process.env.TEL_TEST_BROWSER ? { executablePath: process.env.TEL_TEST_BROWSER } : {}),
});

exports.installScript = page => page.addScriptTag({ content: source });

// Playwright 1.58 treats the Promise returned by an async waitForFunction
// predicate as truthy, even when it resolves to false. Await each check here.
exports.waitForPage = async (page, predicate, argument) => {
  const deadline = Date.now() + 5000;
  while (true) {
    const value = await page.evaluate(predicate, argument);
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for asynchronous page state');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

exports.openPage = async (browser, html = '', pathname = '/k/', options = {}) => {
  const page = options.context ? await options.context.newPage()
    : await browser.newPage({ locale: options.locale || 'en-US' });
  await page.route('**/*', route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: html })
    : route.abort());
  await page.goto('https://web.telegram.org' + pathname);
  await exports.preparePage(page);
  if (options.beforeScript) await page.evaluate(options.beforeScript);
  await exports.installScript(page);
  await page.evaluate(() => downloadsReady);
  return page;
};

exports.preparePage = page => page.evaluate(() => {
    window.ticks = [];
    window.setInterval = fn => ticks.push(fn);
    window.refresh = () => ticks.forEach(fn => fn());
    window.unsafeWindow = window;
    delete window.showSaveFilePicker;
    window.saved = [];
    window.blobs = [];
    window.requests = [];
    window.errors = [];
    window.console.error = (...args) => errors.push(args.map(String).join(' '));
    window.addEventListener('unhandledrejection', event => {
      errors.push(String(event.reason));
      event.preventDefault();
    });
    window.addEventListener('error', event => {
      errors.push(event.message);
      event.preventDefault();
    });
    HTMLAnchorElement.prototype.click = function () {
      saved.push({ name: this.download, href: this.href });
    };
    URL.createObjectURL = blob => { blobs.push(blob); return 'blob:test'; };
    URL.revokeObjectURL = () => {};
    window.response = (type, range, body = 'abc', status = 206) => new Response(body, {
      status,
      headers: { 'Content-Type': type, ...(range ? { 'Content-Range': range } : {}) },
    });
    window.fetch = async (url, options) => {
      requests.push({ url, range: options?.headers?.Range });
      return response(/\.(jpg|jpeg|png)$/.test(url) ? 'image/jpeg' : 'video/mp4', 'bytes 0-2/3');
    };
    window.settle = () => new Promise(resolve => setTimeout(resolve, 50));
    window.accelerateRetries = true;
    window.retryDelays = [];
    window.retryLabels = [];
    const timeout = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      const retryingCard = document.querySelector('.tel-task[data-state="retrying"]');
      if (accelerateRetries && retryingCard && delay >= 1000 && delay <= 60000) {
        retryDelays.push(delay);
        retryLabels.push(retryingCard.querySelector('.progress p').textContent);
        return timeout(callback, 0, ...args);
      }
      return timeout(callback, delay, ...args);
    };
    window.waitUntil = async condition => {
      const deadline = performance.now() + 5000;
      while (!await condition()) {
        if (performance.now() > deadline) throw new Error('Timed out waiting for download state');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
});

exports.media = content => `<div class="media-viewer-whole"><div class="media-viewer-movers"><div class="media-viewer-aspecter">${content}</div></div><div class="media-viewer-topbar"><div class="media-viewer-buttons"></div></div></div>`;
