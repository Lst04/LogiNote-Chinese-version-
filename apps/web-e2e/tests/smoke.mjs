/**
 * Web host smoke + Phase 2 auth/settings flow E2E.
 * Launches system Chrome via playwright-core against a served dist-web + API
 * base URL (WEB_E2E_BASE_URL), or the local proxy server started by
 * scripts/run-with-stack.sh.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

const baseUrl = process.env.WEB_E2E_BASE_URL || 'http://127.0.0.1:18090';
const offlineUrl = process.env.WEB_E2E_OFFLINE_URL;
const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const adminEmail = process.env.LOGINOTE_E2E_ADMIN_EMAIL || 'admin@example.test';
const adminPassword = process.env.LOGINOTE_E2E_ADMIN_PASSWORD || 'Bootstrap admin password 123';

const candidates = [chromePath, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
const executablePath = candidates.find(candidate => candidate && existsSync(candidate));
if (!executablePath) {
  console.error('chrome not found; set CHROME_PATH');
  process.exit(1);
}

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`✔ ${name}`); }
  catch (error) { failures += 1; console.error(`✖ ${name}: ${error.message}`); }
};

async function newContext() {
  const context = await browser.newContext();
  // Track any local storage / IndexedDB writes performed by the page across navigations.
  await context.addInitScript(() => {
    window.__loginoteStorageWrites = Number(sessionStorage.getItem('__w') || 0);
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (...args) {
      window.__loginoteStorageWrites += 1;
      return originalSetItem.apply(this, args);
    };
  });
  return context;
}
async function assertNoLocalStorage(context, page, label) {
  const snapshot = await page.evaluate(() => ({ local: Object.keys(localStorage), writes: window.__loginoteStorageWrites }));
  assert.deepEqual(snapshot.local, [], `${label}: localStorage must stay empty`);
  assert.equal(snapshot.writes, 0, `${label}: no localStorage writes`);
  const indexedDbUsed = await page.evaluate(async () => typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function'
    ? (await indexedDB.databases()).length > 0 : false);
  assert.equal(indexedDbUsed, false, `${label}: no IndexedDB opened`);
}

async function signInThroughUi(page, email, password) {
  await page.waitForSelector('#web-signin-email', { timeout: 15_000 });
  await page.fill('#web-signin-email', email);
  await page.fill('#web-signin-password', password);
  await page.click('form[aria-label="登录"] button[type="submit"]');
}

try {
  await check('guest sees sign-in shell; no local storage/IndexedDB usage; no leaked capability tabs', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const response = await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.equal(response?.status(), 200);
    assert.match(await page.title(), /LogiNote/);
    await page.waitForSelector('form[aria-label="登录"]', { timeout: 15_000 });
    const text = await page.locator('.web-shell').innerText();
    assert.match(text, /登录/);
    assert.match(text, /激活账号/);
    assert.equal(text.includes('账号管理'), false, 'admin tab must not render for guest');
    assert.equal(text.includes('笔记'), false, 'unmigrated capability must not render');
    await assertNoLocalStorage(context, page, 'guest');
    assert.deepEqual(pageErrors, []);
    await context.close();
  });

  await check('unauthenticated /api/v1/unknown returns 404 envelope via same origin', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const response = await page.request.get(`${baseUrl}/api/v1/unknown`, { headers: { Accept: 'application/json' } });
    assert.equal(response.status(), 404);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'not_found');
    assert.equal(typeof body.requestId, 'string');
    assert.equal(response.headers()['x-request-id'], body.requestId);
    assert.equal(response.headers()['x-content-type-options'], 'nosniff');
    assert.equal(response.headers()['cache-control'], 'no-store');
    const guestSession = await (await page.request.get(`${baseUrl}/api/v1/auth/session`)).json();
    assert.deepEqual(guestSession.value, { kind: 'guest' });
    if (offlineUrl) {
      const offlineResponse = await page.request.get(`${offlineUrl}/healthz`);
      assert.equal(offlineResponse.status(), 502);
      const offlineBody = await offlineResponse.json();
      assert.equal(offlineBody.ok, false);
    }
    await context.close();
  });

  if (offlineUrl) {
    await check('unreachable server shows explicit error page without local fallback', async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(offlineUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.web-shell__card--offline', { timeout: 20_000 });
      const text = await page.locator('.web-shell').innerText();
      assert.match(text, /无法连接服务器/);
      assert.match(text, /不会写入本地数据/);
      await context.close();
    });
  }

  await check('healthz/readyz envelopes are valid through same origin', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const health = await (await page.request.get(`${baseUrl}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.value.status, 'alive');
    const ready = await (await page.request.get(`${baseUrl}/readyz`)).json();
    assert.equal(ready.ok, true);
    assert.equal(ready.value.status, 'ready');
    assert.equal(ready.value.storage, 'writable');
    assert.equal(ready.value.migrationVersion, '010_import.sql');
    await context.close();
  });

  await check('Phase 2 flow: admin creates member → activation code shown once → activate → settings persist → sign-out → sign-in', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const memberEmail = `member-${Date.now()}@example.test`;
    const memberPassword = 'Member e2e password 123';

    // Wrong password shows a uniform error and stays on sign-in.
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, 'Wrong admin password 000');
    await page.waitForSelector('form[aria-label="登录"] [role="alert"]', { timeout: 15_000 });
    assert.match(await page.locator('form[aria-label="登录"] [role="alert"]').innerText(), /邮箱或密码不正确/);

    // Admin sign-in.
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="session-user"]').innerText(), new RegExp(adminEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(await page.locator('[data-tab="admin"]').count(), 1, 'admin sees account management tab');
    assert.equal(await page.locator('[data-tab="notes"]').count(), 1, 'notes workspace tab is available');
    // Unmigrated capabilities stay hidden (no AI/learn/agent/community tabs); documents is enabled in Phase 5.
    assert.equal(await page.locator('[data-tab="documents"]').count(), 1, 'documents tab is available');
    for (const hidden of ['ai', 'learn', 'agent', 'community']) {
      assert.equal(await page.locator(`[data-tab="${hidden}"]`).count(), 0, `${hidden} must remain hidden`);
    }

    // Create member account and capture the one-time activation code.
    await page.click('[data-tab="admin"]');
    await page.waitForSelector('#admin-new-email');
    await page.fill('#admin-new-email', memberEmail);
    await page.fill('#admin-new-display-name', '成员甲');
    await page.selectOption('#admin-new-role', 'member');
    await page.click('form[aria-label="创建账号"] button[type="submit"]');
    await page.waitForSelector('[data-testid="activation-code"]', { timeout: 15_000 });
    const activationCode = (await page.locator('[data-testid="activation-code"]').innerText()).trim();
    assert.match(activationCode, /^[A-Za-z0-9_-]{43}$/);
    const codePanelText = await page.locator('.web-onetime-code').innerText();
    assert.match(codePanelText, /仅显示一次/);
    await page.waitForSelector(`tr[data-email="${memberEmail}"]`, { timeout: 15_000 });
    assert.match(await page.locator(`tr[data-email="${memberEmail}"]`).innerText(), /待激活/);

    // Sign out; code panel must not survive a fresh sign-in.
    await page.click('button:has-text("退出登录")');
    await page.waitForSelector('#web-signin-email', { timeout: 15_000 });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    assert.equal(await page.locator('[data-testid="activation-code"]').count(), 0, 'activation code must be shown only once');
    await page.click('button:has-text("退出登录")');
    await page.waitForSelector('#web-signin-email', { timeout: 15_000 });

    // Member activates with the code.
    await page.click('button:has-text("激活账号")');
    await page.waitForSelector('#web-activate-code');
    await page.fill('#web-activate-code', activationCode);
    await page.fill('#web-activate-password', memberPassword);
    await page.fill('#web-activate-confirm', memberPassword);
    await page.click('form[aria-label="激活账号"] button[type="submit"]');
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="session-user"]').innerText(), /成员甲/);
    assert.equal(await page.locator('[data-tab="admin"]').count(), 0, 'member must not see admin tab');

    // Member saves settings; reload restores session and persisted values from the server.
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('#web-settings-font-size');
    await page.click('input[name="web-settings-theme"][value="dark"]', { force: true });
    await page.locator('#web-settings-font-size').fill('22');
    await page.click('button:has-text("保存设置")');
    await page.waitForSelector('text=设置已保存到自托管服务端', { timeout: 15_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    assert.equal(await page.locator('#web-signin-email').count(), 0, 'session cookie restored after reload');
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('#web-settings-font-size');
    assert.equal(await page.locator('#web-settings-font-size').inputValue(), '22');
    assert.equal(await page.locator('input[name="web-settings-theme"][value="dark"]').isChecked(), true);

    // Profile and knowledge_lifecycle aggregates save and persist via the API.
    await page.click('[data-tab="profile"]');
    await page.waitForSelector('#web-profile-aliases');
    await page.fill('#web-profile-aliases', '{"线性代数":"线代"}');
    await page.click('button:has-text("保存学习画像")');
    await page.waitForSelector('text=学习画像已保存到自托管服务端', { timeout: 15_000 });
    await page.click('[data-tab="knowledge_lifecycle"]');
    await page.waitForSelector('#web-lifecycle-json');
    await page.fill('#web-lifecycle-json', '[]');
    await page.click('button:has-text("重新读取")');
    await page.waitForSelector('text=当前共 0 条记录', { timeout: 15_000 });
    await page.fill('#web-lifecycle-json', JSON.stringify([{ id: 'k1', title: '极限', aliases: ['limit'], at: '2026-12-21T00:00:00.000Z' }], null, 2));
    await page.click('button:has-text("保存整理状态")');
    await page.waitForSelector('text=知识点整理状态已保存到自托管服务端', { timeout: 15_000 });

    const sessionCheck = await (await page.request.get(`${baseUrl}/api/v1/auth/session`)).json();
    assert.equal(sessionCheck.value.kind, 'authenticated');
    const settingsApi = await (await page.request.get(`${baseUrl}/api/v1/user-state/settings`)).json();
    assert.equal(settingsApi.value.value.theme, 'dark');
    assert.equal(settingsApi.value.value.fontSize, 22);
    const profileApi = await (await page.request.get(`${baseUrl}/api/v1/user-state/profile`)).json();
    assert.deepEqual(profileApi.value.value.conceptAliasMap, { 线性代数: '线代' });
    const lifecycleApi = await (await page.request.get(`${baseUrl}/api/v1/user-state/knowledge_lifecycle`)).json();
    assert.equal(lifecycleApi.value.version, 1);
    assert.equal(lifecycleApi.value.value.entries[0].id, 'k1');

    // Sign-out clears the server session; sign-in again works with the new password.
    await page.click('button:has-text("退出登录")');
    await page.waitForSelector('#web-signin-email', { timeout: 15_000 });
    const afterSignOut = await (await page.request.get(`${baseUrl}/api/v1/auth/session`)).json();
    assert.deepEqual(afterSignOut.value, { kind: 'guest' });
    await signInThroughUi(page, memberEmail, memberPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('#web-settings-font-size');
    assert.equal(await page.locator('#web-settings-font-size').inputValue(), '22');

    // The Web app never writes localStorage/IndexedDB across the whole flow.
    await assertNoLocalStorage(context, page, 'member flow');
    // Web settings page hides local-only/desktop sections and provider key editing.
    const settingsText = await page.locator('.web-panel:has(#web-settings-general-title)').innerText();
    for (const forbidden of ['打开数据目录', '选择存储文件夹', '清空所有数据', 'API Key', 'Base URL', 'enableEncryption', 'cloudSyncEnabled', '资源网站登录容器']) {
      assert.equal(settingsText.includes(forbidden), false, `settings page must hide ${forbidden}`);
    }
    assert.deepEqual(pageErrors, []);
    await context.close();
  });

  await check('session loss on notes request returns to login with notice (no silent failure)', async () => {
    const context = await newContext();
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    // Revoke every session server-side via a separate admin API call (simulating sign-out elsewhere / secret rotation).
    const signInAgain = await page.request.post(`${baseUrl}/api/v1/auth/sign-in`, {
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' }, data: { email: adminEmail, password: adminPassword },
    });
    assert.equal(signInAgain.status(), 200);
    const csrf = (await signInAgain.json()).value.csrfToken;
    const { version: _v, ...adminNote } = { id: 'sess-note', title: '会话测试', content: 'x', noteType: 'knowledge', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', version: 0 };
    await page.request.post(`${baseUrl}/api/v1/notes/delta`, {
      headers: { Origin: baseUrl, 'X-CSRF-Token': csrf, 'Idempotency-Key': `sess-${Date.now()}-key`, 'Content-Type': 'application/json' },
      data: { baseVersions: { 'sess-note': null }, upserts: [{ note: adminNote, before: null }], removed: [] },
    });
    // Force the page's own session cookie to be invalid by overwriting it with a random value (server returns 401 on next request).
    const cookies = await context.cookies();
    const sessionCookie = cookies.find(cookie => cookie.name === 'loginote_session');
    assert.ok(sessionCookie, 'session cookie present');
    await context.addCookies([{ ...sessionCookie, value: 'invalid-session-token-value-for-e2e-testing' }]);
    // Trigger a vault request (refresh) → 401 authentication_required → shell returns to login with notice.
    await page.click('button:has-text("刷新")');
    await page.waitForSelector('#web-signin-email', { timeout: 15_000 });
    const notice = await page.locator('[data-testid="session-expired-notice"]').innerText();
    assert.match(notice, /会话已失效/);
    assert.equal(await page.locator('[data-tab="notes"]').count(), 0);
    await context.close();
  });

  await check('Phase 3 flow: notes create/edit/autosave/persist, personal state, reading position, two-tab 409 conflict UX, JSON export/import, delete', async () => {
    const contextA = await newContext();
    const pageA = await contextA.newPage();
    const pageErrorsA = [];
    pageA.on('pageerror', error => pageErrorsA.push(error.message));
    const bring = async (page) => { await page.bringToFront(); };
    const apiNotes = async (page) => (await (await page.request.get(`${baseUrl}/api/v1/notes`)).json()).value.notes;
    const apiSession = async (page) => (await (await page.request.get(`${baseUrl}/api/v1/auth/session`)).json()).value;
    const serverDelta = async (page, delta) => {
      const session = await apiSession(page);
      const res = await page.request.post(`${baseUrl}/api/v1/notes/delta`, {
        headers: { Origin: baseUrl, 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': `e2e-srv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, 'Content-Type': 'application/json' },
        data: delta,
      });
      assert.equal(res.status(), 200, await res.text());
    };
    const broadcastFrom = async (page, noteIds) => {
      await page.evaluate(({ ids }) => {
        const channel = new BroadcastChannel('loginote-vault');
        channel.postMessage({ type: 'changed', tabId: 'e2e-other-device', noteIds: ids });
        channel.close();
      }, { ids: noteIds });
    };
    const waitSaved = async (page, ok = /已保存|已另存为副本/) => {
      await page.waitForFunction(pattern => { const el = document.querySelector('[data-testid="notes-save-status"]'); return !!el && new RegExp(pattern).test(el.textContent || ''); }, ok.source, { timeout: 15000, polling: 100 });
    };
    const wff = async (page, fn, arg) => { await page.waitForFunction(fn, arg, { timeout: 15000, polling: 100 }); };

    await pageA.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(pageA, adminEmail, adminPassword);
    await pageA.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await pageA.click('[data-tab="notes"]');
    await pageA.waitForSelector('.web-notes', { timeout: 15_000 });

    // Create a project note; autosave persists title/content across reload.
    await pageA.click('button:has-text("新建项目")');
    await wff(pageA, () => document.querySelector('#web-note-title')?.value === '新项目', null);
    await pageA.fill('#web-note-title', 'E2E 学习项目');
    await pageA.fill('#web-note-content', '第一版正文');
    await waitSaved(pageA);
    const projectId = await pageA.locator('.web-note-tree__item.is-selected').getAttribute('data-note-id');
    assert.ok(projectId, 'created project note id');
    await pageA.reload({ waitUntil: 'networkidle' });
    await pageA.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await pageA.click('[data-tab="notes"]');
    await pageA.waitForSelector(`[data-note-id="${projectId}"]`, { timeout: 15_000 });
    await pageA.click(`[data-note-id="${projectId}"]`);
    assert.equal(await pageA.inputValue('#web-note-title'), 'E2E 学习项目');
    assert.equal(await pageA.inputValue('#web-note-content'), '第一版正文');

    // Create a child knowledge note under the project.
    await pageA.click('button:has-text("新建知识笔记")');
    await wff(pageA, () => document.querySelector('#web-note-title')?.value === '新知识笔记', null);
    await pageA.fill('#web-note-title', 'E2E 知识笔记');
    await pageA.fill('#web-note-content', '知识正文 [[E2E 学习项目]]');
    await waitSaved(pageA);
    await wff(pageA, () => document.querySelector('#web-note-title')?.value === 'E2E 知识笔记', null);
    const knowledgeId = await pageA.locator('.web-note-tree__item.is-selected').getAttribute('data-note-id');
    assert.ok(knowledgeId);
    assert.notEqual(knowledgeId, projectId);

    // Personal state: pin/favorite/color, and clearing the last personal field.
    await pageA.click(`[data-note-id="${projectId}"]`);
    await pageA.waitForSelector('fieldset:has-text("个人状态")');
    const projectPinned = pageA.locator('fieldset:has-text("个人状态") label:has-text("置顶") input');
    await projectPinned.check();
    await wff(pageA, async id => {
      const res = await fetch(`${location.origin}/api/v1/notes`, { credentials: 'include' });
      const body = await res.json();
      return body.value.notes.find(note => note.id === id)?.pinned === true;
    }, projectId);
    const pinVersion = (await apiNotes(pageA)).find(note => note.id === projectId).version;
    assert.ok(pinVersion >= 2, 'personal state bumps note version');

    // Finding: personal-state save must advance the editor baseline — pin then edit-save must NOT conflict.
    await pageA.fill('#web-note-content', '置顶后的正文修改');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);
    assert.equal(await pageA.locator('.web-conflict').count(), 0, 'pin-then-edit-save must not raise a false conflict');
    let projectNote = (await apiNotes(pageA)).find(note => note.id === projectId);
    assert.equal(projectNote.content, '置顶后的正文修改');
    assert.equal(projectNote.pinned, true);
    // Color set + clear then edit-save again: still no false conflict.
    await pageA.locator('#web-note-color').fill('#336699');
    await wff(pageA, async id => {
      const body = await (await fetch(`${location.origin}/api/v1/notes`, { credentials: 'include' })).json();
      return body.value.notes.find(note => note.id === id)?.color === '#336699';
    }, projectId);
    await pageA.click('button:has-text("清除颜色")');
    await wff(pageA, async id => {
      const body = await (await fetch(`${location.origin}/api/v1/notes`, { credentials: 'include' })).json();
      const note = body.value.notes.find(item => item.id === id);
      return note && note.color === undefined;
    }, projectId);
    await pageA.fill('#web-note-content', '清除颜色后的正文');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);
    assert.equal(await pageA.locator('.web-conflict').count(), 0, 'clear-color-then-edit-save must not conflict');
    // Clear the last remaining personal field (pinned) then edit-save: no false conflict either.
    await projectPinned.uncheck();
    await wff(pageA, async id => {
      const body = await (await fetch(`${location.origin}/api/v1/notes`, { credentials: 'include' })).json();
      return body.value.notes.find(note => note.id === id)?.pinned === undefined;
    }, projectId);
    await pageA.fill('#web-note-content', '清除个人状态后的正文');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);
    assert.equal(await pageA.locator('.web-conflict').count(), 0, 'clear-last-field-then-edit-save must not conflict');

    // Pin-then-delete: create a throwaway note, pin it, delete it — no false conflict, removal succeeds.
    await pageA.click('button:has-text("新建知识笔记")');
    await wff(pageA, () => document.querySelector('#web-note-title')?.value === '新知识笔记', null);
    const throwawayId = await pageA.locator('.web-note-tree__item.is-selected').getAttribute('data-note-id');
    const throwawayPin = pageA.locator('fieldset:has-text("个人状态") label:has-text("置顶") input');
    await throwawayPin.check();
    await wff(pageA, async id => {
      const body = await (await fetch(`${location.origin}/api/v1/notes`, { credentials: 'include' })).json();
      return body.value.notes.find(note => note.id === id)?.pinned === true;
    }, throwawayId);
    await pageA.click('button:has-text("删除笔记")');
    await wff(pageA, id => document.querySelectorAll(`[data-note-id="${id}"]`).length === 0, throwawayId);
    assert.equal(await pageA.locator('.web-conflict').count(), 0, 'pin-then-delete must not conflict');
    assert.equal((await apiNotes(pageA)).some(note => note.id === throwawayId), false, 'pinned note deleted');

    // Reading position requires a textbook revision on a project note: seed one via API, then save via UI and edit-save after.
    projectNote = (await apiNotes(pageA)).find(note => note.id === projectId);
    const { version: _v, ...projectBefore } = projectNote;
    await serverDelta(pageA, {
      baseVersions: { [projectId]: projectNote.version },
      upserts: [{ note: { ...projectNote, textbook: { schemaVersion: 1, textbookId: 'tb-e2e', regionId: 'r1', revisionId: 'rev-e2e' }, updatedAt: new Date().toISOString(), version: undefined }, before: projectBefore }],
      removed: [],
    });
    await pageA.reload({ waitUntil: 'networkidle' });
    await pageA.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await pageA.click('[data-tab="notes"]');
    await pageA.click(`[data-note-id="${projectId}"]`);
    await pageA.waitForSelector('#web-reading-anchor');
    await pageA.fill('#web-reading-anchor', 'block-e2e');
    await pageA.fill('#web-reading-scroll', '480');
    await pageA.click('button:has-text("保存阅读位置")');
    await pageA.waitForSelector('text=阅读进度已保存', { timeout: 15_000 });
    const readingNote = (await apiNotes(pageA)).find(note => note.id === projectId);
    assert.equal(readingNote.textbookReadingState.blockAnchor, 'block-e2e');
    assert.equal(readingNote.textbookReadingState.scrollTop, 480);
    // Reading-position save advances the baseline too: an immediate edit-save must succeed without conflict.
    await pageA.fill('#web-note-content', '保存阅读位置后的正文');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);
    assert.equal(await pageA.locator('.web-conflict').count(), 0, 'reading-position-then-edit-save must not conflict');
    assert.equal((await apiNotes(pageA)).find(note => note.id === projectId).textbookReadingState.blockAnchor, 'block-e2e', 'reading state kept after content save');

    // Export JSON download (same format as NoteBackupPanel).
    const [download] = await Promise.all([
      pageA.waitForEvent('download', { timeout: 15_000 }),
      pageA.click('button:has-text("导出 JSON")'),
    ]);
    const downloadPath = await download.path();
    const fs = await import('node:fs/promises');
    const exported = JSON.parse(await fs.readFile(downloadPath, 'utf8'));
    assert.ok(Array.isArray(exported));
    const exportedK = exported.find(note => note.id === knowledgeId);
    assert.ok(exportedK, 'exported JSON contains created note');
    assert.equal(exportedK.title, 'E2E 知识笔记');
    assert.equal('version' in exportedK, false, 'export format matches desktop NoteItem[]');

    // Same-browser second tab receives BroadcastChannel updates silently while clean.
    const pageSame = await contextA.newPage();
    pageSame.on('pageerror', error => pageErrorsA.push(error.message));
    await bring(pageSame);
    await pageSame.goto(baseUrl, { waitUntil: 'networkidle' });
    await pageSame.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await pageSame.click('[data-tab="notes"]');
    await pageSame.waitForSelector(`[data-note-id="${knowledgeId}"]`, { timeout: 15_000 });
    await pageSame.click(`[data-note-id="${knowledgeId}"]`);
    assert.equal(await pageSame.inputValue('#web-note-content'), '知识正文 [[E2E 学习项目]]');
    await bring(pageA);
    await pageA.click(`[data-note-id="${knowledgeId}"]`);
    await pageA.fill('#web-note-content', 'BroadcastChannel 同步正文');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);
    await wff(pageSame, () => document.querySelector('#web-note-content')?.value === 'BroadcastChannel 同步正文', null);

    // Deterministic dirty-broadcast: tabSame is dirty (baseline = current version). Another device updates the same
    // note; tabSame's tree refreshes via BroadcastChannel but its edit baseline must stay on the old version, so the
    // next save must hit 409 (conflict dialog) — never silently overwrite the remote content.
    await bring(pageSame);
    await pageSame.fill('#web-note-content', 'TabSame 第一轮草稿');
    const beforeRemote = (await apiNotes(pageA)).find(note => note.id === knowledgeId);
    const { version: _rv, ...beforeRemoteNoV } = beforeRemote;
    await serverDelta(pageA, {
      baseVersions: { [knowledgeId]: beforeRemote.version },
      upserts: [{ note: { ...beforeRemote, title: 'TabA 第一轮标题', content: 'Tab A 第一轮正文', updatedAt: new Date().toISOString(), version: undefined }, before: beforeRemoteNoV }],
      removed: [],
    });
    await broadcastFrom(pageA, [knowledgeId]);
    await wff(pageSame, id => document.querySelector(`[data-note-id="${id}"]`)?.textContent?.includes('TabA 第一轮标题'), knowledgeId);
    assert.equal(await pageSame.inputValue('#web-note-content'), 'TabSame 第一轮草稿', 'dirty draft kept after broadcast refresh');
    await pageSame.waitForSelector('[data-testid="stale-notice"]', { timeout: 5_000 });
    await bring(pageSame);
    await pageSame.click('button:has-text("立即保存")');
    await pageSame.waitForSelector('.web-conflict', { timeout: 15_000 });
    assert.match(await pageSame.locator('#web-conflict-draft').inputValue(), /TabSame 第一轮草稿/);
    let remote = (await apiNotes(pageA)).find(note => note.id === knowledgeId);
    assert.equal(remote.title, 'TabA 第一轮标题', 'server title not silently overwritten');
    assert.equal(remote.content, 'Tab A 第一轮正文', 'server content not silently overwritten');
    // "保留草稿稍后处理": dialog closes, persistent inline banner offers resolution paths without reload; draft kept.
    await pageSame.click('button:has-text("保留草稿稍后处理")');
    await pageSame.waitForSelector('.web-conflict', { state: 'detached', timeout: 5_000 });
    await pageSame.waitForSelector('[data-testid="paused-banner"]', { timeout: 5_000 });
    assert.equal(await pageSame.inputValue('#web-note-content'), 'TabSame 第一轮草稿');
    // "重试保存" re-attempts the delta against the stale baseline → dialog re-opens.
    await pageSame.click('[data-testid="paused-banner"] button:has-text("重试保存")');
    await pageSame.waitForSelector('.web-conflict', { timeout: 15_000 });
    // "重新加载最新版本": adopt remote title/content and baseline; banner disappears; next save succeeds.
    await pageSame.click('button:has-text("重新加载最新版本")');
    await pageSame.waitForSelector('.web-conflict', { state: 'detached', timeout: 15_000 });
    assert.equal(await pageSame.locator('[data-testid="paused-banner"]').count(), 0);
    assert.equal(await pageSame.inputValue('#web-note-title'), 'TabA 第一轮标题');
    assert.equal(await pageSame.inputValue('#web-note-content'), 'Tab A 第一轮正文');
    await pageSame.fill('#web-note-content', 'TabSame 重载后的修改');
    await pageSame.click('button:has-text("立即保存")');
    await waitSaved(pageSame);
    assert.equal(await pageSame.locator('.web-conflict').count(), 0);
    assert.equal((await apiNotes(pageA)).find(note => note.id === knowledgeId).content, 'TabSame 重载后的修改');

    // Second round: dirty broadcast again, choose "另存为副本" — new note with draft, original keeps remote content.
    await pageSame.fill('#web-note-title', 'TabSame 第二轮标题');
    await pageSame.fill('#web-note-content', 'TabSame 第二轮草稿');
    const beforeRemote2 = (await apiNotes(pageA)).find(note => note.id === knowledgeId);
    const { version: _rv2, ...beforeRemote2NoV } = beforeRemote2;
    await serverDelta(pageA, {
      baseVersions: { [knowledgeId]: beforeRemote2.version },
      upserts: [{ note: { ...beforeRemote2, title: 'TabA 第二轮标题', content: 'Tab A 第二轮正文', updatedAt: new Date().toISOString(), version: undefined }, before: beforeRemote2NoV }],
      removed: [],
    });
    await broadcastFrom(pageA, [knowledgeId]);
    await wff(pageSame, id => document.querySelector(`[data-note-id="${id}"]`)?.textContent?.includes('TabA 第二轮标题'), knowledgeId);
    await bring(pageSame);
    await pageSame.click('button:has-text("立即保存")');
    await pageSame.waitForSelector('.web-conflict', { timeout: 15_000 });
    await pageSame.click('button:has-text("另存为副本")');
    await pageSame.waitForSelector('.web-conflict', { state: 'detached', timeout: 15_000 });
    await waitSaved(pageSame);
    const afterCopyNotes = await apiNotes(pageA);
    const copied = afterCopyNotes.find(note => note.title === 'TabSame 第二轮标题（副本）');
    assert.ok(copied, 'copy note created from conflict draft');
    assert.equal(copied.content, 'TabSame 第二轮草稿');
    const originalAfterCopy = afterCopyNotes.find(note => note.id === knowledgeId);
    assert.equal(originalAfterCopy.title, 'TabA 第二轮标题');
    assert.equal(originalAfterCopy.content, 'Tab A 第二轮正文', 'original not overwritten by save-copy');

    // Switch-while-dirty prompt: dirty a note then click another note → 保存并切换 / 放弃修改并切换 / 取消.
    await bring(pageSame);
    await pageSame.click(`[data-note-id="${knowledgeId}"]`);
    await wff(pageSame, () => document.querySelector('#web-note-title')?.value === 'TabA 第二轮标题', null);
    await pageSame.fill('#web-note-content', '切换前未保存草稿');
    await pageSame.click(`[data-note-id="${projectId}"]`);
    await pageSame.waitForSelector('#web-switch-title', { timeout: 5_000 });
    assert.equal(await pageSame.locator('.web-conflict button:has-text("保存并切换")').count(), 1);
    assert.equal(await pageSame.locator('.web-conflict button:has-text("放弃修改并切换")').count(), 1);
    assert.equal(await pageSame.locator('.web-conflict button:has-text("取消")').count(), 1);
    // Cancel keeps the draft on the original note.
    await pageSame.click('.web-conflict button:has-text("取消")');
    await pageSame.waitForSelector('#web-switch-title', { state: 'detached', timeout: 5_000 });
    assert.equal(await pageSame.inputValue('#web-note-content'), '切换前未保存草稿');
    // "保存并切换" saves against the current baseline (200) and switches to the project note.
    await pageSame.click(`[data-note-id="${projectId}"]`);
    await pageSame.waitForSelector('#web-switch-title', { timeout: 5_000 });
    await pageSame.click('.web-conflict button:has-text("保存并切换")');
    await pageSame.waitForSelector('#web-switch-title', { state: 'detached', timeout: 15_000 });
    await wff(pageSame, () => document.querySelector('#web-note-title')?.value === 'E2E 学习项目', null);
    assert.equal((await apiNotes(pageA)).find(note => note.id === knowledgeId).content, '切换前未保存草稿');

    // Remote delete while editing: local draft is preserved in a dialog (not silently discarded); save-copy creates a new note.
    await bring(pageA);
    await pageA.click('button:has-text("新建知识笔记")');
    await wff(pageA, () => document.querySelector('#web-note-title')?.value === '新知识笔记', null);
    const doomedId = await pageA.locator('.web-note-tree__item.is-selected').getAttribute('data-note-id');
    await pageA.fill('#web-note-content', '即将被远程删除');
    await pageA.waitForFunction(async id => {
      const body = await (await fetch(`${location.origin}/api/v1/notes`, { credentials: 'include' })).json();
      return body.value.notes.find(note => note.id === id)?.content === '即将被远程删除';
    }, doomedId, { timeout: 15_000, polling: 100 });
    await bring(pageSame);
    await pageSame.click(`[data-note-id="${doomedId}"]`);
    await wff(pageSame, () => document.querySelector('#web-note-content')?.value === '即将被远程删除', null);
    await pageSame.fill('#web-note-content', '远程删除前的本地草稿');
    const doomed = (await apiNotes(pageA)).find(note => note.id === doomedId);
    const { version: _dv, ...doomedBefore } = doomed;
    await serverDelta(pageA, { baseVersions: { [doomedId]: doomed.version }, upserts: [], removed: [{ id: doomedId, before: doomedBefore }] });
    await broadcastFrom(pageA, [doomedId]);
    await wff(pageSame, id => document.querySelectorAll(`[data-note-id="${id}"]`).length === 0, doomedId);
    await pageSame.waitForSelector('.web-conflict', { timeout: 15_000 });
    assert.match(await pageSame.locator('#web-conflict-title').innerText(), /删除/);
    assert.match(await pageSame.locator('#web-conflict-draft').inputValue(), /远程删除前的本地草稿/);
    assert.equal(await pageSame.inputValue('#web-note-content'), '远程删除前的本地草稿', 'draft still in editor');
    assert.equal(await pageSame.locator('.web-conflict button:has-text("另存为副本")').count(), 1);
    await pageSame.click('button:has-text("另存为副本")');
    await pageSame.waitForSelector('.web-conflict', { state: 'detached', timeout: 15_000 });
    await waitSaved(pageSame);
    const revivedCopy = (await apiNotes(pageA)).find(note => note.content === '远程删除前的本地草稿');
    assert.ok(revivedCopy, 'remote-deleted draft saved as a new copy note');
    await pageSame.close();

    // Two-device conflict: a separate browser context (independent session, no BroadcastChannel) based on the old version.
    const contextB = await newContext();
    const pageB = await contextB.newPage();
    const pageErrorsB = [];
    pageB.on('pageerror', error => pageErrorsB.push(error.message));
    await bring(pageB);
    await pageB.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(pageB, adminEmail, adminPassword);
    await pageB.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await pageB.click('[data-tab="notes"]');
    await pageB.waitForSelector(`[data-note-id="${knowledgeId}"]`, { timeout: 15_000 });
    await pageB.click(`[data-note-id="${knowledgeId}"]`);
    assert.equal(await pageB.inputValue('#web-note-content'), '切换前未保存草稿');

    // Device A edits and saves first.
    await bring(pageA);
    await pageA.click(`[data-note-id="${knowledgeId}"]`);
    await wff(pageA, () => document.querySelector('#web-note-content')?.value === '切换前未保存草稿', null);
    await pageA.fill('#web-note-content', 'Tab A 修改后的正文');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);

    // Device B edits (still based on old version) and autosaves → 409 conflict dialog; draft retained, autosave paused.
    await bring(pageB);
    await pageB.fill('#web-note-content', 'Tab B 本地草稿正文');
    await pageB.waitForSelector('.web-conflict', { timeout: 15_000 });
    const conflictText = await pageB.locator('.web-conflict').innerText();
    assert.match(conflictText, /保存冲突/);
    assert.match(conflictText, /TabA 第二轮标题|E2E 知识笔记/);
    assert.match(await pageB.locator('#web-conflict-draft').inputValue(), /Tab B 本地草稿正文/);
    assert.equal((await apiNotes(pageB)).find(note => note.id === knowledgeId).content, 'Tab A 修改后的正文');

    // "另存为副本": creates a new note containing the conflict draft; original untouched.
    await pageB.click('button:has-text("另存为副本")');
    await pageB.waitForSelector('.web-conflict', { state: 'detached', timeout: 15_000 });
    await waitSaved(pageB);
    const afterCopy = await apiNotes(pageB);
    const copy = afterCopy.find(note => note.content === 'Tab B 本地草稿正文');
    assert.ok(copy, 'copy note created');
    assert.equal(copy.content, 'Tab B 本地草稿正文');
    assert.equal(afterCopy.find(note => note.id === knowledgeId).content, 'Tab A 修改后的正文');

    // Second conflict scenario: "重新加载最新版本" picks up remote content.
    await bring(pageB);
    await pageB.click(`[data-note-id="${knowledgeId}"]`);
    await bring(pageA);
    await pageA.fill('#web-note-content', 'Tab A 第二次修改');
    await pageA.click('button:has-text("立即保存")');
    await waitSaved(pageA);
    await bring(pageB);
    await pageB.fill('#web-note-content', 'Tab B 第二次草稿');
    await pageB.waitForSelector('.web-conflict', { timeout: 15_000 });
    await pageB.click('button:has-text("重新加载最新版本")');
    await pageB.waitForSelector('.web-conflict', { state: 'detached', timeout: 15_000 });
    assert.equal(await pageB.inputValue('#web-note-content'), 'Tab A 第二次修改');
    await contextB.close();

    // JSON import preview/restore (missing then replace) through the UI.
    await bring(pageA);
    await pageA.click(`[data-note-id="${knowledgeId}"]`);
    const importFile = await fs.mkdtemp((await import('node:os')).tmpdir() + '/loginote-e2e-import-');
    try {
      const backupFile = `${importFile}/backup.json`;
      const existingNow = (await apiNotes(pageA)).find(note => note.id === knowledgeId);
      const { version: _v2, ...existingClean } = existingNow;
      await fs.writeFile(backupFile, JSON.stringify([
        { ...existingClean, title: '导入替换标题', content: '导入替换正文' },
        { id: 'import-new-note', title: '导入的新笔记', content: '新内容', noteType: 'knowledge', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
      ]));
      await pageA.setInputFiles('input[aria-label="选择笔记 JSON 备份"]', backupFile);
      await pageA.waitForSelector('.web-notes__import', { timeout: 15_000 });
      const previewText = await pageA.locator('.web-notes__import').innerText();
      assert.match(previewText, /共 2 篇，缺失 1 篇，同编号 1 篇/);
      await pageA.click('.web-notes__import button:has-text("确认恢复 1 篇")');
      await pageA.waitForSelector('text=恢复完成：新增 1 篇，恢复同编号笔记 0 篇，跳过 1 篇。', { timeout: 15_000 });
      await pageA.waitForSelector('[data-note-id="import-new-note"]', { timeout: 15_000 });
      // Replace mode: reload the knowledge note to the latest baseline first, then replace.
      await pageA.reload({ waitUntil: 'networkidle' });
      await pageA.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
      await pageA.click('[data-tab="notes"]');
      await pageA.click(`[data-note-id="${knowledgeId}"]`);
      await pageA.setInputFiles('input[aria-label="选择笔记 JSON 备份"]', backupFile);
      await pageA.waitForSelector('.web-notes__import', { timeout: 15_000 });
      const replaceRadio = pageA.locator('.web-notes__import input[type="radio"]').nth(1);
      await replaceRadio.check();
      await pageA.click('.web-notes__import button:has-text("确认恢复 2 篇")');
      await pageA.waitForSelector('text=恢复完成：新增 0 篇，恢复同编号笔记 2 篇，跳过 0 篇。', { timeout: 15_000 });
      assert.equal((await apiNotes(pageA)).find(note => note.id === knowledgeId).title, '导入替换标题');
      // Duplicate-id backup is rejected client-side with a clear message.
      const badFile = `${importFile}/bad.json`;
      await fs.writeFile(badFile, JSON.stringify([{ id: 'dup', title: 'a', content: 'b', noteType: 'knowledge', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, { id: 'DUP', title: 'c', content: 'd', noteType: 'knowledge', tags: [], links: [], backlinks: [], dueDates: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]));
      await pageA.setInputFiles('input[aria-label="选择笔记 JSON 备份"]', badFile);
      await pageA.waitForSelector('.web-alert--error', { timeout: 15_000 });
    } finally { await fs.rm(importFile, { recursive: true, force: true }); }

    // Delete a note via UI.
    await pageA.click('[data-note-id="import-new-note"]');
    await pageA.click('button:has-text("删除笔记")');
    await pageA.waitForFunction(id => document.querySelectorAll(`[data-note-id="${id}"]`).length === 0, 'import-new-note', { timeout: 15_000, polling: 100 });
    assert.equal((await apiNotes(pageA)).some(note => note.id === 'import-new-note'), false);

    await assertNoLocalStorage(contextA, pageA, 'notes flow A');
    assert.deepEqual(pageErrorsA, []);
    await contextA.close();
  });

  await check('Phase 4 flow: read-only model settings + default preference persist, plan generation streams/cancels, study tasks via server, no keys/baseURLs in browser', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const bring = async (target) => { await target.bringToFront(); };
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });

    // Track every response the browser receives: no API key or provider base URL may appear anywhere.
    const seenBodies = [];
    page.on('response', async response => {
      const url = response.url();
      if (!url.includes('/api/')) return;
      try { seenBodies.push(await response.text()); } catch { /* binary/aborted */ }
    });

    // Model settings: read-only whitelist, no key/baseURL inputs, default model preference persists.
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('#web-llm-config-title', { timeout: 15_000 });
    const settingsText = await page.locator('.web-panel:has(#web-llm-config-title)').innerText();
    assert.match(settingsText, /模型配置（只读）/);
    assert.match(settingsText, /fake-model/);
    assert.equal(await page.locator('#web-llm-api-key, input[name="apiKey"], input[name="baseUrl"]').count(), 0, 'no key/baseURL inputs');
    assert.equal(await page.locator('button:has-text("添加供应商"), button:has-text("删除供应商")').count(), 0);
    await page.selectOption('#web-llm-preference', 'fake::fake-model');
    await page.click('button:has-text("保存默认模型偏好")');
    await page.waitForSelector('text=默认模型已保存', { timeout: 15_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('#web-llm-preference', { timeout: 15_000 });
    assert.equal(await page.locator('#web-llm-preference').inputValue(), 'fake::fake-model', 'preference persists after reload');

    // Plan generation: streams and completes with a parsed plan; usage row shown.
    await bring(page);
    await page.click('[data-tab="plan-generation"]');
    await page.waitForSelector('#plan-subject', { timeout: 15_000 });
    await page.fill('#plan-subject', '学习 Rust 命令行开发');
    await page.fill('#plan-expectation', '能独立完成一个 CLI 工具');
    await page.click('button:has-text("生成学习计划")');
    await page.waitForSelector('[data-testid="plan-result"]', { timeout: 30_000 });
    const planText = await page.locator('[data-testid="plan-result"]').innerText();
    assert.match(planText, /测试学习计划/);
    assert.match(planText, /核心20%：Rust 基础能力/);
    await page.waitForSelector('[data-testid="plan-usage"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="plan-usage"]').innerText(), /输入 .* 输出 .* tokens/);
    assert.equal(await page.locator('[data-testid="plan-error"]').count(), 0);

    // Cancel: a slow prompt yields a stream that can be cancelled; the UI shows the cancelled notice.
    await page.fill('#plan-subject', '慢速测试计划');
    await page.click('button:has-text("生成学习计划")');
    await page.waitForSelector('button:has-text("取消生成")', { timeout: 15_000 });
    await page.click('button:has-text("取消生成")');
    await page.waitForSelector('text=已取消本次计划生成', { timeout: 15_000 });
    assert.equal(await page.locator('[data-testid="plan-result"]').count(), 0);

    // Study task generation from the notes tab: server reads the saved note and returns tasks; write into note works.
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    await page.click('button:has-text("新建项目")');
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === '新项目', null, { timeout: 15_000 });
    await page.fill('#web-note-title', 'E2E AI 项目');
    await page.fill('#web-note-content', '这是服务器保存的项目正文');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });
    await page.waitForSelector('[data-testid="study-task-panel"]', { timeout: 15_000 });
    await page.click('button:has-text("生成学习任务")');
    await page.waitForSelector('[data-testid="study-task-result"]', { timeout: 30_000 });
    const tasksText = await page.locator('[data-testid="study-task-result"]').innerText();
    assert.match(tasksText, /Rust 所有权/);
    assert.match(tasksText, /模式匹配/);
    await page.click('button:has-text("将任务写入笔记")');
    await page.waitForSelector('[data-testid="study-task-status"]:has-text("已写入")', { timeout: 15_000 });
    const noteContent = await page.inputValue('#web-note-content');
    assert.match(noteContent, /- \[ \] 阅读 \[\[Rust 所有权\]\] 资料/);
    assert.match(noteContent, /这是服务器保存的项目正文/);
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });

    // Unmigrated AI entries stay hidden: only the two migrated AI workflows are exposed.
    for (const hidden of ['logic-check', 'flow-analysis', 'review-tutor', 'textbook-generation', 'concept-generation', 'agent']) {
      assert.equal(await page.locator(`[data-tab="${hidden}"], button:has-text("${hidden}")`).count(), 0, `${hidden} must stay hidden`);
    }

    // No provider key or base URL in any API response the browser received.
    const allBodies = seenBodies.join('\n');
    for (const needle of ['e2e-local-fake-provider-value', '127.0.0.1:14000', 'apiKey', 'baseUrl']) {
      assert.equal(allBodies.includes(needle), false, `browser response leaked ${needle}`);
    }
    assert.deepEqual(pageErrors, []);
    await assertNoLocalStorage(context, page, 'phase 4 flow');
    await context.close();
  });

  await check('Phase 5 flow: upload document → background parse → status/bindings persist → edit → authenticated download → delete; unmigrated AI hidden', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    // Create a project note to bind the uploaded document to.
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    await page.click('button:has-text("新建项目")');
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === '新项目', null, { timeout: 15_000 });
    await page.fill('#web-note-title', 'E2E 资料项目');
    await page.fill('#web-note-content', '项目正文内容');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });

    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    for (const hidden of ['论证图', '知识抽取', '批量处理']) {
      assert.equal(await page.locator(`button:has-text("${hidden}")`).count(), 0, `${hidden} must stay hidden`);
    }
    const bodyText = '第一段 E2E 资料正文。\n\n## 小节\n\n第二段内容。';
    await page.setInputFiles('#web-doc-file', { name: 'e2e-notes.txt', mimeType: 'text/plain', buffer: Buffer.from(bodyText, 'utf8') });
    await page.fill('#web-doc-title', 'E2E 上传资料');
    await page.fill('#web-doc-category', 'E2E分类');
    await page.selectOption('#web-doc-project', { label: 'E2E 资料项目' });
    await page.click('button:has-text("上传资料")');
    await page.waitForSelector('[data-testid="web-doc-notice"]', { timeout: 20_000 });
    const item = page.locator('.web-doc-item', { hasText: 'E2E 上传资料' });
    await item.waitFor({ timeout: 15_000 });
    // Background worker parses the TXT into a structured document (polling recovers status).
    await item.locator('[data-testid^="web-doc-status-"]', { hasText: '已完成' }).waitFor({ timeout: 30_000 });
    const itemText = await item.innerText();
    assert.match(itemText, /E2E分类/);
    assert.match(itemText, /绑定项目：E2E 资料项目/);

    // Reload: state (status, category, binding) is recovered from the server.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    const itemReloaded = page.locator('.web-doc-item', { hasText: 'E2E 上传资料' });
    await itemReloaded.waitFor({ timeout: 15_000 });
    const reloadedText = await itemReloaded.innerText();
    assert.match(reloadedText, /已完成/);
    assert.match(reloadedText, /E2E分类/);
    assert.match(reloadedText, /绑定项目：E2E 资料项目/);

    // Edit category + project bindings and persist.
    await itemReloaded.locator('input[type="text"]').fill('更新分类');
    await itemReloaded.locator('button', { hasText: '保存分类与绑定' }).click();
    await page.waitForSelector('[data-testid="web-doc-notice"]:has-text("已更新")', { timeout: 15_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    const itemEdited = page.locator('.web-doc-item', { hasText: 'E2E 上传资料' });
    await itemEdited.waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const item = Array.from(document.querySelectorAll('.web-doc-item')).find(el => el.textContent?.includes('E2E 上传资料'));
      return !!item && Array.from(item.querySelectorAll('input[type="text"]')).some(input => input.value === '更新分类');
    }, null, { timeout: 15_000 });
    assert.match(await itemEdited.innerText(), /更新分类/);
    assert.match(await itemEdited.innerText(), /E2E 资料项目/);

    // Authenticated download via the content API (blob fetch + browser download).
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      itemEdited.locator('[data-testid^="web-doc-download-"]').click(),
    ]);
    const stream = await download.createReadStream();
    let downloaded = '';
    for await (const chunk of stream) downloaded += Buffer.from(chunk).toString('utf8');
    assert.equal(downloaded, bodyText);
    assert.equal(download.suggestedFilename(), 'e2e-notes.txt');

    // Delete (two-step confirm) removes the document from the list and persists after reload.
    const deleteButton = itemEdited.locator('[data-testid^="web-doc-delete-"]');
    await deleteButton.click();
    await deleteButton.click();
    await page.waitForFunction(() => !Array.from(document.querySelectorAll('.web-doc-item')).some(el => el.textContent?.includes('E2E 上传资料')), null, { timeout: 15_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.web-doc-item', { hasText: 'E2E 上传资料' }).count(), 0, 'deleted document stays deleted after reload');
    assert.deepEqual(pageErrors, []);
    await assertNoLocalStorage(context, page, 'phase 5 documents flow');
    await context.close();
  });

  await check('Phase 6 flow: parse→index→hybrid search finds phrase → reader highlights locator → reindex; notes search via API; unmigrated AI hidden', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    const bodyText = '检索闭环资料\n\n光子的能量与频率成正比，普朗克常数给出了量子化关系。\n\n光电效应说明光的粒子性。';
    await page.setInputFiles('#web-doc-file', { name: 'e2e-search.txt', mimeType: 'text/plain', buffer: Buffer.from(bodyText, 'utf8') });
    await page.fill('#web-doc-title', 'E2E 检索资料');
    await page.click('button:has-text("上传资料")');
    const item = page.locator('.web-doc-item', { hasText: 'E2E 检索资料' });
    await item.waitFor({ timeout: 15_000 });
    await item.locator('[data-testid^="web-doc-status-"]', { hasText: '已完成' }).waitFor({ timeout: 30_000 });
    await page.waitForFunction(() => {
      const item = Array.from(document.querySelectorAll('.web-doc-item')).find(el => el.textContent?.includes('E2E 检索资料'));
      const status = item?.querySelector('[data-testid^="web-doc-index-"]');
      return Boolean(status && status.textContent?.includes('已索引'));
    }, null, { timeout: 30_000 });
    assert.match(await item.locator('[data-testid^="web-doc-index-"]').innerText(), /已索引/);
    // Hybrid search finds the phrase from the document chunks.
    await page.fill('#web-doc-search-query', '光子 普朗克');
    await page.click('form[aria-label="检索资料"] button[type="submit"]');
    await page.waitForSelector('[data-testid="web-doc-search-results"]', { timeout: 20_000 });
    const resultsText = await page.locator('[data-testid="web-doc-search-results"]').innerText();
    assert.match(resultsText, /E2E 检索资料/);
    assert.match(resultsText, /相关度/);
    // Locate in reader: highlighted block contains the query area.
    await page.locator('[data-testid="web-doc-search-result"]', { hasText: 'E2E 检索资料' }).first().locator('[data-testid="web-doc-search-open"]').click();
    await page.waitForSelector('[data-testid="web-doc-reader"]', { timeout: 15_000 });
    const readerText = await page.locator('[data-testid="web-doc-reader"]').innerText();
    assert.match(readerText, /普朗克/);
    assert.ok(await page.locator('[data-testid="web-doc-reader"] .is-highlighted').count() >= 1, 'reader highlights the matching block');
    await page.locator('[data-testid="web-doc-reader"] button:has-text("关闭阅读")').click();
    // Reindex button submits an index job and status returns to indexed.
    await item.locator('[data-testid^="web-doc-reindex-"]').click();
    await page.waitForSelector('[data-testid="web-doc-notice"]:has-text("索引重建")', { timeout: 15_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    const itemAfter = page.locator('.web-doc-item', { hasText: 'E2E 检索资料' });
    await itemAfter.waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const status = Array.from(document.querySelectorAll('.web-doc-item')).find(el => el.textContent?.includes('E2E 检索资料'))
        ?.querySelector('[data-testid^="web-doc-index-"]');
      return status && (status.textContent?.includes('已索引') || status.textContent?.includes('索引中'));
    }, null, { timeout: 30_000 });
    await page.waitForFunction(() => {
      const status = Array.from(document.querySelectorAll('.web-doc-item')).find(el => el.textContent?.includes('E2E 检索资料'))
        ?.querySelector('[data-testid^="web-doc-index-"]');
      return status && status.textContent?.includes('已索引');
    }, null, { timeout: 30_000 });
    // Notes search via the API (notes scope is API-first in Phase 6): create a note then search it.
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    await page.click('button:has-text("新建知识笔记")');
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === '新知识笔记', null, { timeout: 15_000 });
    await page.fill('#web-note-title', 'E2E 光子笔记');
    await page.fill('#web-note-content', '光子的能量由普朗克关系决定，光电效应验证了粒子性。');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });
    // Read the saved note id from the vault tree, then scope the notes search to it.
    const noteId = await page.waitForFunction(() => {
      const selected = document.querySelector('.web-note-tree__item.is-selected');
      return selected?.getAttribute('data-note-id') ?? null;
    }, null, { timeout: 15_000 });
    const noteIdValue = await noteId.jsonValue();
    assert.ok(noteIdValue, 'new note id visible in the tree');
    // CSRF for API calls comes from the authenticated session endpoint (same cookie jar).
    const sessionRes = await page.request.get(`${baseUrl}/api/v1/auth/session`);
    const csrfToken = (await sessionRes.json()).value.csrfToken;
    let noteSearch = null;
    for (let index = 0; index < 120 && !noteSearch; index += 1) {
      const response = await page.request.post(`${baseUrl}/api/v1/rag/search`, {
        headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        data: { query: '普朗克 光子', scope: 'notes', noteIds: [noteIdValue], limit: 5 },
      });
      if (response.status() === 200) {
        const payload = await response.json();
        if (payload.value.results.length > 0) noteSearch = payload.value.results;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(noteSearch, `notes search finds the indexed note (noteId ${noteIdValue})`);
    assert.ok(noteSearch.every(result => result.noteId === noteIdValue), 'scoped notes results only contain the requested note');
    assert.ok(noteSearch.some(result => result.title === 'E2E 光子笔记'));
    for (const hidden of ['论证图', '知识抽取', '批量处理']) {
      assert.equal(await page.locator(`button:has-text("${hidden}")`).count(), 0, `${hidden} must stay hidden`);
    }
    assert.deepEqual(pageErrors, []);
    await assertNoLocalStorage(context, page, 'phase 6 retrieval flow');
    await context.close();
  });

  await check('Phase 7 flow: textbook job → progress → chapter preview (Mermaid SVG + invalid fallback) → export Markdown/JSON → stop slow job; progressive course + progress persist + export; unmigrated hidden', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    // Create a project note and a parsed source document for generation.
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    await page.click('button:has-text("新建项目")');
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === '新项目', null, { timeout: 15_000 });
    await page.fill('#web-note-title', 'E2E 教材项目');
    await page.fill('#web-note-content', '教材项目正文：函数与导数。');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });
    // Second project for the slow-stop flow (title is part of the prompt so the fake LLM slows only its chapters).
    await page.click('button:has-text("新建项目")');
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === '新项目', null, { timeout: 15_000 });
    await page.fill('#web-note-title', '慢速教材项目');
    await page.fill('#web-note-content', '慢速教材项目正文：用于停止测试。');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });
    await page.click('[data-tab="documents"]');
    await page.waitForSelector('#web-documents-title', { timeout: 15_000 });
    await page.setInputFiles('#web-doc-file', { name: 'e2e-textbook.txt', mimeType: 'text/plain', buffer: Buffer.from('函数与导数的定义。导数描述瞬时变化率。', 'utf8') });
    await page.fill('#web-doc-title', 'E2E 教材来源');
    await page.click('button:has-text("上传资料")');
    const docItem = page.locator('.web-doc-item', { hasText: 'E2E 教材来源' });
    await docItem.waitFor({ timeout: 15_000 });
    await docItem.locator('[data-testid^="web-doc-status-"]', { hasText: '已完成' }).waitFor({ timeout: 30_000 });
    // Textbook workbench: select project + parsed source and create the generation job.
    await page.click('[data-tab="textbook"]');
    await page.waitForSelector('#web-textbook-title', { timeout: 15_000 });
    await page.waitForFunction(() => {
      const options = Array.from(document.querySelectorAll('#web-textbook-project option'));
      return options.some(option => option.textContent?.includes('E2E 教材项目'));
    }, null, { timeout: 15_000 });
    await page.selectOption('#web-textbook-project', { label: 'E2E 教材项目' });
    await page.waitForFunction(() => {
      const options = Array.from(document.querySelectorAll('#web-textbook-sources option'));
      return options.some(option => option.textContent?.includes('E2E 教材来源'));
    }, null, { timeout: 15_000 });
    await page.selectOption('#web-textbook-sources', { label: 'E2E 教材来源' });
    await page.click('[data-testid="web-textbook-create"]');
    await page.waitForSelector('[data-testid="web-textbook-notice"], [data-testid="web-textbook-error"]', { timeout: 20_000 });
    if (await page.locator('[data-testid="web-textbook-error"]').count()) {
      throw new Error(`textbook create error: ${await page.locator('[data-testid="web-textbook-error"]').innerText()}`);
    }
    // Job progress appears; artifacts show up as chapters are checkpointed.
    await page.waitForSelector('[data-testid="web-textbook-job"]', { timeout: 20_000 });
    // Wait for the finished textbook (its book artifact appears only after all chapters + quality review).
    let artifactVisible = false;
    let lastJobSnap = '';
    for (let index = 0; index < 80 && !artifactVisible; index += 1) {
      artifactVisible = (await page.locator('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook"]').count()) > 0;
      if (!artifactVisible) {
        const jobsText = await page.locator('[data-testid="web-textbook-job"]').allInnerTexts().catch(() => []);
        lastJobSnap = jobsText.join(' | ');
        if (jobsText.some(text => /failed/.test(text))) throw new Error(`textbook job failed: ${lastJobSnap}`);
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    assert.ok(artifactVisible, `textbook artifacts did not appear: ${lastJobSnap}`);
    // Open the chapter artifact reader.
    const chapterCard = page.locator('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook_chapter"]').first();
    await chapterCard.locator('[data-testid="web-textbook-open"]').click();
    await page.waitForSelector('[data-testid="web-textbook-reader"]', { timeout: 15_000 });
    const readerText = await page.locator('[data-testid="web-textbook-reader"]').innerText();
    assert.match(readerText, /导数描述瞬时变化率|核心概念|基础/, readerText.slice(0, 200));
    // Mermaid: the valid fenced diagram renders to an inline <svg> inside the web diagram element
    // (browser-only Mermaid, no desktop iframe, no desktop runner entry in dist-web).
    try {
      await page.waitForFunction(() => {
        const host = document.querySelector('[data-testid="web-textbook-reader"] [data-testid="web-mermaid-diagram"][data-status="ready"]');
        if (!host) return false;
        const svg = host.querySelector('svg');
        return Boolean(svg && svg.getAttribute('aria-roledescription')?.includes('flowchart') && host.textContent?.includes('导数'));
      }, null, { timeout: 30_000 });
    } catch (error) {
      const diag = await page.evaluate(() => ({
        reader: document.querySelector('[data-testid="web-textbook-reader"]')?.innerText?.slice(0, 1500),
        fallback: document.querySelector('[data-testid="web-mermaid-fallback"]')?.innerText?.slice(0, 500),
        diagrams: Array.from(document.querySelectorAll('[data-testid="web-mermaid-diagram"]')).map(node => ({ status: node.getAttribute('data-status'), html: node.innerHTML.slice(0, 400) })),
      }));
      throw new Error(`${error.message} | mermaid diag: ${JSON.stringify(diag)}`);
    }
    assert.equal(await page.locator('iframe[data-textbook-mermaid-frame]').count(), 0, 'no desktop mermaid frame used on web');
    // The static host SPA-falls back to index.html for unknown paths; verify the response is NOT the desktop mermaid runner.
    const mermaidEntryResponse = await page.request.get(`${baseUrl}/mermaid-renderer.html`);
    const mermaidEntryBody = await mermaidEntryResponse.text();
    assert.equal(mermaidEntryBody.includes('loginote-mermaid-ready'), false, 'desktop mermaid renderer entry is not served');
    assert.equal(/mermaid-renderer[^"']*\.js/u.test(mermaidEntryBody), false, 'index.html does not reference a mermaid renderer entry');
    // Invalid fenced diagram falls back to source text only (no injected SVG, no page error).
    const fallback = page.locator('[data-testid="web-textbook-reader"] [data-testid="web-mermaid-fallback"]');
    await fallback.waitFor({ timeout: 15_000 });
    assert.match(await fallback.innerText(), /not a valid mermaid diagram/);
    assert.equal(await fallback.locator('svg').count(), 0, 'invalid diagram does not render SVG');
    // Export JSON + Markdown via client Blob downloads.
    const artifactCount = await page.locator('[data-testid="web-textbook-export"]').count();
    assert.ok(artifactCount > 0);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      page.locator('[data-testid="web-textbook-export"]').first().click(),
    ]);
    const exportStream = await download.createReadStream();
    let exported = '';
    for await (const chunk of exportStream) exported += Buffer.from(chunk).toString('utf8');
    assert.ok(exported.length > 0, 'export contains artifact JSON');
    assert.ok(download.suggestedFilename().endsWith('.json'));
    const bookCard = page.locator('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook"]').first();
    const [mdDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      bookCard.locator('[data-testid="web-textbook-export-md"]').click(),
    ]);
    const mdStream = await mdDownload.createReadStream();
    let markdown = '';
    for await (const chunk of mdStream) markdown += Buffer.from(chunk).toString('utf8');
    assert.ok(mdDownload.suggestedFilename().endsWith('.md'), `markdown export filename: ${mdDownload.suggestedFilename()}`);
    assert.match(markdown, /^# /);
    assert.match(markdown, /## /);
    assert.match(markdown, /导数描述瞬时变化率/);
    // Chapter-level Markdown export preserves the fenced mermaid source.
    const [chapterMd] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      chapterCard.locator('[data-testid="web-textbook-export-md"]').click(),
    ]);
    const chapterMdStream = await chapterMd.createReadStream();
    let chapterMarkdown = '';
    for await (const chunk of chapterMdStream) chapterMarkdown += Buffer.from(chunk).toString('utf8');
    assert.match(chapterMarkdown, /```mermaid\nflowchart TD/);
    // Progressive course: create, page list, progress persisted after reload; export course JSON/Markdown.
    await page.click('[data-testid="web-progressive-create"]');
    await page.waitForSelector('[data-testid="web-progressive-page"]', { timeout: 40_000 });
    await page.locator('[data-testid="web-progressive-open"]').first().click();
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    await page.click('[data-tab="textbook"]');
    await page.waitForSelector('#web-textbook-title', { timeout: 15_000 });
    await page.selectOption('#web-textbook-project', { label: 'E2E 教材项目' });
    await page.waitForSelector('[data-testid="web-progressive-course"]', { timeout: 30_000 });
    const courseText = await page.locator('[data-testid="web-progressive-course"]').innerText();
    assert.match(courseText, /进度页/);
    // Generated textbook reference is a desktop-compatible manifest, so a later UI edit-save succeeds
    // (no 422 教材清单格式不正确). The notes tab shows the saved status after re-editing the project note.
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    await page.locator('.web-note-tree__item', { hasText: 'E2E 教材项目' }).click();
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === 'E2E 教材项目', null, { timeout: 15_000 });
    await page.fill('#web-note-content', '教材生成后的再次编辑正文。');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });
    const savedNote = (await (await page.request.get(`${baseUrl}/api/v1/notes`)).json()).value.notes.find(note => note.title === 'E2E 教材项目');
    assert.equal(savedNote.content, '教材生成后的再次编辑正文。');
    assert.ok(savedNote.textbook && savedNote.textbook.schemaVersion === 1 && savedNote.textbook.revisionId, 'desktop-compatible textbook manifest preserved after edit-save');
    await page.click('[data-tab="textbook"]');
    await page.waitForSelector('#web-textbook-title', { timeout: 15_000 });
    await page.selectOption('#web-textbook-project', { label: 'E2E 教材项目' });
    const [courseMd] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      page.locator('[data-testid="web-progressive-export"]').click(),
    ]);
    assert.ok(courseMd.suggestedFilename().endsWith('.json'));
    // Stop a running textbook job on the slow project: chapter 1 completes, chapter 2 drips slowly, stop mid-chapter.
    await page.selectOption('#web-textbook-project', { label: '慢速教材项目' });
    await page.waitForFunction(() => {
      const options = Array.from(document.querySelectorAll('#web-textbook-sources option'));
      return options.some(option => option.textContent?.includes('E2E 教材来源'));
    }, null, { timeout: 15_000 });
    await page.selectOption('#web-textbook-sources', { label: 'E2E 教材来源' });
    // Wait for the workbench to switch to the slow project (previous project's book artifact disappears after refresh).
    await page.waitForFunction(() => {
      const select = document.querySelector('#web-textbook-project');
      return select && select.selectedOptions[0]?.textContent?.includes('慢速教材项目')
        && document.querySelectorAll('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook"]').length === 0
        && document.querySelectorAll('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook_chapter"]').length === 0;
    }, null, { timeout: 15_000 });
    await page.click('[data-testid="web-textbook-create"]');
    await page.waitForSelector('[data-testid="web-textbook-progress"]', { timeout: 20_000 });
    // Wait until the first chapter artifact is checkpointed and the job is still running (chapter 2 in flight).
    await page.waitForFunction(() => {
      const artifacts = document.querySelectorAll('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook_chapter"]');
      return artifacts.length === 1 && Boolean(document.querySelector('[data-testid="web-textbook-stop"]'));
    }, null, { timeout: 30_000 });
    const progressBeforeStop = await page.locator('[data-testid="web-textbook-progress"]').innerText();
    assert.match(progressBeforeStop, /生成中/);
    await page.click('[data-testid="web-textbook-stop"]');
    await page.waitForFunction(() => /停止/.test(document.querySelector('[data-testid="web-textbook-notice"]')?.textContent || ''), null, { timeout: 15_000 });
    // Cancellation settles: the job reaches cancelled and no book artifact is published; chapter 1 is kept.
    await page.waitForFunction(() => {
      const jobs = Array.from(document.querySelectorAll('[data-testid="web-textbook-job"]'));
      return jobs.some(job => job.getAttribute('data-job-status') === 'cancelled');
    }, null, { timeout: 20_000 });
    const chapterCountAtStop = await page.locator('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook_chapter"]').count();
    assert.ok(chapterCountAtStop >= 1, 'completed chapter artifact kept after stop');
    assert.equal(await page.locator('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook"]').count(), 0, 'no textbook published after stop');
    // Wait briefly: no further chapters/artifacts appear after stop.
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(await page.locator('[data-testid="web-textbook-artifact"][data-artifact-kind="textbook_chapter"]').count(), chapterCountAtStop, 'chapter count stays after stop');
    const jobsAfterStop = await page.locator('[data-testid="web-textbook-job"]').allInnerTexts();
    assert.ok(jobsAfterStop.some(text => text.includes('cancelled')), `job shows cancelled: ${jobsAfterStop.join(' | ')}`);
    // Unmigrated sandbox entries stay hidden.
    for (const hidden of ['联网证据', '交互图', 'H5P', 'S2']) {
      assert.equal(await page.locator(`button:has-text("${hidden}")`).count(), 0, `${hidden} must stay hidden`);
    }
    assert.deepEqual(pageErrors, []);
    await assertNoLocalStorage(context, page, 'phase 7 textbook flow');
    await context.close();
  });
  await check('Phase 8 flow: quick check generate→evaluate→confirm write→read model; review chat→score→record; cognition preview→confirm→409 re-preview; report export; unmigrated hidden', async () => {
    const context = await newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    // Server session DTO carries the CSRF token; direct API calls in this check authenticate with it.
    const apiCsrf = async () => (await (await page.request.get(`${baseUrl}/api/v1/auth/session`)).json()).value.csrfToken;
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await signInThroughUi(page, adminEmail, adminPassword);
    await page.waitForSelector('[data-testid="session-user"]', { timeout: 15_000 });
    // Create a knowledge note with body text for quick check/review.
    await page.click('[data-tab="notes"]');
    await page.waitForSelector('.web-notes', { timeout: 15_000 });
    await page.click('button:has-text("新建知识笔记")');
    await page.waitForFunction(() => document.querySelector('#web-note-title')?.value === '新知识笔记', null, { timeout: 15_000 });
    await page.fill('#web-note-title', 'E2E 导数知识点');
    await page.fill('#web-note-content', '导数是瞬时变化率。导数在几何上表示切线斜率。');
    await page.waitForSelector('[data-testid="notes-save-status"]:has-text("已保存")', { timeout: 15_000 });
    // Learning tab is available; unmigrated AI entries stay hidden.
    assert.equal(await page.locator('[data-tab="learning"]').count(), 1, 'learning tab available');
    for (const hidden of ['logic-check', 'flow-analysis', 'review-tutor', 'cognition-manager', 'agent']) {
      assert.equal(await page.locator(`[data-tab="${hidden}"]`).count(), 0, `${hidden} must stay hidden`);
    }
    await page.click('[data-tab="learning"]');
    await page.waitForSelector('#web-learning-title', { timeout: 15_000 });
    await page.waitForFunction(() => {
      const options = Array.from(document.querySelectorAll('#web-learning-note option'));
      return options.some(option => option.textContent?.includes('E2E 导数知识点'));
    }, null, { timeout: 15_000 });
    await page.selectOption('#web-learning-note', { label: 'E2E 导数知识点' });
    // Quick check: generate → answer Q1/Q2, leave Q3 skipped → evaluate → confirm write.
    await page.click('[data-testid="web-quick-check-generate"]');
    try {
      await page.waitForSelector('[data-testid="web-quick-check-card"]', { timeout: 20_000 });
    } catch (error) {
      throw new Error(`${error.message} | error=${await page.locator('[data-testid="web-learning-error"]').innerText().catch(() => '(none)')} | notice=${await page.locator('[data-testid="web-learning-notice"]').innerText().catch(() => '(none)')}`);
    }
    assert.equal(await page.locator('[data-testid="web-quick-check-question"]').count(), 3);
    await page.fill('[aria-label="第 1 题作答"]', '导数是瞬时变化率');
    await page.click('input[name="Q2-A"]');
    await page.click('[data-testid="web-quick-check-evaluate"]');
    await page.waitForSelector('[data-testid="web-quick-check-assessment"]', { timeout: 20_000 });
    assert.match(await page.locator('[data-testid="web-quick-check-assessment"]').innerText(), /concept/);
    const reviewRowsBefore = (await (await page.request.get(`${baseUrl}/api/v1/review/records`)).json()).value.records.length;
    await page.click('[data-testid="web-quick-check-confirm"]');
    await page.waitForFunction(() => /已写入|重复提交已忽略/.test(document.querySelector('[data-testid="web-learning-notice"]')?.textContent || ''), null, { timeout: 15_000 });
    const reviewRowsAfter = (await (await page.request.get(`${baseUrl}/api/v1/review/records`)).json()).value.records.length;
    assert.equal(reviewRowsAfter, reviewRowsBefore + 1, 'confirmed quick check appended exactly one review record');
    // Note DSR state updated by the server transaction (GET notes shows dsrState).
    const notesAfter = (await (await page.request.get(`${baseUrl}/api/v1/notes`)).json()).value.notes;
    const dsrNote = notesAfter.find(note => note.title === 'E2E 导数知识点');
    assert.ok(dsrNote.dsrState && typeof dsrNote.dsrState.reviewCount === 'number' && dsrNote.dsrState.reviewCount >= 1, 'DSR state written');
    // Repeated confirm is a no-op (the UI marks it written; the server idempotency also ignores duplicates).
    assert.equal(await page.locator('[data-testid="web-quick-check-confirm"]').innerText(), '已写入');
    // Review chat: send an answer → tutor reply → score → confirm write.
    await page.fill('#web-review-input', '导数是函数在某一点的瞬时变化率');
    await page.click('[data-testid="web-review-send"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="web-review-chat"] .web-doc-item').length >= 2, null, { timeout: 20_000 });
    await page.click('[data-testid="web-review-score"]');
    await page.waitForSelector('[data-testid="web-review-scoring"]', { timeout: 20_000 });
    assert.match(await page.locator('[data-testid="web-review-scoring"]').innerText(), /良好|good|准确/);
    const reviewRowsBefore2 = (await (await page.request.get(`${baseUrl}/api/v1/review/records`)).json()).value.records.length;
    await page.click('[data-testid="web-review-confirm"]');
    await page.waitForFunction(() => /已写入|重复提交已忽略/.test(document.querySelector('[data-testid="web-learning-notice"]')?.textContent || ''), null, { timeout: 15_000 });
    const reviewRowsAfter2 = (await (await page.request.get(`${baseUrl}/api/v1/review/records`)).json()).value.records.length;
    assert.equal(reviewRowsAfter2, reviewRowsBefore2 + 1, 'confirmed review appended exactly one review record');
    const reviewKinds = (await (await page.request.get(`${baseUrl}/api/v1/review/records`)).json()).value.records.map(record => record.kind).sort();
    assert.deepEqual(reviewKinds, ['quick_check', 'review_chat'].sort());
    // Cognition: preview shows pending change without writing; confirm writes; concurrent/stale confirm → 409 then re-preview.
    const cognitionBefore = (await (await page.request.get(`${baseUrl}/api/v1/cognition`)).json()).value;
    assert.equal(cognitionBefore.items.length, 0);
    await page.fill('#web-cognition-input', '我理解导数是瞬时变化率。');
    await page.click('[data-testid="web-cognition-preview"]');
    await page.waitForSelector('[data-testid="web-cognition-preview-panel"]', { timeout: 15_000 });
    const afterPreview = (await (await page.request.get(`${baseUrl}/api/v1/cognition`)).json()).value;
    assert.equal(afterPreview.items.length, 0, 'preview writes nothing');
    await page.click('[data-testid="web-cognition-confirm"]');
    await page.waitForSelector('[data-testid="web-cognition-item"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="web-cognition-item"]').first().innerText(), /导数/);
    // Stale digest: direct API confirm with an outdated digest → 409 version_conflict.
    // After a real change through the API, replaying the old digest must 409.
    const apiPreview = (await (await page.request.post(`${baseUrl}/api/v1/cognition/preview`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf() }, data: { changes: [{ kind: 'upsert_item', item: { id: 'cog-api-e2e', text: '第一版陈述' } }] } })).json()).value;
    const firstConfirm = await page.request.post(`${baseUrl}/api/v1/cognition/confirm`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf(), 'Idempotency-Key': `e2e-cog-${Date.now()}` }, data: { candidateDigest: apiPreview.candidateDigest, changes: apiPreview.changes, expectedRevisions: apiPreview.revisions } });
    assert.equal(firstConfirm.status(), 200);
    const secondPreview = (await (await page.request.post(`${baseUrl}/api/v1/cognition/preview`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf() }, data: { changes: [{ kind: 'upsert_item', item: { id: 'cog-api-e2e', text: '第二版陈述' } }] } })).json()).value;
    const secondConfirm = await page.request.post(`${baseUrl}/api/v1/cognition/confirm`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf(), 'Idempotency-Key': `e2e-cog2-${Date.now()}` }, data: { candidateDigest: secondPreview.candidateDigest, changes: secondPreview.changes, expectedRevisions: secondPreview.revisions } });
    assert.equal(secondConfirm.status(), 200, 'second update with fresh preview succeeds');
    const staleConfirm = await page.request.post(`${baseUrl}/api/v1/cognition/confirm`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf(), 'Idempotency-Key': `e2e-cog3-${Date.now()}` }, data: { candidateDigest: secondPreview.candidateDigest, changes: secondPreview.changes, expectedRevisions: secondPreview.revisions } });
    assert.equal(staleConfirm.status(), 409, 'stale candidate digest/expected revisions conflict');
    assert.equal((await staleConfirm.json()).error.code, 'version_conflict');
    // Re-preview after conflict succeeds against the new baseline and can be confirmed.
    const rePreview = (await (await page.request.post(`${baseUrl}/api/v1/cognition/preview`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf() }, data: { changes: [{ kind: 'upsert_item', item: { id: 'cog-api-e2e', text: '第三版陈述' } }] } })).json()).value;
    const reConfirm = await page.request.post(`${baseUrl}/api/v1/cognition/confirm`, { headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': await apiCsrf(), 'Idempotency-Key': `e2e-cog4-${Date.now()}` }, data: { candidateDigest: rePreview.candidateDigest, changes: rePreview.changes, expectedRevisions: rePreview.revisions } });
    assert.equal(reConfirm.status(), 200);
    // Read models reflect the confirmed writes; timezone/asOfDate shown; report export downloads.
    // Force-click (the button may be re-rendered by an in-flight refresh; Playwright's stability wait can hang).
    await page.locator('[data-testid="web-read-model-refresh"]').click({ force: true, timeout: 10_000 });
    await page.waitForSelector('[data-testid="web-profile-read-model"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="web-profile-read-model"]').innerText(), /本地日期 \d{4}-\d{2}-\d{2}/);
    const [reportDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      page.locator('[data-testid="web-report-export"]').click({ force: true, timeout: 10_000 }),
    ]);
    assert.ok(reportDownload.suggestedFilename().endsWith('.json'));
    // No localStorage/IndexedDB usage and no uncaught page errors.
    assert.deepEqual(pageErrors, []);
    await assertNoLocalStorage(context, page, 'phase 8 learning flow');
    await context.close();
  });
} finally {
  await browser.close();
}

if (failures) { console.error(`${failures} smoke check(s) failed`); process.exit(1); }
console.log('web-e2e smoke passed');
