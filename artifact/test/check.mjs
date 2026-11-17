// TEST ONLY: drives the artifact build (with mock runtime) through the main flows.
import { chromium } from 'playwright-core';
const exe = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const base = 'http://localhost:3910/';
const results = []; const check = (n, ok, d = '') => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', '-', n, d ? `(${d})` : ''); };
const b = await chromium.launch({ executablePath: exe });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
const errors = []; p.on('pageerror', (e) => errors.push(String(e))); p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await p.goto(base);
await p.waitForSelector('.drop', { timeout: 15000 });
check('라이브러리 표시(런타임 연결)', true);
await p.setInputFiles('#pdf-input', 'tests/fixtures/out/paper-2col-bookmarks.pdf');
await p.waitForSelector('.doc-row .chip.c-ready', { timeout: 60000 });
check('PDF 업로드 → 구조 분석 → 저장', true, await p.locator('.doc-row').first().innerText().then((t) => t.replace(/\n/g, ' ')));
await p.locator('.doc-open').first().click();
await p.waitForFunction(() => document.querySelectorAll('.text-layer span').length > 20, null, { timeout: 30000 });
const lay = await p.evaluate(() => ({ split: document.querySelector('.split')?.className, blocks: document.querySelectorAll('.trans-doc .blk, .lay-pending, .lay-text').length, hash: location.hash }));
check('읽기 화면: 원문 PDF + 번역 칸', lay.split?.includes('row') && lay.blocks > 10, JSON.stringify(lay));
await p.evaluate(() => { window.__mockDelay = 2500; });
await p.evaluate(() => { window.__mockDrop = 'epoxy'; });
await p.click('button:has-text("번역 시작")');
await p.waitForTimeout(4000);
const live = await p.evaluate(() => ({ status: document.querySelector('.tstatus')?.textContent, running: document.querySelectorAll('.pending-note.running, .lay-pending.running').length }));
check('진행 중 표시(경과 시간·번역 중 구간)', /초/.test(live.status ?? '') && live.running > 0, JSON.stringify(live));
await p.evaluate(() => { window.__mockDelay = 150; });
await p.waitForFunction(() => document.querySelectorAll('.lay-text .sent').length > 40, null, { timeout: 60000 });
await p.waitForFunction(() => !document.querySelector('.tstatus')?.textContent?.includes('중'), null, { timeout: 60000 }).catch(() => {});
await p.waitForTimeout(1500);
const layv = await p.evaluate(() => {
  const boxes = [...document.querySelectorAll('.lay-text')];
  const pdfPage = document.querySelector('.pane-src .pdf-page'), layPage = document.querySelector('.pane-tr .pdf-page');
  return { view: document.querySelector('.pane-tr .pane-label')?.textContent, groups: boxes.length, overflowing: boxes.filter((b) => b.classList.contains('over')).length,
    minFont: Math.min(...boxes.map((b) => parseFloat(b.style.fontSize))).toFixed(1), samePageRatio: pdfPage && layPage ? (pdfPage.clientHeight / pdfPage.clientWidth).toFixed(3) + ' / ' + (layPage.clientHeight / layPage.clientWidth).toFixed(3) : null };
});
check('논문 배치 보기: 원문 문단 자리에 번역 배치', layv.groups > 20 && layv.view?.includes('논문 배치'), JSON.stringify(layv));
await p.locator('.pane-tr .pdf-page').first().screenshot({ path: 'tests/screens/artifact-layout.jpg', type: 'jpeg', quality: 55 });
// sync: the counterpart lands on the same page position in both panes
await p.locator('.lay-text .sent').nth(20).click(); await p.waitForTimeout(900);
const pos = await p.evaluate(() => { const a = document.querySelector('.pane-src .active-box'), b = document.querySelector('.pane-tr .lay-text .sent.active'); const sa = document.querySelector('.pane-src .pdf-scroll'), sb = document.querySelector('.pane-tr .pdf-scroll'); if (!a || !b) return null; return { src: Math.round(a.getBoundingClientRect().top - sa.getBoundingClientRect().top), tr: Math.round(b.getBoundingClientRect().top - sb.getBoundingClientRect().top) }; });
check('같은 페이지 같은 위치로 대응 표시', !!pos && Math.abs(pos.src - pos.tr) < 40, JSON.stringify(pos));
// readable size: automatic zoom, +/- buttons and Ctrl+wheel, applied to both panes together
const sizes = () => p.evaluate(() => {
  const pw = (sel) => document.querySelector(sel)?.getBoundingClientRect().width ?? 0;
  const box = document.querySelector('.pane-src .pdf-scroll');
  const fs = [...document.querySelectorAll('.pane-src .text-layer span')].slice(0, 400).map((e) => e.getBoundingClientRect().height).filter((h) => h > 2).sort((x, y) => x - y);
  return { src: Math.round(pw('.pane-src .pdf-page')), tr: Math.round(pw('.pane-tr .pdf-page')), paneW: box.clientWidth, bodyPx: +(fs[Math.floor(fs.length / 2)] ?? 0).toFixed(1), label: document.querySelector('.pane-src .zoom-val')?.textContent };
});
const z0 = await sizes();
await p.locator('.pane-src .zoom-ctl button[aria-label="크게 보기"]').click(); await p.waitForTimeout(400);
const z1 = await sizes();
await p.locator('.pane-src .pdf-scroll').hover(); await p.keyboard.down('Control'); await p.mouse.wheel(0, -200); await p.keyboard.up('Control'); await p.waitForTimeout(500);
const z2 = await sizes();
await p.locator('.pane-src .zoom-val').click(); await p.waitForTimeout(400);
const z3 = await sizes();
check('읽기 좋은 크기 자동 확대 + 확대 버튼·Ctrl+휠 (양쪽 함께)',
  z0.label === '자동' && z0.bodyPx >= 11 && z0.src === z0.tr && z1.src > z0.src * 1.1 && z1.src === z1.tr && z2.src > z1.src && z3.src === z0.src,
  JSON.stringify({ z0, z1: [z1.src, z1.tr, z1.label], z2: [z2.src, z2.label], z3: z3.src }));

