/** Side-by-side window layout for 1–4 Claude pages on the user's current screen. */
export interface Rect { left: number; top: number; width: number; height: number }

export const MAX_TILES = 4;
const MIN_W = 400;
const MIN_H = 300;

/** Validate a work area sent by the panel (window.screen); null if it is not usable. */
export function cleanArea(raw: unknown): Rect | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : NaN);
  const a = { left: n(r.left), top: n(r.top), width: n(r.width), height: n(r.height) };
  if (Object.values(a).some(Number.isNaN)) return null;
  if (a.width < MIN_W || a.height < MIN_H || a.width > 20_000 || a.height > 20_000) return null;
  if (Math.abs(a.left) > 50_000 || Math.abs(a.top) > 50_000) return null;
  return a;
}

/**
 * Split the area into n windows: 1 = full, 2 = two columns, 3 = three columns on a wide screen
 * (otherwise two on top and one full-width below), 4 = 2×2. Rects tile the area exactly.
 */
export function tileLayout(n: number, area: Rect): Rect[] {
  const count = Math.max(0, Math.min(MAX_TILES, Math.floor(n)));
  if (!count) return [];
  const cols = (c: number, top: number, height: number, k = c): Rect[] =>
    Array.from({ length: k }, (_, i) => {
      const x0 = area.left + Math.round((area.width * i) / c);
      const x1 = area.left + Math.round((area.width * (i + 1)) / c);
      return { left: x0, top, width: x1 - x0, height };
    });
  const halfTop = area.top;
  const h1 = Math.round(area.height / 2);
  const bottom = { top: area.top + h1, height: area.height - h1 };
  if (count <= 2) return cols(count, area.top, area.height);
  if (count === 3) {
    if (area.width / area.height >= 2 || area.width / 3 >= 640) return cols(3, area.top, area.height);
    return [...cols(2, halfTop, h1), { left: area.left, top: bottom.top, width: area.width, height: bottom.height }];
  }
  return [...cols(2, halfTop, h1), ...cols(2, bottom.top, bottom.height)];
}
