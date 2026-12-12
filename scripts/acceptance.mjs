// 端到端验收：800×640、设备像素比 1、缓存关闭语义下的 Chromium。
// 两个空白会话：会话 A 暂缓零度东侧，会话 B 暂缓零度西侧（送达顺序颠倒），
// 每场按题设序列转向，记录各窗口的路线、签发状态、资料到达与出画时点，
// 并做请求上限、原子换线、150ms 就绪时限、逐像素参考比对与原线回看核对。
//
// 运行：先 npm run build，再 node scripts/acceptance.mjs（可 --url 指定已运行的预览）。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COLORS,
  H,
  W,
  compareBuffers,
  composeRoute,
  loadJson,
  rasterize,
  referenceLayers,
} from './reference.mjs';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-22/lib/node_modules/playwright');
}
const { chromium } = playwright;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test-results');
const PORT = 4173;
const BASE = `http://127.0.0.1:${PORT}/`;
const URL_ARG = process.argv.find((a) => a.startsWith('--url='));
const PREVIEW_URL = URL_ARG ? URL_ARG.slice(6) : BASE;
const READY_LIMIT_MS = 150;

const CENTRE_SEQUENCE = [120, 354, 180, 0]; // 从开场的 0 度依次转向

// 静态资料（与浏览器同源文件，用于在 Node 端构造参考帧）。
const track = await loadJson('track.json');
const bulletin = await loadJson('route-bulletin.json');
const west = await loadJson('route-west.json');
const east = await loadJson('route-east.json');
const side = await loadJson('route-side.json');
const PART = { west, east, side };
const ZERO_GROUP = bulletin.groups.find((g) => g.id === 'zero');
const SIDE_GROUP = bulletin.groups.find((g) => g.id === 'side');

function wrapDelta(dx) {
  return (((dx + 1440 + 720) % 1440) - 720);
}

function groupWindowsTouch(group, centre) {
  const origin = centre * 4;
  for (const [a, b] of group.windows) {
    for (let x = a; x <= b; x++) {
      const dx = wrapDelta(x - origin);
      if (dx >= -120 && dx < 120) return true;
    }
  }
  return false;
}

function bandBox(from, to, centre) {
  const origin = centre * 4;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, seen = false;
  for (let i = from - 1; i <= to - 1; i++) {
    const [wx, y] = track[i];
    const dx = wrapDelta(wx - origin);
    if (dx < -120 || dx >= 120) continue;
    seen = true;
    const x = 120 + dx;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return seen ? { x0, y0, x1, y1 } : null;
}

async function startPreview() {
  if (URL_ARG) return null;
  const child = spawn('npm', ['run', 'preview'], { cwd: ROOT, stdio: 'ignore', shell: true });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await fetch(BASE);
      if (res.ok) return child;
    } catch {}
  }
  child.kill();
  throw new Error('vite preview 启动超时');
}

function newPageTools(page) {
  // 直接读画布像素（dpr=1，画布即 240×120 原生像素）。
  const readPixels = () =>
    page.evaluate(() => {
      const c = document.querySelector('#sky');
      return Array.from(c.getContext('2d').getImageData(0, 0, 240, 120).data);
    });
  const waitFrames = (n = 2) =>
    page.evaluate(
      (n) =>
        new Promise((resolve) => {
          let left = n;
          const tick = () => (--left <= 0 ? resolve() : requestAnimationFrame(tick));
          requestAnimationFrame(tick);
        }),
      n,
    );
  const counts = () =>
    page.evaluate(() => {
      const el = document.querySelector('#fetch-counts');
      return Object.fromEntries(Object.entries(el.dataset).map(([k, v]) => [k, Number(v)]));
    });
  const groupState = (id) =>
    page.evaluate(
      (gid) => document.querySelector(`#group-table tr[data-row="${gid}"] td[data-state]`)?.dataset.state,
      id,
    );
  const partState = (id) =>
    page.evaluate(
      (pid) => document.querySelector(`#part-table tr[data-row="${pid}"] td[data-state]`)?.dataset.state,
      id,
    );
  const switchCentre = async (centre) => {
    const t0 = await page.evaluate(() => performance.now());
    await page.selectOption('#centre', String(centre));
    await waitFrames(2);
    const t1 = await page.evaluate(() => performance.now());
    return { centre, switchAt: t0, paintedAt: t1, elapsedMs: t1 - t0 };
  };
  return { readPixels, waitFrames, counts, groupState, partState, switchCentre };
}

