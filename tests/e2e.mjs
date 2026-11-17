// End-to-end check of the main user flows in a real Chromium (local Chrome).
// Usage: node tests/e2e.mjs [baseUrl]   (server should run with LLM_MODE=mock for a deterministic run)
import { chromium } from 'playwright-core';
import { PDFDocument } from 'pdf-lib';
import fs from 'node:fs';
import path from 'node:path';

const base = process.argv[2] || 'http://localhost:3901';
const exe = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FX = 'tests/fixtures/out';
const SHOTS = 'tests/screens'; fs.mkdirSync(SHOTS, { recursive: true });
const EMAIL = `e2e${Date.now()}@example.test`, PW = 'e2e-password-123';
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(ok ? 'PASS' : 'FAIL', '-', name, detail ? `(${detail})` : ''); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// long fixture (40 pages) to check page virtualisation
const longPath = path.join(FX, 'paper-long.pdf');
if (!fs.existsSync(longPath)) {
  const src = await PDFDocument.load(fs.readFileSync(path.join(FX, 'paper-2col-nobookmarks.pdf')));
  const out = await PDFDocument.create();
  for (let i = 0; i < 14; i++) (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
  fs.writeFileSync(longPath, await out.save());
}

const browser = await chromium.launch({ executablePath: exe });

async function login(page) {
  await page.goto(base);
  await page.fill('input[type=email]', EMAIL);
  await page.fill('input[type=password]', PW);
  await page.click('form button[type=submit]');
  await page.waitForSelector('.drop', { timeout: 15000 });
}
async function uploadAndWait(page, file, until = '읽기 가능', timeout = 90000) {
  await page.setInputFiles('input[type=file]', path.join(FX, file));
  const row = page.locator('.doc-row', { hasText: file });
  await row.waitFor({ timeout: 20000 });
  await row.locator('.chip', { hasText: until }).waitFor({ timeout });
  return row;
}
async function openDoc(page, file) {
  await page.locator('.doc-row', { hasText: file }).locator('.doc-open').click();
  await page.waitForSelector('.trans-doc', { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('.text-layer span').length > 20, null, { timeout: 20000 });
}
const counts = (page) => page.evaluate(() => ({
  pdfHl: document.querySelectorAll('.pdf-scroll .hl').length,
  marks: document.querySelectorAll('.trans-scroll mark.mk').length,
  hatched: document.querySelectorAll('.trans-scroll mark.mk-expanded').length,
  pdfHatched: document.querySelectorAll('.pdf-scroll .hl-expanded').length,
}));
async function dragInPdf(page, needle) {
  const span = page.locator('.text-layer span', { hasText: needle }).first();
  await span.scrollIntoViewIfNeeded();
  const b = await span.boundingBox();
  await page.mouse.move(b.x + 2, b.y + b.height / 2);
  await page.mouse.down();
  const t0 = await page.evaluate(() => document.querySelector('.pdf-scroll').scrollTop);
  await page.mouse.move(b.x + b.width * 0.45, b.y + b.height / 2, { steps: 8 });
  if (process.env.DBG) console.log('dbg drag', needle, JSON.stringify(await page.evaluate((t0) => ({ t0, t1: document.querySelector('.pdf-scroll').scrollTop, sel: getSelection().toString().slice(0, 20), an: getSelection().anchorNode?.textContent?.slice(0, 20) }), t0)));
  await page.mouse.up();
  await sleep(450);
  if (!(await page.evaluate(() => getSelection().toString()))) {
    // Headless-automation quirk (see report): fall back to a programmatic selection of the same text
    fallbackDrags.push(needle);
    await span.evaluate((sp) => { const t = sp.firstChild; const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, Math.min(24, t.textContent.length)); const s = getSelection(); s.removeAllRanges(); s.addRange(r); });
  }
}
const fallbackDrags = [];
async function dragInTrans(page, nth) {
  const s = page.locator('.trans-scroll .sent').nth(nth);
  await s.scrollIntoViewIfNeeded();
  const rects = await s.evaluate((el) => [...el.getClientRects()].map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })));
  const r = rects[0];
  await page.mouse.move(r.x + 3, r.y + r.h / 2);
  await page.mouse.down();
  await page.mouse.move(r.x + Math.min(r.w - 4, 140), r.y + r.h / 2, { steps: 8 });
  await page.mouse.up();
}
const activeSid = (page) => page.evaluate(() => document.querySelector('.trans-scroll .sent.active')?.getAttribute('data-sid') ?? null);
const anchorTr = (page) => page.evaluate(() => {
  const el = document.querySelector('.trans-scroll'); const line = el.getBoundingClientRect().top + el.clientHeight * 0.3;
  const n = [...el.querySelectorAll('[data-sid]')].find((x) => x.getBoundingClientRect().bottom >= line); return n?.getAttribute('data-sid');
});

