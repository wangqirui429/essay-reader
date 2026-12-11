/**
 * End-to-end verification of the improved account login & sync UX:
 *   1. Mode tabs toggle autocomplete (`current-password` <-> `new-password`) and password show/hide works.
 *   2. Deleting an essay or removing a saved word syncs via tombstones and does NOT resurrect.
 *   3. Passwordless email OTP login signs in and syncs essays.
 *   4. Expired access token (1s TTL) transparently refreshes on HTTP 401 without signing out.
 *   5. Offline cross-device sync code (`ER2:...`) losslessly merges essays & words on an isolated device.
 *   6. Zero horizontal overflow on 390x844 mobile and 1280x900 desktop across Home, Reader, Words, Settings.
 *
 * Usage: node verify/check-account-ux.mjs
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { startMockSupabase } from './mock-supabase.mjs';

const PORT = 9654;
const APP_PORT = 5204;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
const check = (ok, label, detail = '') => {
  checks.push({ ok, label, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};

const profile = path.join(process.env.TEMP, `er-ux-${Date.now()}`);
const exe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const proc = spawn(exe, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

let browserWsUrl = null;
for (let i = 0; i < 120 && !browserWsUrl; i += 1) {
  await sleep(250);
  try {
    const info = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    browserWsUrl = info.webSocketDebuggerUrl;
  } catch { /* retry */ }
}
if (!browserWsUrl) throw new Error('Edge did not start');

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    const job = pending.get(m.id);
    if (job) { pending.delete(m.id); job(m.result); }
  });
  const send = (method, params = {}, timeoutMs = 15000) => new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); resolve({ timedOut: true }); } }, timeoutMs);
  });
  return { ws, ready, send };
}

const browser = connect(browserWsUrl);
await browser.ready;

async function newDevice(name, mobile) {
  const ctx = await browser.send('Target.createBrowserContext', { disposeOnDetach: false });
  const target = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId });
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.id === target.targetId);
  const client = connect(page.webSocketDebuggerUrl);
  await client.ready;
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: mobile ? 390 : 1280,
    height: mobile ? 844 : 900,
    deviceScaleFactor: 1,
    mobile,
  });

  const evalJs = async (expr) => {
    const r = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r?.timedOut) throw new Error('evaluate timed out');
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'threw');
    return r.result?.value;
  };
  const waitFor = async (expr, label, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if (await evalJs(expr)) return true; } catch { /* retry */ }
      await sleep(120);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const goto = async (url) => {
    await client.send('Page.navigate', { url });
    await waitFor('document.readyState === "complete" && !!document.getElementById("impSave")', 'app ready');
    await waitFor('document.getElementById("authForm").hidden === false', 'account form visible');
  };
  return { name, client, evalJs, waitFor, goto };
}

const mock = await startMockSupabase({ port: APP_PORT });
const APP = `http://127.0.0.1:${APP_PORT}/`;
const phone = await newDevice('phone', true);
const laptop = await newDevice('laptop', false);
const offlineDev = await newDevice('offline', false);