// 依据当前会话状态构造参考帧并逐像素比对。
async function expectFrame(page, tools, scenario, label, extraBoxes = []) {
  const actual = Uint8ClampedArray.from(await tools.readPixels());
  const { centre, issued, pendingGroups, review, mode, hiddenRanges } = scenario;
  const issuedParts = issued.map((id) => PART[id]);
  const pendingStrokes = [];
  if (!review && mode === 'compare') {
    for (const g of pendingGroups) {
      if (!groupWindowsTouch(g, centre)) continue;
      for (const pid of g.parts) {
        const p = PART[pid];
        pendingStrokes.push(track.slice(p.from - 1, p.to));
      }
    }
  }
  const layers = referenceLayers({
    track,
    issuedParts,
    pendingStrokes,
    centre,
    review,
    mode,
    hiddenRanges: review ? [] : hiddenRanges,
  });
  const expected = rasterize(layers, centre);
  const result = compareBuffers(actual, expected, { allowExtraBoxes: extraBoxes });
  return { label, centre, ...result };
}

function countColor(buf, [r, g, b], half = null) {
  let n = 0;
  const xMin = half === 'left' ? 0 : half === 'right' ? W / 2 : 0;
  const xMax = half === 'left' ? W / 2 : half === 'right' ? W : W;
  for (let y = 0; y < H; y++) {
    for (let x = xMin; x < xMax; x++) {
      const i = (y * W + x) * 4;
      if (Math.abs(buf[i] - r) + Math.abs(buf[i + 1] - g) + Math.abs(buf[i + 2] - b) <= 30) n++;
    }
  }
  return n;
}