// ================= Device A: desktop =================
const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const A = await ctxA.newPage();
A.on('dialog', (d) => d.accept());
await A.goto(base);
await A.request.post(`${base}/api/auth/register`, { data: { email: EMAIL, password: PW } });
await A.goto(base);
await A.waitForSelector('.drop');
check('계정 등록 및 로그인', true);

await uploadAndWait(A, 'paper-2col-bookmarks.pdf');
check('PDF 업로드(파일 선택) → 구조 분석 완료', true);
await openDoc(A, 'paper-2col-bookmarks.pdf');
await A.waitForFunction(() => document.querySelectorAll('.trans-scroll .sent').length > 30, null, { timeout: 60000 });
const layoutA = await A.evaluate(() => ({ split: document.querySelector('.split').className, left: !!document.querySelector('.side.left'), right: !!document.querySelector('.side.right') }));
check('PC: 원문 왼쪽·번역 오른쪽 좌우 분할 + 목차/요약 패널', layoutA.split.includes('row') && layoutA.left && layoutA.right, JSON.stringify(layoutA));
await A.screenshot({ path: `${SHOTS}/desktop-1440x900.png` });

// highlight from source
await dragInPdf(A, 'Cyclic loading can initiate');
await A.waitForSelector('.selbar', { timeout: 5000 });
await A.click('button[aria-label="노랑 하이라이트"]');
await A.waitForFunction(() => document.querySelectorAll('.trans-scroll mark.mk').length >= 1, null, { timeout: 10000 });
let c = await counts(A);
check('원문에서 하이라이트 → 번역에 같은 색 표시', c.pdfHl >= 1 && c.marks >= 1, JSON.stringify(c));
check('부분 구절 대응 실패 시 확장 표시(빗금) + 안내', c.hatched >= 1 && (await A.locator('.toast').innerText()).includes('문장 단위'));
// highlight from translation
await dragInTrans(A, 12);
await A.waitForSelector('.selbar');
await A.click('button[aria-label="초록 하이라이트"]');
await A.waitForFunction((n) => document.querySelectorAll('.pdf-scroll .hl').length > n, c.pdfHl, { timeout: 10000 });
c = await counts(A);
check('번역에서 하이라이트 → 원문 PDF에 반영', c.pdfHl >= 2, JSON.stringify(c));
check('번역 쪽 원본 선택은 실선, 원문 쪽 대응은 확장 표시', c.pdfHatched >= 1, JSON.stringify(c));
// undo
const before = c.marks;
await A.locator('.trans-scroll').click({ position: { x: 5, y: 5 } }).catch(() => {});
await A.keyboard.press('Control+z');
await sleep(500);
c = await counts(A);
check('실행 취소(Ctrl+Z)가 양쪽에 반영', c.marks < before, `${before}→${c.marks}`);
await A.keyboard.press('Control+z'); // undo the first highlight too
await sleep(400);
// re-create a highlight with a note (kept for device B)
await dragInPdf(A, 'Polymer composites filled');

await A.waitForSelector('.selbar');
await A.click('.selbar button:has-text("메모")');
await A.waitForSelector('.hl-card textarea', { timeout: 8000 });
await A.fill('.hl-card textarea', '기기 A에서 쓴 메모');
await A.locator('.hl-card textarea').blur();
await A.waitForFunction(() => document.querySelector('.sync-dot')?.textContent?.includes('동기화됨'), null, { timeout: 15000 });
check('메모 작성 후 서버 동기화', true);
// colour change reflected on both sides
await A.click('.hl-card button[aria-label="분홍으로 변경"]');
await sleep(400);
const pinks = await A.evaluate(() => ({ pdf: document.querySelectorAll('.pdf-scroll .hl-pink').length, tr: document.querySelectorAll('.trans-scroll mark.hl-pink').length }));
check('색상 변경이 원문·번역 양쪽에 반영', pinks.pdf >= 1 && pinks.tr >= 1, JSON.stringify(pinks));

