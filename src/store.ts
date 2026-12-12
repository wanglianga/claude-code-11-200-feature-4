// 勘误资料 store：所有 sky/ 资料都经这里的受控 fetch 取得。
// 规则：
//  - 每份资料在整个会话内最多成功取得一次，中心朝向切换只读本页缓存、绝不重新请求；
//  - 被闸门暂缓的资料在放行前不发请求；同资料的并发请求合并为同一个 in-flight Promise；
//  - 一个勘误组的全部资料到齐后原子签发（零度两半同一次状态变更换线）；
//  - 原线回看是只读视图，不触发任何请求，也不改变已签发状态。
import { composeRoute, validateGroup, type Bulletin, type RoutePart } from './engine';
import type { Point } from './geometry';

export type PartState = 'held' | 'waiting' | 'arrived' | 'failed';
export type GroupState = 'pending' | 'issued' | 'rejected';
export type OldLineMode = 'compare' | 'hold';

export interface PartInfo {
  id: string;
  file: string;
  groupId: string;
  state: PartState;
  successes: number; // 成功响应次数（本会话上限 1）
  attempts: number; // 实际发出的 fetch 次数（成功前的失败重试不计入成功上限）
  arrivedAt: number | null;
  payload: RoutePart | null;
}

export interface GroupInfo {
  id: string;
  partIds: string[];
  windows: [number, number][];
  state: GroupState;
  issuedAt: number | null;
}

export interface FetchLedgerEntry {
  t: number;
  file: string;
  ok: boolean;
  status: number;
}

export interface RouteSegment {
  partId: string | null; // null 表示未修改的原线笔迹
  points: Point[];
  kind: 'original' | 'new';
  // original 段在原线上的 1 基闭区间；new 段为对应改线的 from/to。
  fromIdx: number;
  toIdx: number;
}

export interface Snapshot {
  ready: boolean; // 原始整圈路线已就绪，可以开场
  bulletinReceived: boolean;
  trackSuccesses: number;
  trackAttempts: number;
  trackArrivedAt: number | null;
  bulletinSuccesses: number;
  bulletinAttempts: number;
  bulletinArrivedAt: number | null;
  parts: Record<string, PartInfo>;
  groups: Record<string, GroupInfo>;
  gates: Record<string, boolean>; // partId -> 是否暂缓
  oldLineMode: OldLineMode;
  review: boolean;
  log: { t: number; text: string }[];
}

const MAX_LOG = 80;

export class RouteStore {
  private base: string;
  private track: Point[] | null = null;
  private bulletin: Bulletin | null = null;
  private snapshot: Snapshot;
  private listeners = new Set<() => void>();
  private inflight = new Map<string, Promise<unknown>>();
  private ledger: FetchLedgerEntry[] = [];

  constructor(base: string) {
    this.base = base;
    this.snapshot = {
      ready: false,
      bulletinReceived: false,
      trackSuccesses: 0,
      trackAttempts: 0,
      trackArrivedAt: null,
      bulletinSuccesses: 0,
      bulletinAttempts: 0,
      bulletinArrivedAt: null,
      parts: {},
      groups: {},
      gates: {},
      oldLineMode: 'compare',
      review: false,
      log: [],
    };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): Snapshot => this.snapshot;

  getTrack(): Point[] | null {
    return this.track;
  }

  getLedger(): FetchLedgerEntry[] {
    return this.ledger;
  }

