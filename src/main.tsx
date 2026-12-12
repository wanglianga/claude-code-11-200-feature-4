import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { height, inkCurrent, inkHold, inkNew, inkOld, width, type Point } from './geometry';
import { groupTouchesWindow, indexRangesForWindows, originalBandBox } from './engine';
import { clearSky, drawHoldBox, drawRoute } from './render';
import { RouteStore, type GroupInfo, type OldLineMode, type RouteSegment } from './store';
import './style.css';

const CENTRES = [0, 120, 354, 180];
const PART_LABEL: Record<string, string> = { west: '零度西侧', east: '零度东侧', side: '120 度侧线' };

// 自动化/复核用的全局观察口（只读，不参与业务逻辑）。
declare global {
  interface Window {
    __sky?: { store: RouteStore; records: PaintRecord[] };
  }
}

type PaintRecord = {
  t: number;
  centre: number;
  review: boolean;
  mode: OldLineMode;
  drawMs: number;
  groups: Record<string, string>;
};

const store = new RouteStore(import.meta.env.BASE_URL + 'sky/');
const paintRecords: PaintRecord[] = [];
if (typeof window !== 'undefined') window.__sky = { store, records: paintRecords };

function App() {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [centre, setCentre] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const track = store.getTrack();

  // 开场即取得原始整圈路线（整场只成功取得一次）。
  useEffect(() => {
    store.loadTrack();
  }, []);

  // 朝向切换只读本页缓存、不重新请求资料；允许下一次转向先于当前画面出齐。
  const changeCentre = useCallback((next: number) => {
    setCentre(next);
  }, []);

  const groups = Object.values(snap.groups);

  // 当前朝向窗内、且尚未签发的勘误组。
  const pendingVisible = useMemo(
    () => groups.filter((g) => g.state === 'pending' && groupTouchesWindow(g, centre)),
    [groups, centre],
  );

  // hold 模式下需要从屏上撤下的原线序号区间（来自窗内未签发组的通告经度窗）。
  // 不依赖尚未到达的改线 payload：经度窗落出的原线序号与 payload 的 from/to 等价。
  const hiddenRanges = useMemo(() => {
    if (snap.oldLineMode !== 'hold') return [];
    return pendingVisible.flatMap((g) =>
      indexRangesForWindows(track ?? [], g.windows),
    );
  }, [snap.oldLineMode, pendingVisible, track]);

  const inHidden = (idx: number) => hiddenRanges.some(([a, b]) => idx >= a && idx <= b);

  // 展示分段：hold 模式把未签发组对应的原线点整段撤下，其余笔迹原样显示。
  // 被撤区间两侧的笔迹拆成独立笔段，避免折线跨过缺口拉出连线。
  const segments = useMemo<RouteSegment[]>(() => {
    const base = store.buildSegments();
    if (hiddenRanges.length === 0) return base;
    const out: RouteSegment[] = [];
    for (const seg of base) {
      if (seg.kind !== 'original') {
        out.push(seg);
        continue;
      }
      let run: Point[] = [];
      let runFrom = seg.fromIdx;
      const flush = (toIdx: number) => {
        if (run.length) {
          out.push({ partId: null, points: run, kind: 'original', fromIdx: runFrom, toIdx });
          run = [];
        }
      };
      for (let i = 0; i < seg.points.length; i++) {
        const originalIndex = seg.fromIdx + i;
        if (inHidden(originalIndex)) {
          flush(originalIndex - 1);
          runFrom = originalIndex + 1;
        } else {
          if (!run.length) runFrom = originalIndex;
          run.push(seg.points[i]);
        }
      }
      flush(seg.fromIdx + seg.points.length - 1);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hiddenRanges]);

  const reviewPoints: Point[] | null = snap.review && track ? track : null;
  const issuedGroups = groups.filter((g) => g.state === 'issued');

  // 每次状态变化后重绘画布，并记录出画时点。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !track) return;
    const ctx = canvas.getContext('2d')!;
    const t0 = performance.now();
    clearSky(ctx);
    if (reviewPoints) {
      // 原线回看：只读的完整原线。
      drawRoute(ctx, reviewPoints, centre, inkCurrent);
    } else {
      for (const seg of segments) {
        if (seg.points.length > 0) {
          drawRoute(ctx, seg.points, centre, seg.kind === 'new' ? inkNew : inkCurrent);
        }
      }
      if (snap.oldLineMode === 'compare') {
        // 未签发组的受影响旧线可留屏，但必须带明显标识（橙色 + 徽标）。
        for (const g of pendingVisible) {
          for (const stroke of store.originalGroupStrokes(g)) {
            if (stroke.length) drawRoute(ctx, stroke, centre, inkOld);
          }
        }
      } else {
        // hold 模式：在撤下位置画虚线框标明暂停讲解（区间由通告经度窗推导）。
        for (const g of pendingVisible) {
          for (const [from, to] of indexRangesForWindows(track, g.windows)) {
            const box = originalBandBox(track, from, to, centre);
            if (box) drawHoldBox(ctx, box, inkHold);
          }
        }
      }
    }
    const t1 = performance.now();
    paintRecords.push({
      t: t1,
      centre,
      review: snap.review,
      mode: snap.oldLineMode,
      drawMs: t1 - t0,
      groups: Object.fromEntries(groups.map((g) => [g.id, g.state])),
    });
    if (paintRecords.length > 200) paintRecords.shift();
  }, [track, segments, centre, snap.review, snap.oldLineMode, pendingVisible, groups, snap.parts, reviewPoints]);

  // HTML 徽标：跟随被撤下/留屏旧线的原窗位（按通告经度窗定位，不依赖未到 payload）。
  // 原线回看是只读完整原线，不叠加旧线/暂停徽标，只保留回看状态徽标。
  const markers = snap.review
    ? []
    : pendingVisible.flatMap((g) =>
        indexRangesForWindows(track ?? [], g.windows).flatMap(([from, to], k) => {
          if (!track) return [];
          const box = originalBandBox(track, from, to, centre);
          if (!box) return [];
          return [
            {
              key: g.id + ':' + k,
              left: Math.max(2, Math.min(box.x0 * 2, 480 - 132)),
              top: Math.max(2, box.y0 * 2 - 18),
              label: snap.oldLineMode === 'compare' ? '旧线，仅供核对' : '暂停讲解',
              hold: snap.oldLineMode === 'hold',
            },
          ];
        }),
      );

  const successOf = (file: string) =>
    Object.values(snap.parts).find((p) => p.file === file)?.successes ?? 0;

  return (
    <main data-ready={snap.ready ? 'yes' : 'no'} data-centre={centre} data-review={snap.review ? '1' : '0'}>
      <h1>环形导览路线换线入口</h1>

      <nav aria-label="放映控制">
        <label>
          朝向
          <select id="centre" value={centre} onChange={(e) => changeCentre(Number(e.target.value))}>
            {CENTRES.map((n) => (
              <option key={n} value={n}>
                {n} 度
              </option>
            ))}
          </select>
        </label>
        <button
          id="receive-bulletin"
          disabled={!snap.ready || snap.bulletinReceived}
          onClick={() => store.receiveBulletin()}
        >
          {snap.bulletinReceived ? '勘误通告已接收' : '接收勘误通告'}
        </button>
        <label>
          <input
            type="checkbox"
            id="review-toggle"
            checked={snap.review}
            onChange={(e) => (e.target.checked ? store.enterReview() : store.exitReview())}
          />
          班后原线回看（只读）
        </label>
      </nav>

      <section className="gates" aria-label="资料送达闸门">
        <span>送达闸门：</span>
        {['west', 'east', 'side'].map((pid) => (
          <label key={pid}>
            <input
              type="checkbox"
              id={'gate-' + pid}
              checked={Boolean(snap.gates[pid])}
              onChange={(e) => store.setGate(pid, e.target.checked)}
            />
            暂缓{PART_LABEL[pid]}
          </label>
        ))}
        <span className="hint">勾选后该资料暂停真实响应；取消勾选立即放行，重复资料不重复请求</span>
      </section>

      <section className="mode" aria-label="受影响旧线处理">
        <span>未签发窗的旧线：</span>
        <label>
          <input
            type="radio"
            name="oldmode"
            id="mode-compare"
            checked={snap.oldLineMode === 'compare'}
            onChange={() => store.setOldLineMode('compare')}
          />
          留屏核对（标「旧线，仅供核对」）
        </label>
        <label>
          <input
            type="radio"
            name="oldmode"
            id="mode-hold"
            checked={snap.oldLineMode === 'hold'}
            onChange={() => store.setOldLineMode('hold')}
          />
          撤下并在原处标明暂停讲解
        </label>
      </section>

      <div className="chart">
        <canvas id="sky" ref={canvasRef} width={width} height={height} aria-label="环形导览轨迹" />
        <div className="overlay" aria-hidden>
          {markers.map((m) => (
            <span
              key={m.key}
              className={'badge ' + (m.hold ? 'badge-hold' : 'badge-old')}
              style={{ left: m.left, top: m.top }}
            >
              {m.label}
            </span>
          ))}
          <span className="badge badge-review" style={{ left: 6, top: 4 }}>
            {snap.review
              ? '原线回看（只读）｜已签发：' +
                (issuedGroups.map((g) => g.id).join('、') || '无') +
                (groups.some((g) => g.state === 'pending')
                  ? '｜待签发：' + groups.filter((g) => g.state === 'pending').map((g) => g.id).join('、')
                  : '')
              : '当前已签发：' + (issuedGroups.map((g) => g.id).join('、') || '无')}
          </span>
        </div>
      </div>

      <p role="status">
        {!snap.ready
          ? '等待原始整圈路线…'
          : snap.review
            ? '原线回看：只显示完整原线，核对不影响当前已签发部分'
            : '当前路线：' +
              (issuedGroups.length ? '含已签发新线 ' + issuedGroups.map((g) => g.id).join('、') : '原始整圈路线')}
      </p>

      <section className="tables">
        <h2>资料到达与签发</h2>
        <table id="part-table">
          <thead>
            <tr>
              <th>资料</th><th>文件</th><th>状态</th><th>成功取得</th><th>到达时点(ms)</th>
            </tr>
          </thead>
          <tbody>
            <tr data-row="track">
              <td>原始整圈路线</td><td>track.json</td>
              <td data-state="">{snap.ready ? 'arrived' : 'waiting'}</td>
              <td>{snap.trackSuccesses}</td><td>{fmt(snap.trackArrivedAt)}</td>
            </tr>
            <tr data-row="bulletin">
              <td>勘误通告</td><td>route-bulletin.json</td>
              <td data-state="">{snap.bulletinReceived ? 'arrived' : 'waiting'}</td>
              <td>{snap.bulletinSuccesses}</td><td>{fmt(snap.bulletinArrivedAt)}</td>
            </tr>
            {Object.values(snap.parts).map((p) => (
              <tr key={p.id} data-row={p.id}>
                <td>{PART_LABEL[p.id] ?? p.id}</td>
                <td>{p.file}</td>
                <td data-state={p.state}>{p.state}</td>
                <td>{p.successes}</td>
                <td>{fmt(p.arrivedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>勘误组签发</h2>
        <table id="group-table">
          <thead>
            <tr><th>组</th><th>组成</th><th>状态</th><th>签发时点(ms)</th></tr>
          </thead>
          <tbody>
            {groups.map((g: GroupInfo) => (
              <tr key={g.id} data-row={g.id}>
                <td>{g.id}</td>
                <td>{g.partIds.join(' + ')}</td>
                <td data-state={g.state}>{g.state}</td>
                <td>{fmt(g.issuedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>成功请求计数（整场会话各上限 1 次）</h2>
        <div
          id="fetch-counts"
          data-track={snap.trackSuccesses}
          data-bulletin={snap.bulletinSuccesses}
          data-west={successOf('route-west.json')}
          data-east={successOf('route-east.json')}
          data-side={successOf('route-side.json')}
        >
          track={snap.trackSuccesses}，bulletin={snap.bulletinSuccesses}，west={successOf('route-west.json')}，
          east={successOf('route-east.json')}，side={successOf('route-side.json')}
        </div>
      </section>
    </main>
  );
}

function fmt(t: number | null): string {
  return t === null ? '—' : t.toFixed(1);
}

createRoot(document.getElementById('root')!).render(<App />);