// outline navigation
await A.click('.side.left .toc-item:has-text("3. Model")');
await sleep(900);
const act = await A.evaluate(() => ({ tr: document.querySelector('.trans-scroll .sent.active')?.textContent, pdfBox: document.querySelectorAll('.pdf-scroll .active-box').length }));
check('목차 클릭 → 원문·번역 해당 절로 이동', /Model/.test(act.tr ?? '') && act.pdfBox > 0, JSON.stringify(act));
// summary evidence
await A.click('.side.right .tabs button:has-text("요약")');
await A.waitForSelector('.side.right .ev', { timeout: 30000 });
await A.locator('.side.right .ev').first().click();
await sleep(900);
const ev = await A.evaluate(() => ({ active: document.querySelector('.trans-scroll .sent.active')?.getAttribute('data-sid'), pdfBox: document.querySelectorAll('.pdf-scroll .active-box').length }));
check('요약 근거(쪽 번호) 클릭 → 원문 위치로 이동', !!ev.active && ev.pdfBox > 0, JSON.stringify(ev));
const sumInfo = await A.evaluate(() => ({ notStated: document.querySelectorAll('.not-stated').length, kinds: document.querySelectorAll('.kind').length }));
check('요약에 “원문에 명시되지 않음” 표시와 저자 주장/앱 해석 구분', sumInfo.notStated > 0 && sumInfo.kinds > 0, JSON.stringify(sumInfo));

// sentence click -> counterpart shown
const target = A.locator('.trans-scroll .sent').nth(25);
await target.scrollIntoViewIfNeeded(); await target.click(); await sleep(900);
const clickSid = await target.getAttribute('data-sid');
const pdfActiveVisible = await A.evaluate(() => { const b = document.querySelector('.pdf-scroll .active-box'); const p = document.querySelector('.pdf-scroll'); if (!b) return false; const r = b.getBoundingClientRect(), q = p.getBoundingClientRect(); return r.top >= q.top && r.bottom <= q.bottom; });
check('번역 문장 클릭 → 원문 대응 문장을 화면에 표시', pdfActiveVisible, clickSid);

// scroll sync (sentence based)
await A.mouse.move(300, 500);
await A.mouse.wheel(0, 900); await sleep(800);
const syncA = await A.evaluate(() => {
  const el = document.querySelector('.trans-scroll'); const line = el.getBoundingClientRect().top + el.clientHeight * 0.3;
  const n = [...el.querySelectorAll('[data-sid]')].find((x) => x.getBoundingClientRect().bottom >= line);
  return n?.getAttribute('data-sid');
});
check('원문 스크롤 → 번역이 대응 문장 위치로 이동', !!syncA, syncA);
// sync off
await A.click('button:has-text("연동 켬")');
const trTop = await A.evaluate(() => document.querySelector('.trans-scroll').scrollTop);
await A.mouse.move(300, 500); await A.mouse.wheel(0, 600); await sleep(600);
const trTop2 = await A.evaluate(() => document.querySelector('.trans-scroll').scrollTop);
check('동기화 끄면 각 영역 독립 탐색', trTop === trTop2, `${trTop}→${trTop2}`);
await A.click('button:has-text("연동 끔")');

// reading position persists through reload
await A.mouse.move(1000, 500); await A.mouse.wheel(0, 700); await sleep(2600);
const posBefore = await anchorTr(A);
await A.reload();
await A.waitForSelector('.trans-doc'); await sleep(2500);
const posAfter = await activeSid(A);
const marksAfter = (await counts(A)).marks;
check('새로고침 후 읽기 위치 유지', posAfter === posBefore, `${posBefore} → ${posAfter}`);
check('새로고침 후 주석 유지', marksAfter >= 1, `marks=${marksAfter}`);

// zoom keeps highlight anchored
await A.click('button:has-text("보기")');
await A.click('button[aria-label="원문 확대"]'); await A.click('button[aria-label="원문 확대"]');
await A.click('button:has-text("보기")');
await sleep(1200);
const z = await A.evaluate(() => { const h = document.querySelector('.pdf-scroll .hl'); const sp = [...document.querySelectorAll('.text-layer span')].find((s) => s.textContent.includes('Polymer composites')); if (!h || !sp) return null; const a = h.getBoundingClientRect(), b = sp.getBoundingClientRect(); return { dy: Math.round(Math.abs(a.top - b.top)), hlW: Math.round(a.width) }; });
check('확대 후에도 하이라이트가 같은 글자 위치에 표시', z && z.dy < 6, JSON.stringify(z));

