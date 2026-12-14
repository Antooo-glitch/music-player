/**
 * Behaviour of the music player in index.html.
 * Run: node test/share-link.mjs
 *
 * A page opened off the web (file://) must share
 * https://antooo-glitch.github.io/music-player/#import=...
 * and say that the link opens the online player.
 * A page served over http(s) must keep its own address.
 * Adding a link song updates that share link by itself.
 * A song file from this device stays on this device and is not put in the link.
 * Opening a share link must still offer to load the playlist.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = resolve(root, 'index.html');
const PUBLIC = 'https://antooo-glitch.github.io/music-player/';

const sample = [{ n: 'Phone list', s: [['https://example.com/song.mp3', 'Song']] }];
const payload = 'j' + Buffer.from(JSON.stringify(sample))
  .toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/, '');

const failures = [];

function assert(cond, message) {
  if (!cond) failures.push(message);
}

async function startHttp() {
  const html = await readFile(indexPath);
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path !== '/' && path !== '/index.html') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/index.html`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function chromeArgs(port, profile) {
  return [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-allow-origins=*',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ];
}

async function connectBrowser(port) {
  let version;
  for (let i = 0; i < 50; i++) {
    try {
      version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      break;
    } catch {
      await delay(100);
    }
  }
  if (!version) throw new Error('Chrome did not open a debugging port');
  const browser = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    browser.addEventListener('open', resolveOpen);
    browser.addEventListener('error', rejectOpen);
  });
  let id = 0;
  const pending = new Map();
  browser.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolveMsg, rejectMsg } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) rejectMsg(new Error(JSON.stringify(msg.error)));
    else resolveMsg(msg.result);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolveMsg, rejectMsg) => {
    const msgId = ++id;
    pending.set(msgId, { resolveMsg, rejectMsg });
    const frame = { id: msgId, method, params };
    if (sessionId) frame.sessionId = sessionId;
    browser.send(JSON.stringify(frame));
  });
  return { browser, send };
}

async function withPage(url, fn) {
  const profile = await mkdtemp(`${tmpdir()}/mp-chrome-`);
  const port = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn('google-chrome', chromeArgs(port, profile), { stdio: 'ignore' });
  let browser;
  try {
    const conn = await connectBrowser(port);
    browser = conn.browser;
    const { send } = conn;
    const { targetId } = await send('Target.createTarget', { url });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    const evalPage = async (expression) => {
      const out = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      if (out.exceptionDetails) {
        const details = out.exceptionDetails;
        throw new Error(details.exception?.description || details.text || JSON.stringify(details));
      }
      return out.result?.value;
    };
    await waitReady(evalPage);
    return await fn(evalPage);
  } finally {
    if (browser) {
      try { browser.close(); } catch { /* already closed */ }
    }
    chrome.kill('SIGKILL');
    await new Promise((resolveExit) => {
      if (chrome.exitCode !== null || chrome.signalCode !== null) resolveExit();
      else chrome.once('exit', resolveExit);
    });
    await delay(150);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

async function waitReady(evalPage) {
  for (let i = 0; i < 50; i++) {
    const state = await evalPage(`document.readyState === 'complete' && !!document.getElementById('shareBtn') ? 'yes' : 'no'`).catch(() => 'no');
    if (state === 'yes') return;
    await delay(100);
  }
  throw new Error('page did not load');
}

const SHARE_JS = `(() => new Promise((resolve) => {
  document.getElementById('shareBtn').click();
  const start = Date.now();
  const timer = setInterval(() => {
    const el = document.getElementById('shareTxt');
    const box = document.getElementById('shareBox');
    if ((el && el.value) || Date.now() - start > 4000) {
      clearInterval(timer);
      resolve({
        link: el ? el.value : '',
        text: box ? box.innerText : '',
        page: document.body.innerText,
      });
    }
  }, 40);
}))()`;

const IMPORT_JS = `(() => {
  const box = document.getElementById('imp');
  return { hidden: !box || box.hidden, text: box ? box.innerText : '' };
})()`;

async function currentLink(evalPage) {
  return evalPage(`(() => new Promise((resolve) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const el = document.getElementById('shareTxt');
      const value = el && el.value ? el.value : '';
      if (value.includes('#import=') || Date.now() - start > 4000) {
        clearInterval(timer);
        resolve(value);
      }
    }, 40);
  }))()`);
}

