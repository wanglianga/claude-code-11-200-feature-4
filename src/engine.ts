// 路线勘误引擎：资料类型、按原路线首尾点序号拼接改线、受影响窗口判定。
import { colsPerDegree, width, world, wrapDelta, type Point } from './geometry';

// 一份改线资料：from/to 是原路线点的【1 基、含首尾】序号，points 替换该闭区间。
export type RoutePart = {
  from: number;
  to: number;
  points: Point[];
};

export type BulletinGroup = {
  id: string;
  parts: string[];
  // 该组在经度环上覆盖的世界列闭区间（零度组为跨缝两段）。
  windows: [number, number][];
};

export type Bulletin = {
  revision: string;
  groups: BulletinGroup[];
  parts: Record<string, string>; // partId -> sky 下的资料文件名
};

// 拼接前的区间合法性检查。
function validateRange(track: Point[], part: RoutePart): string[] {
  const errors: string[] = [];
  if (part.from < 1 || part.to > track.length || part.from > part.to) {
    errors.push(`改线序号区间 ${part.from}..${part.to} 超出原线 1..${track.length}`);
  }
  if (!part.points.length) errors.push(`改线 ${part.from}..${part.to} 没有笔迹点`);
  return errors;
}

// 单段改线校验（适用于不跨零度接缝的独立组，如 120 度 side）：两端都须接回原线。
export function validatePart(track: Point[], part: RoutePart): string[] {
  const errors = validateRange(track, part);
  if (errors.length) return errors;
  const start = track[part.from - 1];
  const end = track[part.to - 1];
  const first = part.points[0];
  const last = part.points[part.points.length - 1];
  if (first[0] !== start[0] || first[1] !== start[1]) {
    errors.push(`改线起点 ${first} 未接回原线第 ${part.from} 点 ${start}`);
  }
  if (last[0] !== end[0] || last[1] !== end[1]) {
    errors.push(`改线终点 ${last} 未接回原线第 ${part.to} 点 ${end}`);
  }
  return errors;
}

type GroupLike = { id: string; parts: string[] } | { id: string; partIds: string[] };

const groupParts = (g: GroupLike): string[] => ('parts' in g ? g.parts : g.partIds);

// 组级校验：跨零度接缝的两半，其接缝端（x 为 0/1440）彼此接回（同位置、同高度），
// 其余外端各自接回原线；独立组两端都接回原线。
export function validateGroup(
  track: Point[],
  group: GroupLike,
  payloads: Record<string, RoutePart>,
): string[] {
  const errors: string[] = [];
  const seamEndpoints: { part: string; end: string; point: Point }[] = [];
  for (const pid of groupParts(group)) {
    const part = payloads[pid];
    if (!part) {
      errors.push(`${pid} 资料缺失，无法校验`);
      continue;
    }
    errors.push(...validateRange(track, part).map((m) => `[${pid}] ${m}`));
    if (validateRange(track, part).length) continue;
    const first = part.points[0];
    const last = part.points[part.points.length - 1];
    const startTrack = track[part.from - 1];
    const endTrack = track[part.to - 1];
    if (first[0] === 0 || first[0] === world) {
      seamEndpoints.push({ part: pid, end: '首', point: first });
    } else if (first[0] !== startTrack[0] || first[1] !== startTrack[1]) {
      errors.push(`[${pid}] 改线起点 ${first} 未接回原线第 ${part.from} 点 ${startTrack}`);
    }
    if (last[0] === 0 || last[0] === world) {
      seamEndpoints.push({ part: pid, end: '尾', point: last });
    } else if (last[0] !== endTrack[0] || last[1] !== endTrack[1]) {
      errors.push(`[${pid}] 改线终点 ${last} 未接回原线第 ${part.to} 点 ${endTrack}`);
    }
  }
  if (seamEndpoints.length) {
    const heights = new Set(seamEndpoints.map((e) => e.point[1]));
    const columns = new Set(seamEndpoints.map((e) => e.point[0] % world));
    if (heights.size !== 1 || columns.size !== 1 || !columns.has(0)) {
      errors.push(
        `[${group.id}] 零度接缝端必须在 0/1440 同高度相接，实际：` +
          seamEndpoints.map((e) => `${e.part}${e.end}端 ${e.point}`).join('，'),
      );
    }
  }
  return errors;
}

// 一次性把多段改线拼进原线。各区间互不相交，按起点序号顺序单趟扫描，
// 未落在任何区间内的原笔迹原样保留。
export function composeRoute(track: Point[], parts: RoutePart[]): Point[] {
  const ordered = [...parts].sort((a, b) => a.from - b.from);
  const out: Point[] = [];
  let cursor = 0; // 原线的 0 基复制游标
  for (const part of ordered) {
    const start = part.from - 1;
    const exclusiveEnd = part.to; // to 为 1 基含端点，切片右界正好等于它
    out.push(...track.slice(cursor, start));
    for (const p of part.points) out.push([p[0], p[1]]);
    cursor = exclusiveEnd;
  }
  out.push(...track.slice(cursor));
  return out;
}

// 某组的经度窗是否与 centre 度朝向的横向窗（半宽 30 度）有交集。
export function groupTouchesWindow(
  group: { windows: [number, number][] },
  centre: number,
): boolean {
  const origin = centre * colsPerDegree;
  const half = width / 2;
  for (const [a, b] of group.windows) {
    for (let x = a; x <= b; x++) {
      const dx = wrapDelta(x - origin);
      if (dx >= -half && dx < half) return true;
    }
  }
  return false;
}

// 通告经度窗 -> 落在窗内的原线点（1 基序号闭区间列表）。
// 资料暂缓时 payload 的 from/to 尚不可知，但经度窗与 track 都已在手，
// 用世界列落窗推导出的序号区间与改线资料的 from/to 完全一致（已随数据核对）。
export function indexRangesForWindows(
  track: Point[],
  windows: [number, number][],
): [number, number][] {
  return windows.map(([a, b]) => {
    let from = -1;
    let to = -1;
    for (let i = 0; i < track.length; i++) {
      const x = track[i][0];
      if (x >= a && x <= b) {
        if (from < 0) from = i + 1;
        to = i + 1;
      }
    }
    return [from, to] as [number, number];
  });
}

// 一段原线区间（1 基含端点）投影到当前窗内的画布包围盒（原生像素）；
// 完全不可见时返回 null。供“暂停讲解”原位标记使用。
export function originalBandBox(
  track: Point[],
  from: number,
  to: number,
  centre: number,
): { x0: number; y0: number; x1: number; y1: number } | null {
  const origin = centre * colsPerDegree;
  const half = width / 2;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = from - 1; i <= to - 1; i++) {
    const [wx, y] = track[i];
    const dx = wrapDelta(wx - origin);
    if (dx < -half || dx >= half) continue;
    const x = half + dx;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  if (x0 === Infinity) return null;
  return { x0, y0, x1, y1 };
}