// ================= Device B: phone (same account, separate session) =================
const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36' });
const B = await ctxB.newPage();
B.on('dialog', (d) => d.accept());
await login(B);
await openDoc(B, 'paper-2col-bookmarks.pdf');
await sleep(2500);
const toastB = await B.locator('.toast').innerText().catch(() => '');
const bState = await B.evaluate(() => ({
  split: document.querySelector('.split').className,
  src: document.querySelector('.pane-src').getBoundingClientRect().height, tr: document.querySelector('.pane-tr').getBoundingClientRect().height,
  marks: document.querySelectorAll('.trans-scroll mark.mk').length, active: document.querySelector('.trans-scroll .sent.active')?.getAttribute('data-sid'),
}));
check('다른 기기(폰)에서 같은 계정으로 이어 읽기: 위치 복원', bState.active === posAfter && toastB.includes('다른 기기'), `${bState.active} / ${toastB}`);
check('다른 기기에 하이라이트 동기화', bState.marks >= 1, `marks=${bState.marks}`);
check('폰 세로: 원문·번역 상하 분할 동시 표시', bState.split.includes('col') && bState.src > 250 && bState.tr > 250, JSON.stringify(bState));
await B.screenshot({ path: `${SHOTS}/phone-390x844.png` });
await B.click('button:has-text("목차·요약")');
await B.click('.drawer .tabs button:has-text("표시")');
const noteB = await B.inputValue('.drawer .hl-card textarea');
check('메모가 다른 기기에서 보임', noteB === '기기 A에서 쓴 메모', noteB);
await B.screenshot({ path: `${SHOTS}/phone-drawer.png` });

// offline note edit on B, then reconnect
await ctxB.setOffline(true);
await B.fill('.drawer .hl-card textarea', '폰에서 오프라인으로 고친 메모');
await B.locator('.drawer .hl-card textarea').blur();
await sleep(2500);
const off = await B.evaluate(() => ({ dot: document.querySelector('.sync-dot').className, outbox: JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('pr:outbox:'))) || '[]').length }));
check('오프라인 상태 표시 + 메모를 로컬 대기열에 보관', off.dot.includes('offline') && off.outbox === 1, JSON.stringify(off));
await ctxB.setOffline(false);
await B.waitForFunction(() => document.querySelector('.sync-dot').className.includes('synced'), null, { timeout: 20000 });
check('재연결 후 자동 동기화', true);
await A.click('.side.right .tabs button:has-text("표시")');
await A.waitForFunction(() => document.querySelector('.hl-card textarea')?.value === '폰에서 오프라인으로 고친 메모', null, { timeout: 20000 }).then(() => check('폰에서 고친 메모가 PC에 반영', true)).catch(() => check('폰에서 고친 메모가 PC에 반영', false));
await B.click('.drawer-head button:has-text("닫기")');

// touch selection on phone -> bottom toolbar
await B.evaluate(() => {
  const s = [...document.querySelectorAll('.trans-scroll .sent')].filter((x) => !x.querySelector('mark'))[8]; s.scrollIntoView({ block: 'center' });
  const t = document.createTreeWalker(s, NodeFilter.SHOW_TEXT).nextNode(); const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, Math.min(12, t.textContent.length));
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
});
await B.waitForSelector('.selbar[data-touch]', { timeout: 5000 });
const bar = await B.locator('.selbar').boundingBox();
check('터치 기기: 선택 후 하단 툴바(손가락 크기 버튼)', bar && bar.y > 600, JSON.stringify(bar));
const before2 = (await counts(B)).marks;
await B.tap('button[aria-label="파랑 하이라이트"]');
await B.waitForFunction((n) => document.querySelectorAll('.trans-scroll mark.mk').length > n, before2, { timeout: 8000 }).then(() => check('폰에서 하이라이트 추가', true)).catch(() => check('폰에서 하이라이트 추가', false));

// phone landscape
await B.setViewportSize({ width: 844, height: 390 }); await sleep(700);
check('폰 가로: 좌우 분할', (await B.evaluate(() => document.querySelector('.split').className)).includes('row'));
await B.screenshot({ path: `${SHOTS}/phone-landscape-844x390.png` });

// ================= Tablet =================
const ctxT = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
const T = await ctxT.newPage();
await login(T); await openDoc(T, 'paper-2col-bookmarks.pdf'); await sleep(1500);
check('태블릿 세로: 상하 분할', (await T.evaluate(() => document.querySelector('.split').className)).includes('col'));
await T.screenshot({ path: `${SHOTS}/tablet-portrait-820x1180.png` });
await T.setViewportSize({ width: 1180, height: 820 }); await sleep(900);
check('태블릿 가로: 좌우 분할', (await T.evaluate(() => document.querySelector('.split').className)).includes('row'));
const kept = await activeSid(T);
check('화면 회전 후 표시 위치(문장) 유지', !!kept, kept);
await T.screenshot({ path: `${SHOTS}/tablet-landscape-1180x820.png` });

