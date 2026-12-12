// 验收参考实现（Node 端，无浏览器依赖）：
//  - 按 1 基序号把改线拼进原线，与 src/engine.ts 的 composeRoute 同语义；
//  - 用与画布一致的 +0.5 像素中心、轴对齐 1px 线段、三周期（-1440/0/+1440）规则，
//    光栅化出 240×120 RGBA 参考帧，供与浏览器画布逐像素比对。
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SKY = join(ROOT, 'public', 'sky');

export const W = 240;
export const H = 120;
export const WORLD = 1440;
export const BG = [11, 19, 40]; // #0b1328
export const COLORS = {
  current: [225, 237, 254], // #e1edfe
  new: [100, 229, 224], // #64e5e0
  old: [248, 182, 64], // #f8b640
};

export async function loadJson(name) {
  return JSON.parse(await readFile(join(SKY, name), 'utf8'));
}

// parts: [{from,to,points}]，闭区间 1 基；与引擎相同的单趟扫描拼接。
export function composeRoute(track, parts) {
  const ordered = [...parts].sort((a, b) => a.from - b.from);
  const out = [];
  let cursor = 0;
  for (const part of ordered) {
    out.push(...track.slice(cursor, part.from - 1));
    for (const p of part.points) out.push([p[0], p[1]]);
    cursor = part.to;
  }
  out.push(...track.slice(cursor));
  return out;
}

function wrap(dx) {
  return ((dx + WORLD + WORLD / 2) % WORLD) - WORLD / 2;
}

// 把一条轴对齐 1px 线段画进缓冲区（整数像素中心规则，越界截断）。
function strokeSegment(buf, x0, y0, x1, y1, color) {
  if (y0 === y1) {
    const y = y0;
    if (y < 0 || y >= H) return;
    const lo = Math.min(x0, x1);
    const hi = Math.max(x0, x1);
    for (let x = lo; x < hi; x++) {
      if (x < 0 || x >= W) continue;
      put(buf, x, y, color);
    }
  } else if (x0 === x1) {
    const x = x0;
    if (x < 0 || x >= W) return;
    const lo = Math.min(y0, y1);
    const hi = Math.max(y0, y1);
    for (let y = lo; y < hi; y++) {
      if (y < 0 || y >= H) continue;
      put(buf, x, y, color);
    }
  }
}

function put(buf, x, y, [r, g, b]) {
  const i = (y * W + x) * 4;
  buf[i] = r;
  buf[i + 1] = g;
  buf[i + 2] = b;
  buf[i + 3] = 255;
}

// layers: [{points, color}]，按数组顺序叠加（后者覆盖前者）。
// 与 src/render.ts 的三周期 moveTo/lineTo 完全同构：每份折线画 -1440/0/+1440 三个副本，
// 越出 240 列画布的像素直接裁掉，不存在跨屏连线。
export function rasterize(layers, centre) {
  const buf = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    buf[i * 4] = BG[0];
    buf[i * 4 + 1] = BG[1];
    buf[i * 4 + 2] = BG[2];
    buf[i * 4 + 3] = 255;
  }
  const shift = W / 2 - centre * 4;
  for (const layer of layers) {
    const pts = layer.points;
    for (const turn of [-WORLD, 0, WORLD]) {
      for (let i = 1; i < pts.length; i++) {
        const [wx0, wy0] = pts[i - 1];
        const [wx1, wy1] = pts[i];
        const sx0 = wx0 + turn + shift;
        const sx1 = wx1 + turn + shift;
        strokeSegment(buf, Math.round(sx0), wy0, Math.round(sx1), wy1, layer.color);
      }
    }
  }
  return buf;
}

// 与界面 hold 模式相同的拆段：把落在隐藏闭区间内的原线点撤下，两侧拆成独立笔段。
export function splitHidden(pointsWithIndex, hiddenRanges) {
  const runs = [];
  let run = [];
  const inHidden = (idx) => hiddenRanges.some(([a, b]) => idx >= a && idx <= b);
  for (const [idx, p] of pointsWithIndex) {
    if (inHidden(idx)) {
      if (run.length) runs.push(run);
      run = [];
    } else {
      run.push(p);
    }
  }
  if (run.length) runs.push(run);
  return runs;
}

// 色系族判定：浏览器 1px 线带抗锯齿，转角/边缘像素是向底色（或下层笔迹）的混合，
// RGB 距离会偏大，但色相方向不变。附件约定“抗锯齿产生的转角浅色仍属笔迹”。
function familyOf(r, g, b) {
  if (r - b > 45) return 'old'; // 橙
  if (g - r > 35 && b > r) return 'new'; // 青
  return 'current'; // 近中性的浅蓝白（含其 AA 浅色）
}

function rgbDist(a, b, i) {
  return Math.abs(a[i] - b[0]) + Math.abs(a[i + 1] - b[1]) + Math.abs(a[i + 2] - b[2]);
}