const http = await startHttp();
try {
  const fileUrl = `file://${indexPath}`;

  const fileShare = await withPage(fileUrl, (evalPage) => evalPage(SHARE_JS));
  assert(
    fileShare.link.startsWith(`${PUBLIC}#import=`),
    `file:// share link should start with ${PUBLIC}#import= but was ${fileShare.link || '(empty)'}`,
  );
  assert(
    /online player/i.test(fileShare.text),
    `file:// share box should mention the online player but was: ${fileShare.text}`,
  );
  assert(
    /Upload to share/.test(fileShare.page) && /Keep on this device only/.test(fileShare.page),
    'the page should offer uploading to share and keeping a song on this device',
  );
  assert(
    /updates by itself/i.test(fileShare.page),
    'the page should say the link updates by itself',
  );

  const httpShare = await withPage(http.url, (evalPage) => evalPage(SHARE_JS));
  assert(
    httpShare.link.startsWith(`${http.url}#import=`),
    `http share link should stay on ${http.url}#import= but was ${httpShare.link || '(empty)'}`,
  );
  assert(
    !/online player/i.test(httpShare.text),
    `http share box should not mention the online player but was: ${httpShare.text}`,
  );

  const fileImport = await withPage(`${fileUrl}#import=${payload}`, (evalPage) => evalPage(IMPORT_JS));
  assert(
    fileImport.hidden === false && /1 playlist with 1 song/.test(fileImport.text),
    `file:// import should offer to load the playlist but was hidden=${fileImport.hidden} text=${fileImport.text}`,
  );

  const httpImport = await withPage(`${http.url}#import=${payload}`, (evalPage) => evalPage(IMPORT_JS));
  assert(
    httpImport.hidden === false && /1 playlist with 1 song/.test(httpImport.text),
    `http import should offer to load the playlist but was hidden=${httpImport.hidden} text=${httpImport.text}`,
  );

  const made = await withPage(http.url, async (evalPage) => {
    const before = await currentLink(evalPage);
    await evalPage(`(() => {
      document.getElementById('url').value = 'https://example.com/auto.mp3';
      document.getElementById('form').requestSubmit();
    })()`);
    let after = before;
    for (let i = 0; i < 40; i++) {
      after = await evalPage(`(document.getElementById('shareTxt') && document.getElementById('shareTxt').value) || ''`);
      if (after && after !== before) break;
      await delay(50);
    }
    return { before, after };
  });
  assert(
    made.after && made.after !== made.before && made.after.startsWith(`${http.url}#import=`),
    `adding a song should update the share link by itself. before=${made.before || '(empty)'} after=${made.after || '(empty)'}`,
  );

  if (!made.after || !made.after.includes('#import=')) {
    assert(false, 'updated link was missing, so the new song could not be imported on another page');
  } else {
    const importedSong = await withPage(`${http.url}${made.after.slice(made.after.indexOf('#'))}`, async (evalPage) => {
      const prompt = await evalPage(IMPORT_JS);
      await evalPage(`(() => { const b = document.getElementById('iMerge'); if (b) b.click(); })()`);
      await delay(150);
      const page = await evalPage(`document.body.innerText`);
      return { prompt, page };
    });
    assert(
      importedSong.prompt.hidden === false && /1 playlist with 1 song/.test(importedSong.prompt.text),
      `updated link should offer 1 song but was ${importedSong.prompt.text}`,
    );
    assert(
      importedSong.page.includes('https://example.com/auto.mp3'),
      `imported page should list the added song but was: ${importedSong.page.slice(0, 500)}`,
    );
  }

  const deviceSong = await withPage(http.url, async (evalPage) => {
    await evalPage(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([1, 2, 3, 4])], 'Hello Song.mp3', { type: 'audio/mpeg' }));
      const input = document.getElementById('files');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    let text = '';
    for (let i = 0; i < 40; i++) {
      text = await evalPage(`document.body.innerText`);
      if (/Hello Song/.test(text) && /not in the link/i.test(text)) break;
      await delay(50);
    }
    await evalPage(`location.reload()`);
    await delay(200);
    await waitReady(evalPage);
    let afterReload = '';
    for (let i = 0; i < 40; i++) {
      afterReload = await evalPage(`document.body.innerText`);
      if (/Hello Song/.test(afterReload)) break;
      await delay(50);
    }
    return { text, afterReload };
  });
  assert(
    /Hello Song/.test(deviceSong.text) && /not in the link/i.test(deviceSong.text),
    `a song from this device should stay out of the link. page: ${deviceSong.text.slice(0, 700)}`,
  );
  assert(
    /Hello Song/.test(deviceSong.afterReload),
    `a song from this device should still be listed after reload. page: ${deviceSong.afterReload.slice(0, 700)}`,
  );
} finally {
  await http.close();
}

if (failures.length) {
  console.error(`FAILED (${failures.length})`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log('ok');