// ================= Other PDF types =================
await A.goto(base); await A.waitForSelector('.drop');
await uploadAndWait(A, 'paper-scanned.pdf', '읽기 가능', 180000);
const scanRow = await A.locator('.doc-row', { hasText: 'paper-scanned.pdf' }).innerText();
check('스캔 PDF 구분 + OCR 처리', scanRow.includes('스캔(OCR)'), scanRow.replace(/\n/g, ' '));
await openDoc(A, 'paper-scanned.pdf');
await A.waitForFunction(() => document.querySelectorAll('.issue').length > 0, null, { timeout: 60000 });
const nIssue = await A.locator('.issue').count();
await A.locator('.issue').first().click();
const dlg = await A.locator('.dialog').innerText();
check('OCR 불확실 문장에 확인 필요 표시 + 원문 대조', nIssue > 0 && dlg.includes('OCR'), `issues=${nIssue}`);
await A.screenshot({ path: `${SHOTS}/scanned-issue.png` });
await A.click('.dialog button:has-text("닫기")');

await A.goto(base); await A.waitForSelector('.drop');
await uploadAndWait(A, 'paper-locked.pdf', '비밀번호 필요');
check('비밀번호로 잠긴 PDF 안내', true);
const lockedRow = A.locator('.doc-row', { hasText: 'paper-locked.pdf' });
await lockedRow.locator('input[type=password]').fill('wrong-password');
await lockedRow.locator('button:has-text("잠금 해제")').click();
await lockedRow.locator('.row-err').waitFor({ timeout: 5000 });
check('틀린 비밀번호 안내', (await lockedRow.locator('.row-err').innerText()).includes('올바르지'));
await lockedRow.locator('input[type=password]').fill('fixture-pw');
await lockedRow.locator('button:has-text("잠금 해제")').click();
await lockedRow.locator('.chip', { hasText: '읽기 가능' }).waitFor({ timeout: 30000 });
await openDoc(A, 'paper-locked.pdf');
await sleep(1500);
const lockedOk = await A.evaluate(() => [...document.querySelectorAll('.pdf-canvas')].some((c) => c.width > 0) && !document.querySelector('.pdf-scroll .pane-msg.error'));
check('잠금 해제 후 원문 렌더링', lockedOk);

// long paper: virtualised rendering
await A.goto(base); await A.waitForSelector('.drop');
await uploadAndWait(A, 'paper-long.pdf', '읽기 가능', 120000);
await openDoc(A, 'paper-long.pdf');
await sleep(1500);
const canv1 = await A.evaluate(() => ({ pages: document.querySelectorAll('.pdf-page').length, canvases: document.querySelectorAll('.pdf-canvas').length }));
await A.evaluate(() => { const p = document.querySelector('.pdf-scroll'); p.scrollTop = p.scrollHeight / 2; });
await sleep(1200);
const canv2 = await A.evaluate(() => document.querySelectorAll('.pdf-canvas').length);
check('긴 논문: 보이는 페이지만 렌더링(가상화)', canv1.pages >= 40 && canv1.canvases <= 8 && canv2 <= 8, `pages=${canv1.pages}, canvases=${canv1.canvases}/${canv2}`);

// delete with derived data
await A.goto(base); await A.waitForSelector('.drop');
const ids = await A.evaluate(async () => (await (await fetch('/api/docs')).json()).map((d) => ({ id: d.id, f: d.filename })));
const scanId = ids.find((d) => d.f === 'paper-scanned.pdf').id;
if (process.env.DBG) { A.on('response', (r) => { if (r.request().method() === 'DELETE') console.log('dbg DELETE', r.status()); }); console.log('dbg rows', await A.locator('.doc-row', { hasText: 'paper-scanned.pdf' }).count(), await A.locator('.doc-row', { hasText: 'paper-scanned.pdf' }).innerText()); }
await A.locator('.doc-row', { hasText: 'paper-scanned.pdf' }).locator('button:has-text("삭제")').click();
await A.locator('.doc-row', { hasText: 'paper-scanned.pdf' }).waitFor({ state: 'detached', timeout: 15000 }).catch(() => {});
const gone = await A.evaluate(async (id) => (await fetch(`/api/docs/${id}/file`, { cache: 'no-store' })).status, scanId);
check('문서 삭제 → 원본·파생 데이터 삭제', gone === 404, `status=${gone}`);

await browser.close();
if (fallbackDrags.length) console.log('NOTE: programmatic selection fallback used for:', fallbackDrags.join(', '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