const FAMILY_COLOR = { current: COLORS.current, new: COLORS.new, old: COLORS.old };

// 逐像素比对（掩膜 + 色系族 + 1px AA 溢出）：
//  - 期望笔迹处：实际必须非底色且同色系（缺笔/错色都会被抓出）；
//  - 期望空白处：实际必须接近底色，或落在期望笔迹 1px 邻域内且色系相符（AA 溢出）；
//  - allowExtraBoxes 内允许 hold 虚线框等参考帧未建模的笔迹。
export function compareBuffers(actual, expected, opts = {}) {
  const allowExtraBoxes = opts.allowExtraBoxes ?? [];
  const expectedFamily = new Int8Array(W * H).fill(-1); // -1 空白，0/1/2 色系
  const famIndex = { current: 0, new: 1, old: 2 };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (expected[i] === BG[0] && expected[i + 1] === BG[1] && expected[i + 2] === BG[2]) continue;
      const fam = familyOf(expected[i], expected[i + 1], expected[i + 2]);
      expectedFamily[y * W + x] = famIndex[fam];
    }
  }
  const inDilatedMask = (x, y, fam) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        if (expectedFamily[ny * W + nx] === fam) return true;
      }
    }
    return false;
  };
  const mismatches = [];
  let inkPixels = 0;
  let matched = 0;
  const famNames = ['current', 'new', 'old'];
  const actualFamily = new Int8Array(W * H).fill(-1);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      actualFamily[y * W + x] =
        rgbDist(actual, BG, i) <= 40 ? -1 : famIndex[familyOf(actual[i], actual[i + 1], actual[i + 2])];
    }
  }
  const neighborHasFamily = (x, y, fam) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        if (actualFamily[ny * W + nx] === fam) return true;
      }
    }
    return false;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const ef = expectedFamily[y * W + x];
      const dBg = rgbDist(actual, BG, i);
      if (ef >= 0) {
        inkPixels++;
        const fam = famIndex[familyOf(actual[i], actual[i + 1], actual[i + 2])];
        // 同色系，或半像素竖线/转角 AA 把覆盖分到邻列：邻域内存在同色系笔迹即算同一笔。
        if (dBg > 40 && (fam === ef || neighborHasFamily(x, y, ef))) matched++;
        else mismatches.push({ x, y, kind: 'ink', actual: [actual[i], actual[i + 1], actual[i + 2]], expected: famNames[ef] });
      } else if (dBg > 45) {
        const fam = famIndex[familyOf(actual[i], actual[i + 1], actual[i + 2])];
        const insideExtra = allowExtraBoxes.some(
          (b) => x >= b.x0 - 1 && x <= b.x1 + 1 && y >= b.y0 - 1 && y <= b.y1 + 1,
        );
        if (!insideExtra && !inDilatedMask(x, y, fam)) {
          mismatches.push({ x, y, kind: 'extra', actual: [actual[i], actual[i + 1], actual[i + 2]] });
        }
      }
    }
  }
  return {
    ok: mismatches.length === 0,
    mismatches: mismatches.slice(0, 12),
    inkPixels,
    matchedRatio: inkPixels ? matched / inkPixels : 1,
  };
}

// 构造某状态下的参考图层（与 main.tsx 的绘制顺序一致）。
// ctx: {track, issuedParts: RoutePart[], pendingGroups: [{strokes:Point[]}], centre, review, mode, hiddenRanges}
export function referenceLayers(ctx) {
  if (ctx.review) {
    return [{ points: ctx.track, color: COLORS.current }];
  }
  const layers = [];
  if (ctx.issuedParts.length === 0 && ctx.hiddenRanges.length === 0) {
    layers.push({ points: ctx.track, color: COLORS.current });
  } else {
    // 复刻 buildSegments + hold 拆段
    const ordered = [...ctx.issuedParts].sort((a, b) => a.from - b.from);
    let cursor = 0;
    const originalPieces = [];
    const newPieces = [];
    for (const part of ordered) {
      originalPieces.push(ctx.track.slice(cursor, part.from - 1).map((p, k) => [cursor + 1 + k, p]));
      newPieces.push(part.points);
      cursor = part.to;
    }
    originalPieces.push(ctx.track.slice(cursor).map((p, k) => [cursor + 1 + k, p]));
    for (const piece of originalPieces) {
      if (!piece.length) continue;
      if (ctx.hiddenRanges.length) {
        for (const run of splitHidden(piece, ctx.hiddenRanges)) {
          layers.push({ points: run, color: COLORS.current });
        }
      } else {
        layers.push({ points: piece.map(([, p]) => p), color: COLORS.current });
      }
    }
    for (const pts of newPieces) layers.push({ points: pts, color: COLORS.new });
  }
  if (ctx.mode === 'compare') {
    for (const stroke of ctx.pendingStrokes) layers.push({ points: stroke, color: COLORS.old });
  }
  return layers;
}