  private emit(patch: Partial<Snapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  private log(text: string): void {
    const log = [...this.snapshot.log, { t: performance.now(), text }];
    if (log.length > MAX_LOG) log.shift();
    this.emit({ log });
  }

  private url(file: string): string {
    return this.base + file;
  }

  // 通用受控请求：成功过就直接返回缓存，不再发请求；暂缓中的资料拒绝发出。
  private async controlledFetch<T>(
    file: string,
    gateKey: string | null,
    onSuccess: (data: T, t: number) => void,
  ): Promise<void> {
    if (gateKey && this.snapshot.gates[gateKey]) return; // 闸门未开，不产生请求
    const existing = this.inflight.get(file);
    if (existing) {
      await existing;
      return;
    }
    const task = fetch(this.url(file), { cache: 'no-store' }).then(
      async (res) => {
        const t = performance.now();
        const ok = res.ok;
        this.ledger.push({ t, file, ok, status: res.status });
        if (!ok) throw new Error(`${file} HTTP ${res.status}`);
        const data = (await res.json()) as T;
        onSuccess(data, t);
      },
      (err) => {
        this.ledger.push({ t: performance.now(), file, ok: false, status: 0 });
        throw err;
      },
    );
    this.inflight.set(file, task);
    try {
      await task;
    } finally {
      this.inflight.delete(file);
    }
  }

  // 开场：取得原始整圈路线。整场会话只允许成功一次。
  async loadTrack(): Promise<void> {
    if (this.snapshot.trackSuccesses > 0) return;
    this.emit({ trackAttempts: this.snapshot.trackAttempts + 1 });
    try {
      await this.controlledFetch<Point[]>('track.json', null, (data, t) => {
        this.track = data.map(([x, y]) => [x, y]);
        this.emit({
          ready: true,
          trackSuccesses: 1,
          trackArrivedAt: t,
        });
        this.log('原始整圈路线 track.json 就绪，开场使用原线');
      });
    } catch {
      this.log('track.json 读取失败，可点击重试');
    }
  }

  // 值班员接收勘误通告：通告本身也只成功取得一次，随后按闸门情况拉取各侧资料。
  async receiveBulletin(): Promise<void> {
    if (!this.track || this.snapshot.bulletinSuccesses > 0) return;
    this.emit({ bulletinAttempts: this.snapshot.bulletinAttempts + 1 });
    try {
      await this.controlledFetch<Bulletin>('route-bulletin.json', null, (data, t) => {
        this.bulletin = data;
        const parts: Record<string, PartInfo> = {};
        const groups: Record<string, GroupInfo> = {};
        const gates: Record<string, boolean> = { ...this.snapshot.gates };
        for (const group of data.groups) {
          groups[group.id] = {
            id: group.id,
            partIds: [...group.parts],
            windows: group.windows.map(([a, b]) => [a, b]),
            state: 'pending',
            issuedAt: null,
          };
          for (const pid of group.parts) {
            parts[pid] = {
              id: pid,
              file: data.parts[pid],
              groupId: group.id,
              state: gates[pid] ? 'held' : 'waiting',
              successes: 0,
              attempts: 0,
              arrivedAt: null,
              payload: null,
            };
          }
        }
        this.emit({
          bulletinReceived: true,
          bulletinSuccesses: 1,
          bulletinArrivedAt: t,
          parts,
          groups,
          gates,
        });
        this.log(`勘误通告 ${data.revision} 已接收，共 ${data.groups.length} 组改线`);
      });
      this.kickPendingParts();
    } catch {
      this.log('route-bulletin.json 读取失败，可重新接收');
    }
  }

  // 预置/解除某侧资料的暂缓闸门。
  setGate(partId: string, held: boolean): void {
    const gates = { ...this.snapshot.gates, [partId]: held };
    const parts = { ...this.snapshot.parts };
    if (parts[partId] && parts[partId].successes === 0) {
      parts[partId] = {
        ...parts[partId],
        state: held ? 'held' : parts[partId].state === 'held' ? 'waiting' : parts[partId].state,
      };
    }
    this.emit({ gates, parts });
    if (!held) this.kickPendingParts();
  }

  // 拉取所有“未暂缓、未到齐”的资料；已到齐者直接走缓存，不产生新请求。
  private kickPendingParts(): void {
    if (!this.bulletin) return;
    for (const id of Object.keys(this.snapshot.parts)) {
      const part = this.snapshot.parts[id];
      if (part.successes > 0 || this.snapshot.gates[id]) continue;
      this.fetchPart(id);
    }
  }

  private async fetchPart(partId: string): Promise<void> {
    const part = this.snapshot.parts[partId];
    if (!part || part.successes > 0 || this.snapshot.gates[partId]) return;
    {
      const parts = { ...this.snapshot.parts };
      parts[partId] = { ...part, attempts: part.attempts + 1, state: 'waiting' };
      this.emit({ parts });
    }
    try {
      await this.controlledFetch<RoutePart>(part.file, partId, (data, t) => {
        const parts = { ...this.snapshot.parts };
        parts[partId] = { ...parts[partId], successes: 1, state: 'arrived', arrivedAt: t, payload: data };
        this.emit({ parts });
        this.log(`改线资料 ${part.file} 到达（${partId} 侧）`);
        this.evaluateGroups();
      });
    } catch {
      const parts = { ...this.snapshot.parts };
      parts[partId] = { ...parts[partId], state: 'failed' };
      this.emit({ parts });
      this.log(`${part.file} 读取失败，可放行重试`);
    }
  }

  // 放行某侧：关闸并立即拉取（若已到齐则什么都不做）。
  release(partId: string): void {
    this.setGate(partId, false);
  }

  // 组签发判定：组内每一侧都到达才进入校验；校验通过才原子签发（同一次 emit 换齐）。
  // 校验失败置 rejected，保留原线，不产生换线。
  private evaluateGroups(): void {
    const groups = { ...this.snapshot.groups };
    let changed = false;
    for (const id of Object.keys(groups)) {
      const group = groups[id];
      if (group.state === 'issued' || group.state === 'rejected') continue;
      const allIn = group.partIds.every((pid) => this.snapshot.parts[pid]?.successes > 0);
      if (!allIn) continue;
      const payloads: Record<string, RoutePart> = {};
      for (const pid of group.partIds) payloads[pid] = this.snapshot.parts[pid].payload!;
      const errors = this.track ? validateGroup(this.track, group, payloads) : [];
      if (errors.length) {
        groups[id] = { ...group, state: 'rejected' };
        changed = true;
        this.log(`勘误组 ${id} 接线校验未通过，拒绝签发：${errors.join('；')}`);
        continue;
      }
      groups[id] = { ...group, state: 'issued', issuedAt: performance.now() };
      changed = true;
      this.log(
        group.partIds.length > 1
          ? `勘误组 ${id} 的 ${group.partIds.join('、')} 两半资料到齐，接线校验通过，同时签发换线`
          : `勘误组 ${id} 资料到齐，接线校验通过，单独签发改线`,
      );
    }
    if (changed) this.emit({ groups });
  }

  setOldLineMode(mode: OldLineMode): void {
    if (this.snapshot.oldLineMode !== mode) this.emit({ oldLineMode: mode });
  }

  enterReview(): void {
    if (!this.snapshot.review) {
      this.emit({ review: true });
      this.log('进入原线回看：只读核对完整原线，当前签发状态不变');
    }
  }

  exitReview(): void {
    if (this.snapshot.review) {
      this.emit({ review: false });
      this.log('退出回看，返回当前已签发路线');
    }
  }

  isIssued(groupId: string): boolean {
    return this.snapshot.groups[groupId]?.state === 'issued';
  }

  // 当前已签发路线的带出处分段：未修改段为 original，替换段为 new（带 partId）。
  buildSegments(): RouteSegment[] {
    const track = this.track;
    if (!track) return [];
    const issued: RoutePart[] = [];
    const partOf = new Map<RoutePart, string>();
    for (const group of Object.values(this.snapshot.groups)) {
      if (group.state !== 'issued') continue;
      for (const pid of group.partIds) {
        const info = this.snapshot.parts[pid];
        if (info.payload) {
          issued.push(info.payload);
          partOf.set(info.payload, pid);
        }
      }
    }
    if (issued.length === 0) {
      return [{ partId: null, points: track, kind: 'original', fromIdx: 1, toIdx: track.length }];
    }
    const ordered = [...issued].sort((a, b) => a.from - b.from);
    const segments: RouteSegment[] = [];
    let cursor = 0;
    for (const part of ordered) {
      if (part.from - 1 > cursor) {
        segments.push({
          partId: null,
          points: track.slice(cursor, part.from - 1),
          kind: 'original',
          fromIdx: cursor + 1,
          toIdx: part.from - 1,
        });
      }
      segments.push({
        partId: partOf.get(part) ?? null,
        points: part.points.map(([x, y]) => [x, y]),
        kind: 'new',
        fromIdx: part.from,
        toIdx: part.to,
      });
      cursor = part.to;
    }
    if (cursor < track.length) {
      segments.push({
        partId: null,
        points: track.slice(cursor),
        kind: 'original',
        fromIdx: cursor + 1,
        toIdx: track.length,
      });
    }
    return segments;
  }

  // 受影响组在原线上的被替换笔迹（供“旧线，仅供核对”叠加显示）。
  // 每个经度窗返回一条独立折线，避免把不相邻的窗拼成带虚假连接段的一条线。
  // 按通告经度窗定位，因此即便组内某侧资料暂缓、payload 未到也能完整标出旧线。
  originalGroupStrokes(group: GroupInfo): Point[][] {
    const track = this.track;
    if (!track) return [];
    return group.windows.map(([a, b]) => {
      const out: Point[] = [];
      for (let i = 0; i < track.length; i++) {
        const x = track[i][0];
        if (x >= a && x <= b) out.push(track[i]);
      }
      return out;
    });
  }

  // 仅供测试/界面复核：当前整圈路线点列（已签发拼接后的结果）。
  composedPoints(): Point[] {
    const track = this.track;
    if (!track) return [];
    const parts = Object.values(this.snapshot.parts)
      .filter((p) => this.snapshot.groups[p.groupId]?.state === 'issued' && p.payload)
      .map((p) => p.payload!) as RoutePart[];
    return composeRoute(track, parts);
  }
}
