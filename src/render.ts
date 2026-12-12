// 整圈轨迹的画布渲染：跨 0 度接缝自动分岔，窗口边缘由画布矩形自然截断。
import { daySky, height, width, world, type Point } from './geometry';

type Ctx = CanvasRenderingContext2D;

// 沿环把同一条折线画三个周期（-1440 / 0 / +1440），越出 240×120 画布的部分
// 由画布自身裁掉：跨 0 度的两半会在各自可见侧同时落笔，边缘笔迹照常截断。
export function drawRoute(
  ctx: Ctx,
  points: Point[],
  centre: number,
  color: string,
  dashed = false,
): void {
  const shift = width / 2 - centre * 4;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash(dashed ? [3, 2] : []);
  ctx.beginPath();
  for (const turn of [-world, 0, world]) {
    for (let i = 0; i < points.length; i++) {
      const [x, y] = points[i];
      if (i === 0) ctx.moveTo(x + turn + shift + 0.5, y + 0.5);
      else ctx.lineTo(x + turn + shift + 0.5, y + 0.5);
    }
  }
  ctx.stroke();
  ctx.setLineDash([]);
}

export function clearSky(ctx: Ctx): void {
  ctx.fillStyle = daySky;
  ctx.fillRect(0, 0, width, height);
}

// 暂停讲解时在原线所在窗位画虚线框，标明讲解暂停的位置。
export function drawHoldBox(
  ctx: Ctx,
  box: { x0: number; y0: number; x1: number; y1: number },
  color: string,
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 2]);
  ctx.strokeRect(box.x0 + 0.5, box.y0 + 0.5, box.x1 - box.x0, box.y1 - box.y0);
  ctx.setLineDash([]);
}