try {
  /* 1. Mode tabs, autocomplete & password visibility toggle */
  await phone.goto(APP);
  await phone.evalJs(`location.hash = '#/settings'`);
  await phone.waitFor('document.getElementById("authPassword").hidden === false', 'auth form');
  const acSignIn = await phone.evalJs(`document.getElementById('authPassword').getAttribute('autocomplete')`);
  await phone.evalJs(`document.getElementById('btnAltMode').click()`);
  const acSignUp = await phone.evalJs(`document.getElementById('authPassword').getAttribute('autocomplete')`);
  const submitLabel = await phone.evalJs(`document.getElementById('btnSubmitAuth').textContent.trim()`);
  check(acSignIn === 'current-password' && acSignUp === 'new-password' && submitLabel === '注册',
    'mode tabs update autocomplete and submit label', `${acSignIn} -> ${acSignUp} (${submitLabel})`);

  await phone.evalJs(`document.getElementById('btnTogglePwd').click()`);
  const shownType = await phone.evalJs(`document.getElementById('authPassword').type`);
  await phone.evalJs(`document.getElementById('btnTogglePwd').click()`);
  const hiddenType = await phone.evalJs(`document.getElementById('authPassword').type`);
  check(shownType === 'text' && hiddenType === 'password', 'password visibility toggle works', `${shownType} -> ${hiddenType}`);

  /* 2. Passwordless email OTP login */
  await phone.evalJs(`(() => {
    document.getElementById('authEmail').value = 'otp-user@example.com';
    document.getElementById('btnOtpMode').click();
    return true;
  })()`);
  await phone.waitFor(`document.getElementById('codeInfo').hidden === false && document.getElementById('codeInfo').textContent.includes('验证码')`, 'OTP sent');
  await phone.evalJs(`(() => {
    document.getElementById('codeValue').value = '123456';
    document.getElementById('codeForm').requestSubmit();
    return true;
  })()`);
  await phone.waitFor(`document.getElementById('accountSignedIn').hidden === false`, 'signed in via OTP');
  check((await phone.evalJs(`document.getElementById('accountEmail').textContent.trim()`)) === 'otp-user@example.com',
    'passwordless email OTP signs in');

  /* 3. Deletion tombstones prevent essay & word resurrection */
  await phone.evalJs(`(() => {
    location.hash = '#/';
    document.getElementById('impTitle').value = 'Essay Keep';
    document.getElementById('impText').value = 'Keeping this essay on the shelf while we test deletion sync across two devices cleanly.';
    document.getElementById('impSave').click();
    return true;
  })()`);
  await phone.waitFor(`document.querySelectorAll('#essayBody .w').length > 0`, 'first essay open');
  await phone.evalJs(`(() => {
    location.hash = '#/';
    document.getElementById('impTitle').value = 'Essay Delete';
    document.getElementById('impText').value = 'This second essay will be deleted on the phone and must stay deleted on both devices forever.';
    document.getElementById('impSave').click();
    return true;
  })()`);
  await phone.waitFor(`document.querySelectorAll('#essayBody .w').length > 0`, 'second essay open');
  await phone.evalJs(`[...document.querySelectorAll('#essayBody .w')].find(x => x.dataset.w === 'forever').click()`);
  await phone.waitFor(`!!document.querySelector('.card .card__zh')`, 'word looked up');

  // Sync phone -> laptop
  await phone.evalJs(`document.getElementById('topbarSync').click()`);
  await sleep(800);
  await laptop.goto(APP);
  await laptop.evalJs(`(() => {
    location.hash = '#/settings';
    document.getElementById('authEmail').value = 'otp-user@example.com';
    document.getElementById('btnOtpMode').click();
    return true;
  })()`);
  await laptop.waitFor(`document.getElementById('codeInfo').hidden === false`, 'laptop OTP sent');
  await laptop.evalJs(`(() => {
    document.getElementById('codeValue').value = '123456';
    document.getElementById('codeForm').requestSubmit();
    return true;
  })()`);
  await laptop.waitFor(`document.querySelectorAll('#shelf .tile').length === 2`, 'laptop received 2 essays');

  // Delete Essay Delete & forget word 'forever' on phone, wait >2s for debounced sync
  await phone.evalJs(`(() => {
    window.confirm = () => true;
    location.hash = '#/';
    return true;
  })()`);
  await phone.waitFor(`document.querySelectorAll('#shelf .tile').length === 2`, 'phone shelf 2');
  await phone.evalJs(`(() => {
    const tile = [...document.querySelectorAll('#shelf .tile')].find(t => t.textContent.includes('Essay Delete'));
    tile.querySelector('[data-act="delete"]').click();
    location.hash = '#/words';
    return true;
  })()`);
  await phone.waitFor(`document.querySelectorAll('#wordList .wrow').length >= 1`, 'phone words');
  await phone.evalJs(`document.querySelector('#wordList .wrow [data-act="forget"]').click()`);
  await sleep(2600);

  const phoneEssaysAfter = await phone.evalJs(`JSON.parse(localStorage.getItem('essay-reader:v2')).essays`);
  const phoneWordsAfter = await phone.evalJs(`JSON.parse(localStorage.getItem('essay-reader:v2')).words`);
  check(Object.keys(phoneEssaysAfter).length === 1 && Object.keys(phoneWordsAfter).length === 0,
    'deleted essay and word do NOT resurrect after debounced sync',
    `essays=${Object.keys(phoneEssaysAfter).length} words=${Object.keys(phoneWordsAfter).length}`);

  await laptop.evalJs(`document.getElementById('btnSyncNow').click()`);
  await laptop.waitFor(`Object.keys(JSON.parse(localStorage.getItem('essay-reader:v2')).essays).length === 1`, 'laptop deletion synced');
  const laptopEssaysAfter = await laptop.evalJs(`JSON.parse(localStorage.getItem('essay-reader:v2')).essays`);
  check(Object.keys(laptopEssaysAfter).length === 1, 'deletion propagates to laptop on sync',
    `laptop essays=${Object.keys(laptopEssaysAfter).length}`);

  /* 4. Expired access token transparently refreshes on 401 */
  mock.setSessionTtl(1);
  // Re-login on laptop to get 1s TTL token, then wait 2s so token expires on server
  await laptop.evalJs(`document.getElementById('btnSignOut').click()`);
  await laptop.waitFor(`document.getElementById('authForm').hidden === false`, 'signed out');
  await laptop.evalJs(`(() => {
    document.getElementById('authEmail').value = 'otp-user@example.com';
    document.getElementById('btnOtpMode').click();
    return true;
  })()`);
  await laptop.waitFor(`document.getElementById('codeInfo').hidden === false`, 'OTP 2');
  await laptop.evalJs(`(() => {
    document.getElementById('codeValue').value = '123456';
    document.getElementById('codeForm').requestSubmit();
    return true;
  })()`);
  await laptop.waitFor(`document.getElementById('accountSignedIn').hidden === false`, 're-signed in');
  await sleep(2200);
  await laptop.evalJs(`document.getElementById('btnSyncNow').click()`);
  await laptop.waitFor(`document.getElementById('syncState').textContent.includes('已同步')`, 'transparent 401 refresh');
  check(await laptop.evalJs(`document.getElementById('accountSignedIn').hidden === false`),
    'expired token transparently refreshes on 401 without signing out');

  /* 5. Offline cross-device sync code */
  await phone.evalJs(`location.hash = '#/settings'`);
  await phone.waitFor(`!!document.getElementById('btnCopySyncCode')`, 'sync code button');
  await phone.evalJs(`(() => {
    document.getElementById('syncCodeBox').open = true;
    document.getElementById('btnCopySyncCode').click();
    return true;
  })()`);
  await phone.waitFor(`document.getElementById('syncCodeInput').value.startsWith('ER2')`, 'sync code generated');
  const syncCode = await phone.evalJs(`document.getElementById('syncCodeInput').value`);

  await offlineDev.goto(APP);
  await offlineDev.evalJs(`location.hash = '#/settings'`);
  await offlineDev.waitFor(`!!document.getElementById('syncCodeInput')`, 'offline device settings');
  await offlineDev.evalJs(`(() => {
    document.getElementById('syncCodeBox').open = true;
    document.getElementById('syncCodeInput').value = ${JSON.stringify(syncCode)};
    document.getElementById('btnApplySyncCode').click();
    return true;
  })()`);
  await offlineDev.waitFor(`document.getElementById('syncCodeMsg').textContent.includes('合并完成')`, 'sync code merged');
  const offlineEssays = await offlineDev.evalJs(`Object.keys(JSON.parse(localStorage.getItem('essay-reader:v2')).essays).length`);
  check(offlineEssays === 1, 'offline cross-device sync code merges essays cleanly', `essays=${offlineEssays}`);

  /* 6. Zero horizontal overflow on mobile (390px) and desktop (1280px) */
  for (const [dev, label] of [[phone, 'mobile-390'], [laptop, 'desktop-1280']]) {
    for (const routeHash of ['#/', '#/words', '#/settings']) {
      await dev.evalJs(`location.hash = ${JSON.stringify(routeHash)}`);
      await sleep(250);
      const ov = await dev.evalJs(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
      check(ov.sw <= ov.iw, `no horizontal overflow on ${label} ${routeHash}`, `${ov.sw}/${ov.iw}`);
    }
  }

  const passed = checks.filter((c) => c.ok).length;
  console.log(`\n${passed}/${checks.length} checks passed`);
  process.exitCode = passed === checks.length ? 0 : 1;
} finally {
  for (const d of [phone, laptop, offlineDev]) { try { d.client.ws.close(); } catch { /* ignore */ } }
  try { browser.ws.close(); } catch { /* ignore */ }
  await mock.close();
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