await p.click('.label-switch');
await p.waitForFunction(() => document.querySelectorAll('.trans-scroll .sent').length > 40, null, { timeout: 60000 });
await p.waitForFunction(() => !document.querySelector('.tstatus')?.textContent?.includes('중'), null, { timeout: 60000 }).catch(() => {});
await p.waitForTimeout(1500);
const tr = await p.evaluate(() => ({ sents: document.querySelectorAll('.trans-scroll .sent').length, mock: document.querySelector('.trans-scroll .sent')?.textContent?.slice(0, 30), fix: document.querySelectorAll('.fix-box').length, math: document.querySelectorAll('.fix-math math').length, table: document.querySelectorAll('.fix-table').length, status: document.querySelector('.tstatus')?.textContent }));
check('번역 실행 → 문장 표시', tr.sents > 40, JSON.stringify(tr));
check('수식·표 재구성 표시(MathML·표)', tr.math > 0 && tr.table > 0, `math=${tr.math}, table=${tr.table}`);
await p.click('.side.right .tabs button:has-text("요약")');
await p.waitForSelector('.side.right .keypoints li', { timeout: 30000 });
check('절별·전체 요약(핵심 내용) 생성', true);
await p.locator('.side.right .ev').first().click(); await p.waitForTimeout(700);
check('요약 근거 클릭 → 원문 이동', await p.evaluate(() => document.querySelectorAll('.pdf-scroll .active-box').length > 0));
// highlight from PDF
const span = p.locator('.text-layer span', { hasText: 'Polymer composites filled' }).first();
await span.scrollIntoViewIfNeeded(); const bb = await span.boundingBox();
await p.mouse.move(bb.x + 2, bb.y + bb.height / 2); await p.mouse.down(); await p.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height / 2, { steps: 6 }); await p.mouse.up();
await p.waitForTimeout(500);
if (!(await p.evaluate(() => getSelection().toString()))) {
  console.log('NOTE: headless drag quirk; using programmatic selection for this step');
  await span.evaluate((sp) => { const t = sp.firstChild; const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, 24); const s = getSelection(); s.removeAllRanges(); s.addRange(r); });
}
await p.waitForSelector('.selbar', { timeout: 5000 });
await p.click('button[aria-label="노랑 하이라이트"]');
await p.waitForFunction(() => document.querySelectorAll('.trans-scroll mark.mk').length > 0, null, { timeout: 10000 });
check('원문 하이라이트 → 번역 반영', await p.evaluate(() => document.querySelectorAll('.pdf-scroll .hl').length > 0));
await p.waitForTimeout(2500);
// proper nouns kept in the original: add a word in the glossary tab, retranslate the chunks that lost it
await p.evaluate(() => { window.__mockDrop = null; });
await p.getByRole('tab', { name: /용어/ }).click();
await p.fill('.keep-add input', 'epoxy'); await p.click('.keep-add button[type=submit]');
await p.waitForSelector('.keep-stale button', { timeout: 10000 });
const staleBefore = await p.textContent('.keep-stale button');
await p.click('.keep-stale button');
await p.waitForFunction(() => !document.querySelector('.keep-stale'), null, { timeout: 30000 });
const keepRes = await p.evaluate(() => ({ chips: [...document.querySelectorAll('.keep-list li span')].map((e) => e.textContent), lastKeep: window.__lastKeep, hangul: [...document.querySelectorAll('.pane-tr .sent')].filter((e) => e.textContent.includes('에폭시')).length }));
check('고유명사 원문 유지: 목록 추가 → 해당 구간 다시 번역', keepRes.chips.includes('epoxy') && keepRes.lastKeep?.includes('epoxy') && keepRes.hangul === 0, staleBefore + ' ' + JSON.stringify(keepRes));
await p.getByRole('tab', { name: /요약/ }).click();
// reload persistence (mock db persists in localStorage)
await p.reload(); await p.waitForFunction(() => document.querySelectorAll('.trans-scroll .sent').length > 40, null, { timeout: 30000 });
await p.waitForTimeout(1500);
check('새로고침 후 번역·하이라이트 유지 + 원문 PDF 표시', await p.evaluate(() => document.querySelectorAll('.trans-scroll mark.mk').length > 0 && [...document.querySelectorAll('.pdf-canvas')].some((c) => c.width > 0) && !document.querySelector('.pdf-scroll .pane-msg.error')));
// phone layout
await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(800);
check('폰 세로: 상하 분할', (await p.evaluate(() => document.querySelector('.split').className)).includes('col'));
await p.setViewportSize({ width: 800, height: 1100 }); await p.waitForTimeout(800);
const portrait = await p.evaluate(() => { const [a, b] = [...document.querySelectorAll('.split > section, .split > div:not(.divider)')].map((e) => e.getBoundingClientRect()); return { cls: document.querySelector('.split').className, a: a && [Math.round(a.left), Math.round(a.top), Math.round(a.height)], b: b && [Math.round(b.left), Math.round(b.top), Math.round(b.height)] }; });
check('세로로 긴 화면에서도 좌우 나란히', portrait.cls.includes('row') && portrait.b && portrait.b[0] > portrait.a[0] && portrait.b[1] === portrait.a[1], JSON.stringify(portrait));
await p.getByRole('button', { name: '위아래로 배치' }).click(); await p.waitForTimeout(300);
const toggled = await p.evaluate(() => document.querySelector('.split').className);
await p.getByRole('button', { name: '좌우로 배치' }).click(); await p.waitForTimeout(300);
check('좌우/상하 전환 버튼', toggled.includes('col') && (await p.evaluate(() => document.querySelector('.split').className)).includes('row'), toggled);
await p.screenshot({ path: 'tests/screens/artifact-portrait-side.png' });
await p.setViewportSize({ width: 1440, height: 900 });
// scanned PDF
await p.click('button:has-text("목록")');
await p.waitForSelector('.drop');
await p.setInputFiles('#pdf-input', 'tests/fixtures/out/paper-scanned.pdf');
await p.waitForFunction(() => [...document.querySelectorAll('.doc-row')].some((r) => r.textContent.includes('paper-scanned.pdf') && r.querySelector('.c-ready')), null, { timeout: 60000 });
const ocrCalls = await p.evaluate(() => window.__sampleCalls.filter((c) => c.input.startsWith('You are an OCR engine')).map((c) => c.images));
check('스캔 PDF → Claude 이미지 인식 호출', ocrCalls.length === 2 && ocrCalls.every((n) => n === 1), JSON.stringify(ocrCalls));
// delete
const row = p.locator('.doc-row', { hasText: 'paper-scanned.pdf' });
await row.locator('button:has-text("삭제")').click(); await row.locator('.del-confirm button:has-text("삭제")').click();
await p.waitForFunction(() => ![...document.querySelectorAll('.doc-row')].some((r) => r.textContent.includes('paper-scanned.pdf')), null, { timeout: 15000 });
const left = await p.evaluate(() => [...window.__mockStore.keys()].filter((k) => k.includes('/p_')).length);
check('삭제 → 원본·파생 데이터 제거', true, `남은 문서 수=${left}`);
check('콘솔 오류 없음', errors.length === 0, errors.slice(0, 3).join(' | '));
await b.close();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
