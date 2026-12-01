const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { readFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const path = require('node:path');

const app = 'https://harmony.jacobcole.net';
const backend = 'https://globalbr.ai/api/ingest/harmony/v1';
const modulePath = path.resolve(__dirname, '../noos-debug-transfer.js');
const fixture = `<!doctype html><main>
  <div id="firstDebugNotice">Notice</div>
  <div id="panel"><input type="checkbox" checked><p class="hint"></p></div>
</main><script>
window.HARMONY_DEBUG_UPLOAD_ENABLED = true;
window.HARMONY_DEBUG_ENDPOINT = ${JSON.stringify(backend)};
const panel = document.querySelector('#panel');
const debug = {enabled: true, panel, async rows(){return []},
 async write(){}, stop(){}, async review(){}};
panel.querySelector('input').addEventListener('change', event => {
 debug.enabled = event.target.checked;
});
window.harmonyDebug = debug;
</script><script src="/noos-debug-transfer.js"></script>`;

async function waitForStore(page, predicate) {
  for (let attempt=0;attempt<250;attempt++) {
    if (await page.evaluate(predicate)) return;
    await page.waitForTimeout(40);
  }
  throw Error('Local receipt state did not settle');
}

(async () => {
  const browser = await chromium.launch({
    headless: true, chromiumSandbox: true,
    executablePath: process.env.HARMONY_CHROME || '/opt/google/chrome/chrome',
    args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    const requests = [];
    const unexpected = [];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => {
      unexpected.push(route.request().url());
      return route.abort();
    });
    const script = await readFile(modulePath, 'utf8');
    await context.route(app + '/', route => route.fulfill({ contentType: 'text/html', body: fixture }));
    await context.route(app + '/noos-debug-transfer.js', route =>
      route.fulfill({ contentType: 'application/javascript', body: script }));

    const deviceId = 'a'.repeat(32);
    const token = 'hdi_' + deviceId + '.' + 'b'.repeat(43);
    let epoch = 0;
    let holdRemoval = true;
    let holdSave = true;
    await context.route(backend + '/**', async route => {
      const request = route.request();
      const method = request.method();
      const pathname = new URL(request.url()).pathname.slice(new URL(backend).pathname.length);
      const headers = {
        'Access-Control-Allow-Origin': app,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Upload-Epoch, X-Chunk-Kind',
        'Access-Control-Allow-Methods': 'POST, PUT, DELETE, OPTIONS',
      };
      const reply = (status, value) => route.fulfill({ status, headers, json: value });
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      requests.push({ method, pathname });
      if (method === 'POST' && pathname === '/devices') {
        return reply(201, { deviceId, token, epoch });
      }
      assert.ok(['PUT', 'DELETE'].includes(method), 'device route must remain write/delete only');
      assert.equal(await request.headerValue('authorization'), 'Bearer ' + token);
      if (method === 'PUT') {
        if (holdSave) return route.abort();
        return reply(200, {
          saved: true, id: pathname.split('/').at(-1), epoch,
          diagnostic: 'synthetic reply marker', deviceId, token,
        });
      }
      if (holdRemoval) return reply(202, {
        deleted: true, epoch: 1, sessionCount: 1, deletedCount: 0,
        cleanupComplete: false, reconciliationRequired: true,
      });
      epoch = 1;
      return reply(200, {
        deleted: true, epoch, sessionCount: 1, deletedCount: 1,
        cleanupComplete: true, reconciliationRequired: false, token,
      });
    });

    await page.goto(app + '/');
    await page.waitForFunction(() => window.harmonyDebugUpload?.noticed);
    async function download(pageForExport=page) {
      const transferCount = requests.length;
      const downloading = pageForExport.waitForEvent('download');
      await pageForExport.getByRole('button', { name: 'Export transfer receipts' }).click();
      const file = await downloading;
      assert.equal(file.suggestedFilename(), 'harmony-transfer-receipts.json');
      const text = await readFile(await file.path(), 'utf8');
      await file.delete();
      assert.equal(requests.length, transferCount, 'export has no transfer side effects');
      assert.doesNotMatch(text, /hdi_|sha256|synthetic reply marker|installId|deviceId|api\/ingest|operationId|epoch/);
      return JSON.parse(text);
    }

    const empty = await download();
    assert.equal(empty.scope, 'this_browser');
    assert.equal(empty.lastServerSave, null);
    assert.equal(empty.lastServerRemoval, null);
    assert.equal(empty.outstandingTasks, 0);
    assert.equal(requests.length, 0, 'export does not enroll a device');

    const id = randomUUID();
    await page.evaluate(async sessionId => {
      harmonyDebug.activeId = sessionId;
      await harmonyDebug.write({ id: sessionId, started: Date.now(), audioEnded: true, events: [] });
    }, id);
    await page.waitForFunction(() => harmonyDebugUpload.state === 'error');
    const queueBeforeExport = await page.evaluate(() => harmonyDebugUpload.store.receiptSnapshot());
    const offline = await page.evaluate(async () => {
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
      return navigator.onLine;
    });
    assert.equal(offline, false);
    const pending = await download();
    assert.equal(pending.connectivity, 'browser_reports_offline');
    assert.equal(pending.lastServerSave, null);
    assert.equal(pending.outstandingTasks, queueBeforeExport.outstandingTasks);
    assert.ok(pending.outstandingTasks >= 1);
    holdSave = false;
    await page.evaluate(async () => {
      delete navigator.onLine;
      const { store } = harmonyDebugUpload;
      const control = await store.get('config', 'control');
      await store.config('control', { ...control, block: 0 });
      harmonyDebugUpload.block = 0;
      harmonyDebugUpload.schedule(0);
    });
    await waitForStore(page, async () => (await harmonyDebugUpload.store.receiptSnapshot()).lastServerSave?.checkpoint === 'end');
    const saved = await download();
    assert.equal(saved.lastServerSave.checkpoint, 'end');
    assert.equal(saved.outstandingTasks, 0);
    assert.ok(!JSON.stringify(saved).includes(id));

    await page.evaluate(() => harmonyDebugUpload.deleteAll());
    await page.waitForFunction(() => /Pending deletion/.test(document.querySelector('#noosTransferStatus').textContent));
    const partial = await download();
    assert.equal(partial.lastServerRemoval, null, 'partial cleanup has no server confirmation');
    assert.equal(partial.outstandingRemovalTasks, 1);

    holdRemoval = false;
    await page.reload();
    await waitForStore(page, async () => (await harmonyDebugUpload.store.receiptSnapshot()).lastServerRemoval !== null);
    const removed = await download();
    assert.deepEqual(removed.lastServerSave, saved.lastServerSave, 'save evidence survives a reload and represents history');
    assert.equal(removed.lastServerRemoval.scope, 'browser');
    assert.equal(removed.lastServerRemoval.deletedCount, 1);
    assert.equal(removed.outstandingRemovalTasks, 0);
    await page.evaluate(() => harmonyDebugUpload.store.prune(Date.now() + 31 * 86400000));
    assert.equal((await download()).lastServerRemoval, null, 'expired receipt is absent');

    await page.evaluate(() => { harmonyDebugUpload.store.receiptSnapshot = async () => { throw Error('fixture storage error'); }; });
    const failed = await download();
    assert.equal(failed.storage, 'unavailable');
    assert.equal(failed.outstandingTasks, null);
    assert.equal(failed.lastServerSave, null);

    const freshOrigin = 'https://fresh.harmony.invalid';
    await context.route(freshOrigin + '/', route => route.fulfill({ contentType: 'text/html', body: fixture }));
    await context.route(freshOrigin + '/noos-debug-transfer.js', route =>
      route.fulfill({ contentType: 'application/javascript', body: script }));
    const fresh = await context.newPage();
    await fresh.goto(freshOrigin + '/');
    await fresh.waitForFunction(() => window.harmonyDebugUpload?.noticed);
    await fresh.evaluate(() => harmonyDebugUpload.deleteAll());
    await waitForStore(fresh, async () => !(await harmonyDebugUpload.store.next()));
    assert.equal((await download(fresh)).lastServerRemoval, null, 'local-only removal has no server receipt');

    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    console.log('Harmony owner receipt export passed with all browser requests intercepted.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