async function runSession(browser, heldSide, sessionName) {
  const context = await browser.newContext({
    viewport: { width: 800, height: 640 },
    deviceScaleFactor: 1,
  });
  // 每次请求都留痕：用于核对“同一资料整场最多成功取得一次”。
  const page = await context.newPage();
  const requestLog = [];
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith('/sky/')) requestLog.push({ t: Date.now(), file: u.pathname.replace('/sky/', '') });
  });
  const responses = [];
  page.on('response', (res) => {
    const u = new URL(res.url());
    if (u.pathname.startsWith('/sky/')) responses.push({ file: u.pathname.replace('/sky/', ''), status: res.status() });
  });

  const tools = newPageTools(page);
  const records = [];
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  await page.goto(PREVIEW_URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('main[data-ready="yes"]');
  let c = await tools.counts();
  check(c.track === 1, `原始轨迹成功取得次数应为 1，实际 ${c.track}`);

  // 0 度开场画面：完整原线。
  let scenario = {
    centre: 0,
    issued: [],
    pendingGroups: [],
    review: false,
    mode: 'compare',
    hiddenRanges: [],
  };
  let cmp = await expectFrame(page, tools, scenario, `${sessionName}/开场 0 度原线`);
  check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
  records.push({ stop: '开场', ...cmp, state: '原线', counts: { ...c} });

  // 发布勘误通告前先暂缓指定一侧。
  await page.check('#gate-' + heldSide);
  await page.click('#receive-bulletin');
  await page.waitForFunction(
    (held) => {
      const el = document.querySelector('#fetch-counts');
      return (
        Number(el.dataset.bulletin) === 1 &&
        Number(el.dataset.side) === 1 &&
        Number(el.dataset[held]) === 0 &&
        Number(el.dataset[held === 'east' ? 'west' : 'east']) === 1
      );
    },
    heldSide,
  );
  c = await tools.counts();
  check(await tools.groupState('side') === 'issued', 'side 组应在资料到达后单独签发');
  check(await tools.groupState('zero') === 'pending', 'zero 组在缺一侧期间必须保持 pending');
  check(await tools.partState(heldSide) === 'held', `${heldSide} 应为 held`);

  // 暂缓期间不应出现该资料的任何请求。
  check(
    !requestLog.some((r) => r.file === `route-${heldSide}.json`),
    `暂缓期间不应请求 route-${heldSide}.json`,
  );

  // side 资料不受暂缓影响，通告后即单独签发。
  scenario.issued = ['side'];
  scenario.pendingGroups = [ZERO_GROUP];

  // hold 模式专项：撤下受影响旧线，原处标明暂停讲解（在 0 度、未签发时）。
  await page.click('#mode-hold');
  await tools.waitFrames(2);
  scenario.mode = 'hold';
  scenario.hiddenRanges = ZERO_GROUP.parts.map((pid) => [PART[pid].from, PART[pid].to]);
  const holdBoxes = ZERO_GROUP.parts
    .map((pid) => bandBox(PART[pid].from, PART[pid].to, 0))
    .filter(Boolean)
    .map((b) => ({ ...b, y0: b.y0 - 1, y1: b.y1 + 1 }));
  cmp = await expectFrame(page, tools, scenario, `${sessionName}/hold 模式 0 度撤下旧线`, holdBoxes);
  check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
  {
    const buf = Uint8ClampedArray.from(await tools.readPixels());
    check(countColor(buf, COLORS.old) === 0, 'hold 模式不应残留橙色旧线');
    const badge = await page.locator('.badge-hold').first().textContent();
    check(badge === '暂停讲解', `暂停徽标文案应为「暂停讲解」，实际「${badge}」`);
    records.push({ stop: '0 度 hold', label: cmp.label, ok: cmp.ok, state: '暂停讲解', counts: { ...c } });
  }
  await page.click('#mode-compare');
  await tools.waitFrames(2);
  scenario.mode = 'compare';
  scenario.hiddenRanges = [];

  // 依次转向 120 → 354 → 180 → 0（下一次转向可先于画面出齐，这里逐站留痕）。
  for (const centre of CENTRE_SEQUENCE) {
    const timing = await tools.switchCentre(centre);
    scenario.centre = centre;
    const visiblePending = groupWindowsTouch(ZERO_GROUP, centre);
    const scn = {
      ...scenario,
      pendingGroups: visiblePending ? [ZERO_GROUP] : [],
    };
    cmp = await expectFrame(page, tools, scn, `${sessionName}/转向 ${centre} 度`);
    check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
    if (centre === 120) {
      const buf = Uint8ClampedArray.from(await tools.readPixels());
      check(countColor(buf, COLORS.new) > 0, '120 度应能看到已签发的 side 单独改线（青色）');
      check(await tools.groupState('side') === 'issued', '120 度 side 状态应为 issued');
    }
    if (centre === 180) {
      // 180 度不受任何勘误窗影响：必须与纯原线逐像素一致。
      const pure = rasterize([{ points: track, color: COLORS.current }], 180);
      const actual = Uint8ClampedArray.from(await tools.readPixels());
      const r = compareBuffers(actual, pure);
      check(r.ok, `180 度应照常讲解纯原线：${JSON.stringify(r.mismatches.slice(0, 3))}`);
    }
    records.push({
      stop: `${centre} 度`,
      label: cmp.label,
      ok: cmp.ok,
      state: centre === 120 ? 'side 已签发；zero 待签发' : visiblePending ? '原线+旧线核对；zero 待签发' : '原线照常讲解',
      groups: { zero: await tools.groupState('zero'), side: await tools.groupState('side') },
      parts: {
        west: await tools.partState('west'),
        east: await tools.partState('east'),
        side: await tools.partState('side'),
      },
      switchToPaintMs: Math.round(timing.elapsedMs * 10) / 10,
      counts: { ...(await tools.counts()) },
    });
  }

  // 未签发期间也可回看：回看必须如实显示「待签发」状态，且零请求、不改变签发。
  {
    const before = await tools.counts();
    const reqsBefore = requestLog.length;
    await page.check('#review-toggle');
    await tools.waitFrames(2);
    scenario.review = true;
    cmp = await expectFrame(page, tools, scenario, `${sessionName}/未签发时回看 0 度`);
    check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
    const badge = await page.locator('.badge-review').textContent();
    check(badge.includes('side') && badge.includes('待签发') && badge.includes('zero'),
      `未签发回看徽标须如实显示待签发状态：「${badge}」`);
    check(await tools.groupState('zero') === 'pending' && await tools.groupState('side') === 'issued',
      '回看不得改变 zero 待签发 / side 已签发');
    await page.uncheck('#review-toggle');
    await tools.waitFrames(2);
    scenario.review = false;
    check(requestLog.length === reqsBefore, '未签发回看期间不得产生任何 sky 请求');
    check(JSON.stringify(await tools.counts()) === JSON.stringify(before), '未签发回看前后请求计数必须不变');
    records.push({ stop: '未签发回看', label: cmp.label, ok: true, state: '回看只读，待签发状态如实可见', counts: before });
  }

  // 送达暂缓一侧：仍停在 0 度，检查两半在同一帧一起换上。
  const releaseAt = await page.evaluate(() => performance.now());
  await page.uncheck('#gate-' + heldSide);
  // 轮询直到出现新线颜色；该帧必须同时在左右两半都有新线像素。
  const firstNewFrame = await page.evaluate(
    ([newColor]) =>
      new Promise((resolve) => {
        const c = document.querySelector('#sky');
        const ctx = c.getContext('2d');
        const timer = setInterval(() => {
          const d = ctx.getImageData(0, 0, 240, 120).data;
          let left = 0, right = 0;
          for (let y = 0; y < 120; y++) {
            for (let x = 0; x < 240; x++) {
              const i = (y * 240 + x) * 4;
              const near =
                Math.abs(d[i] - newColor[0]) + Math.abs(d[i + 1] - newColor[1]) + Math.abs(d[i + 2] - newColor[2]) <= 30;
              if (near) (x < 120 ? left++ : right++);
            }
          }
          if (left + right > 0) {
            clearInterval(timer);
            resolve({ left, right, t: performance.now() });
          }
        }, 4);
      }),
    [COLORS.new],
  );
  check(firstNewFrame.left > 0 && firstNewFrame.right > 0,
    `零度换线首帧必须两半同时为新线，实际 left=${firstNewFrame.left} right=${firstNewFrame.right}`);
  await page.waitForFunction(() =>
    document.querySelector('#group-table tr[data-row="zero"] td[data-state]')?.dataset.state === 'issued');
  await tools.waitFrames(2);
  c = await tools.counts();
  check(c[heldSide] === 1, `放行后 ${heldSide} 成功取得应为 1，实际 ${c[heldSide]}`);
  check(c.track === 1 && c.bulletin === 1 && c.west === 1 && c.east === 1 && c.side === 1,
    `整场请求上限不符：${JSON.stringify(c)}`);

  scenario.issued = ['west', 'east', 'side'];
  scenario.pendingGroups = [];
  cmp = await expectFrame(page, tools, scenario, `${sessionName}/放行后 0 度两半新线`);
  check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
  records.push({
    stop: '0 度换线',
    label: cmp.label,
    ok: cmp.ok,
    state: 'zero、side 均已签发',
    atomic: { leftNewPixels: firstNewFrame.left, rightNewPixels: firstNewFrame.right },
    releaseToFirstNewMs: Math.round((firstNewFrame.t - releaseAt) * 10) / 10,
    counts: { ...c },
  });

  // 再去 354 度、回到 0 度：资料已齐，切换到正确画面须 ≤150ms。
  for (const centre of [354, 0]) {
    const timing = await tools.switchCentre(centre);
    scenario.centre = centre;
    cmp = await expectFrame(page, tools, scenario, `${sessionName}/换线后 ${centre} 度`);
    check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
    check(timing.elapsedMs <= READY_LIMIT_MS, `${centre} 度出画 ${timing.elapsedMs.toFixed(1)}ms 超过 150ms 上限`);
    records.push({
      stop: `换线后 ${centre} 度`,
      label: cmp.label,
      ok: cmp.ok,
      state: '当前已签发路线',
      switchToPaintMs: Math.round(timing.elapsedMs * 10) / 10,
      counts: { ...(await tools.counts()) },
    });
  }

  // 班后原线回看：只读完整原线，真实签发状态不被遮掉，且不产生任何请求。
  const countsBeforeReview = await tools.counts();
  const requestsBeforeReview = requestLog.length;
  await page.check('#review-toggle');
  await tools.waitFrames(2);
  scenario.review = true;
  cmp = await expectFrame(page, tools, scenario, `${sessionName}/原线回看 0 度`);
  check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
  {
    const buf = Uint8ClampedArray.from(await tools.readPixels());
    check(countColor(buf, COLORS.new) === 0, '回看画面不得出现新线颜色');
    const badge = await page.locator('.badge-review').textContent();
    check(badge.includes('zero') && badge.includes('side'), `回看徽标须显示真实签发状态：「${badge}」`);
    check(await tools.groupState('zero') === 'issued' && await tools.groupState('side') === 'issued',
      '回看不得改变已签发状态');
  }
  // 回看期间再走一个朝向，确认回看在任意窗都是完整原线。
  await tools.switchCentre(354);
  scenario.centre = 354;
  cmp = await expectFrame(page, tools, scenario, `${sessionName}/回看 354 度`);
  check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
  await page.selectOption('#centre', '0');
  await tools.waitFrames(2);
  scenario.centre = 0;
  await page.uncheck('#review-toggle');
  await tools.waitFrames(2);
  scenario.review = false;
  cmp = await expectFrame(page, tools, scenario, `${sessionName}/退出回看恢复当前路线`);
  check(cmp.ok, `${cmp.label} 像素不符：${JSON.stringify(cmp.mismatches.slice(0, 3))}`);
  check(await tools.groupState('zero') === 'issued', '退出回看后签发状态仍须保持');
  check(requestLog.length === requestsBeforeReview, '回看期间不得产生任何 sky 资料请求');
  const countsAfter = await tools.counts();
  check(JSON.stringify(countsAfter) === JSON.stringify(countsBeforeReview), '回看前后请求计数必须不变');
  records.push({ stop: '原线回看', label: '回看与恢复', ok: true, state: '只读核对，签发状态不变', counts: countsAfter });

  // 汇总请求证据：成功次数与【总请求次数】都必须恰为 1（重复传输同样计入）。
  const successFiles = responses.filter((r) => r.status === 200).map((r) => r.file);
  const tally = successFiles.reduce((acc, f) => ((acc[f] = (acc[f] || 0) + 1), acc), {});
  const tallyAll = requestLog.reduce((acc, r) => ((acc[r.file] = (acc[r.file] || 0) + 1), acc), {});
  for (const f of ['track.json', 'route-bulletin.json', 'route-west.json', 'route-east.json', 'route-side.json']) {
    check(tally[f] === 1, `${f} 成功响应应为 1 次，实际 ${tally[f] ?? 0}`);
    check(tallyAll[f] === 1, `${f} 总请求次数（含重复/失败）应为 1，实际 ${tallyAll[f] ?? 0}`);
  }

  // 时点证据：各资料到达与两组签发的 performance.now 时点。
  const timing = await page.evaluate(() => {
    const snap = window.__sky.store.getSnapshot();
    return {
      trackArrivedAt: snap.trackArrivedAt,
      bulletinArrivedAt: snap.bulletinArrivedAt,
      parts: Object.fromEntries(
        Object.values(snap.parts).map((p) => [p.id, { arrivedAt: p.arrivedAt, state: p.state }]),
      ),
      groups: Object.fromEntries(
        Object.values(snap.groups).map((g) => [g.id, { issuedAt: g.issuedAt, state: g.state }]),
      ),
    };
  });

  // 关键画面截图留证。
  const shot = async (name) => {
    await page.locator('#sky').screenshot({ path: join(OUT, `${sessionName}-${name}.png`) });
  };
  await page.selectOption('#centre', '0');
  await tools.waitFrames(2);
  await shot('current-0');
  await page.check('#review-toggle');
  await tools.waitFrames(2);
  await shot('review-0');
  await page.uncheck('#review-toggle');
  await tools.waitFrames(2);

  await context.close();
  return { sessionName, heldSide, records, failures, requestTally: tally, requestTallyAll: tallyAll, timing, requestLog };
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const preview = await startPreview();
const browser = await chromium.launch();
const summary = [];
try {
  for (const [name, held] of [['会话A-暂缓东侧', 'east'], ['会话B-暂缓西侧', 'west']]) {
    summary.push(await runSession(browser, held, name));
  }
} finally {
  await browser.close();
  preview?.kill();
}

const allFailures = summary.flatMap((s) => s.failures.map((f) => `[${s.sessionName}] ${f}`));
await writeFile(join(OUT, 'acceptance-report.json'), JSON.stringify(summary, null, 2), 'utf8');

const md = [];
md.push('# 路线换线验收报告');
md.push('');
md.push('环境：Playwright Chromium，上下文 800×640、deviceScaleFactor=1，对 vite preview 静态产物执行。');
md.push('');
for (const s of summary) {
  md.push(`## ${s.sessionName}（暂缓 ${s.heldSide} 侧）`);
  md.push('');
  md.push('| 窗口/步骤 | 实际路线与状态 | 出画(ms) | 像素核对 | 计数(track/bull/west/east/side) |');
  md.push('| --- | --- | --- | --- | --- |');
  for (const r of s.records) {
    const cc = r.counts;
    const cnt = cc ? `${cc.track}/${cc.bulletin}/${cc.west ?? '-'}/${cc.east ?? '-'}/${cc.side ?? '-'}` : '-';
    md.push(`| ${r.stop} | ${r.state} | ${r.switchToPaintMs ?? '—'} | ${r.ok === false ? '不符' : '通过'} | ${cnt} |`);
  }
  md.push('');
  md.push('请求成功计数：`' + JSON.stringify(s.requestTally) + '`');
  md.push('请求总数（含重复/失败）：`' + JSON.stringify(s.requestTallyAll) + '`');
  md.push('');
  md.push('资料到达/签发时点（performance.now，ms）：');
  md.push('');
  md.push('```json');
  md.push(JSON.stringify(s.timing, null, 2));
  md.push('```');
  md.push('');
  md.push(s.failures.length ? '失败项：\n' + s.failures.map((f) => '- ' + f).join('\n') : '失败项：无');
  md.push('');
}
await writeFile(join(OUT, 'acceptance-report.md'), md.join('\n'), 'utf8');

console.log(md.join('\n'));
if (allFailures.length) {
  console.error('\n验收失败：\n' + allFailures.map((f) => '- ' + f).join('\n'));
  process.exit(1);
}
console.log('\nACCEPTANCE OK');
