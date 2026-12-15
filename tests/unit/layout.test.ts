import { describe, expect, it } from 'vitest';
import { cleanArea, tileLayout, type Rect } from '../../src/core/layout';

const area: Rect = { left: 0, top: 0, width: 1920, height: 1040 };
const sum = (rs: Rect[]) => rs.reduce((n, r) => n + r.width * r.height, 0);

describe('tileLayout', () => {
  it('splits 2 into columns covering the area', () => {
    const r = tileLayout(2, area);
    expect(r).toEqual([{ left: 0, top: 0, width: 960, height: 1040 }, { left: 960, top: 0, width: 960, height: 1040 }]);
  });
  it('3 on a wide screen = three columns; on a narrow one = 2 + 1', () => {
    expect(tileLayout(3, area).every((r) => r.height === 1040)).toBe(true);
    const narrow = tileLayout(3, { left: 0, top: 0, width: 1280, height: 1000 });
    expect(narrow[2]).toEqual({ left: 0, top: 500, width: 1280, height: 500 });
    expect(sum(narrow)).toBe(1280 * 1000);
  });
  it('4 = 2x2 with odd sizes and offsets tiling exactly', () => {
    const a = { left: -1366, top: 40, width: 1365, height: 727 };
    const r = tileLayout(4, a);
    expect(r).toHaveLength(4);
    expect(sum(r)).toBe(1365 * 727);
    expect(r[0]!.left).toBe(-1366);
    expect(r[3]!.left + r[3]!.width).toBe(-1366 + 1365);
    expect(r[3]!.top + r[3]!.height).toBe(40 + 727);
  });
  it('caps at 4 and handles 0', () => {
    expect(tileLayout(9, area)).toHaveLength(4);
    expect(tileLayout(0, area)).toEqual([]);
  });
});

describe('cleanArea', () => {
  it('accepts a real screen and rejects junk', () => {
    expect(cleanArea({ left: 0, top: 0, width: 1920.4, height: 1040 })).toEqual({ left: 0, top: 0, width: 1920, height: 1040 });
    expect(cleanArea({ left: 0, top: 0, width: 100, height: 1040 })).toBeNull();
    expect(cleanArea({ left: 'x', top: 0, width: 1920, height: 1040 })).toBeNull();
    expect(cleanArea(null)).toBeNull();
    expect(cleanArea({ left: 0, top: 0, width: 1e9, height: 1040 })).toBeNull();
  });
});
