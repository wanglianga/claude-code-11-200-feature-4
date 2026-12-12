// 环形放映台的画布与经度环常量。
// 轨迹的横向坐标是 0..1440 的一个周期（每度 4 列），纵向是 240×120 原生画面的像素行。
export const width = 240;
export const height = 120;
export const world = 1440;
export const colsPerDegree = 4;

export type Point = [number, number];

// 天幕底色与三类笔迹颜色。
export const daySky = '#0b1328';
export const inkCurrent = '#e1edfe'; // 当前讲解路线（与附件原放映台一致的浅蓝白）
export const inkNew = '#64e5e0'; // 已签发的新线
export const inkOld = '#f8b640'; // 旧线，仅供核对（橙色）
export const inkHold = '#8aa0c2'; // 暂停讲解标记

// 环上把经度列差规范到 [-720, 720)，保证跨 0 度的线段走最短方向。
export function wrapDelta(dx: number): number {
  return ((dx + world + world / 2) % world) - world / 2;
}

// 朝向 centre（度）对应的画面中心列在世界坐标中的列号。
export function originColumn(centre: number): number {
  return centre * colsPerDegree;
}

// 世界列 -> 画布列（浮点数；越界部分由绘制路径按画布矩形自然截断）。
export function screenX(worldX: number, centre: number): number {
  return width / 2 + wrapDelta(worldX - originColumn(centre));
}
