import { RESPONSE_BUCKET_LABELS, summarize, type Stats, type Summary } from '../core/stats';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const NS = 'http://www.w3.org/2000/svg';
let range = 7;

function fmtMs(ms: number | null): string {
  if (ms === null) return '—';
  const m = Math.round(ms / 60_000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}초`;
  if (m < 60) return `${m}분`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

// ---------- tooltip ----------
function tip(target: Element, text: string) {
  const t = $('tip');
  target.addEventListener('pointermove', (ev) => {
    const e = ev as PointerEvent;
    t.textContent = text;
    t.hidden = false;
    t.style.left = `${Math.min(window.innerWidth - t.offsetWidth - 8, e.clientX + 12)}px`;
    t.style.top = `${e.clientY + 12}px`;
  });
  target.addEventListener('pointerleave', () => { t.hidden = true; });
}

/**
 * Vertical bars, optionally two stacked series (2px surface gap between segments, rounded data end).
 * One y axis; light grid; every bar has a hover target the full height of the plot.
 */
function bars(host: HTMLElement, cats: string[], series: Array<{ cls: string; name: string; values: number[] }>, opts: { every?: number; height?: number; width?: number } = {}) {
  host.replaceChildren();
  const totals = cats.map((_, i) => series.reduce((n, s) => n + (s.values[i] ?? 0), 0));
  const max = Math.max(...totals);
  if (!max) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '아직 기록이 없습니다.'; host.append(p); return; }
  const W = opts.width ?? 640, H = opts.height ?? 200, L = 32, B = 22, T = 8, R = 8;
  const pw = W - L - R, ph = H - T - B;
  const step = Math.ceil(max / 4) || 1;
  const top = step * 4;
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${series.map((s) => s.name).join(', ')} 막대 그래프` });
  for (let g = 0; g <= 4; g++) {
    const y = T + ph - (ph * g * step) / top;
    svg.append(el('line', { x1: L, x2: W - R, y1: y, y2: y, class: 'grid' }));
    const tx = el('text', { x: L - 6, y: y + 4, 'text-anchor': 'end' });
    tx.textContent = String(g * step);
    svg.append(tx);
  }
  const bw = pw / cats.length;
  const barW = Math.max(2, Math.min(28, bw - 4));
  cats.forEach((c, i) => {
    const x = L + i * bw + (bw - barW) / 2;
    let base = T + ph;
    const parts = series.map((s) => ({ s, v: s.values[i] ?? 0 })).filter((p) => p.v > 0);
    parts.forEach((p, j) => {
      const bottom = base - (j > 0 ? 2 : 0); // 2px surface gap between stacked segments
      const topY = base - (ph * p.v) / top;
      base = topY;
      if (bottom - topY < 1) return;
      const r = j === parts.length - 1 ? Math.min(4, barW / 2, bottom - topY) : 0; // round only the data end
      svg.append(el('path', { d: `M${x},${bottom} V${topY + r} Q${x},${topY} ${x + r},${topY} H${x + barW - r} Q${x + barW},${topY} ${x + barW},${topY + r} V${bottom} Z`, class: p.s.cls }));
    });
    if (!opts.every || i % opts.every === 0 || i === cats.length - 1) {
      const tx = el('text', { x: L + i * bw + bw / 2, y: H - 6, 'text-anchor': 'middle' });
      tx.textContent = c;
      svg.append(tx);
    }
    const hit = el('rect', { x: L + i * bw, y: T, width: bw, height: ph, class: 'hit' });
    const label = `${c} · ${series.map((s) => `${s.name} ${s.values[i] ?? 0}`).join(' · ')}`;
    const title = el('title', {});
    title.textContent = label; // screen readers get the value too
    hit.append(title);
    tip(hit, label);
    svg.append(hit);
  });
  host.append(svg);
}

function tiles(s: Summary) {
  const data: Array<[string, string]> = [
    [String(s.totals.completed), '완료 알림'],
    [String(s.attention), '응답·승인 요청'],
    [fmtMs(s.avgResponseMs), `평균 응답 시간${s.responseCount ? ` (${s.responseCount}건)` : ''}`],
    [s.medianBucket === null ? '—' : RESPONSE_BUCKET_LABELS[s.medianBucket]!, '응답 시간 중앙값 구간'],
  ];
  $('tiles').replaceChildren(...data.map(([v, l]) => {
    const d = document.createElement('div');
    d.className = 'tile';
    const a = document.createElement('div'); a.className = 'v'; a.textContent = v;
    const b = document.createElement('div'); b.className = 'l'; b.textContent = l;
    d.append(a, b);
    return d;
  }));
}

function insights(s: Summary) {
  const out: string[] = [];
  if (s.busiestHour !== null) out.push(`알림이 가장 많은 시간대는 ${s.busiestHour}시대입니다.`);
  const slow = s.projects.filter((p) => p.avgResponseMs !== null).sort((a, b) => (b.avgResponseMs ?? 0) - (a.avgResponseMs ?? 0))[0];
  if (slow && s.projects.filter((p) => p.avgResponseMs !== null).length > 1) out.push(`응답이 가장 오래 걸린 프로젝트: ${slow.name} (평균 ${fmtMs(slow.avgResponseMs)}).`);
  const long = (s.responseBuckets[3] ?? 0) + (s.responseBuckets[4] ?? 0);
  if (s.responseCount && long / s.responseCount >= 0.3) out.push(`응답 요청의 ${Math.round((100 * long) / s.responseCount)}%가 15분 넘게 기다렸습니다. 재알림 간격을 줄이거나 집중 시간대에 알림을 켜 두세요.`);
  if (!out.length) out.push('기록이 쌓이면 시간대와 프로젝트별 특징을 여기에 보여 드립니다.');
  $('insights').replaceChildren(...out.map((t) => { const p = document.createElement('p'); p.textContent = t; return p; }));
}

function tables(s: Summary) {
  const pb = $('projects').querySelector('tbody')!;
  pb.replaceChildren(...s.projects.slice(0, 30).map((p) => row([p.name, String(p.alerts), String(p.attention), fmtMs(p.avgResponseMs)])));
  if (!s.projects.length) pb.append(row(['기록 없음', '', '', '']));
  $('distTable').querySelector('tbody')!.replaceChildren(
    ...RESPONSE_BUCKET_LABELS.map((l, i) => row([`응답 ${l}`, String(s.responseBuckets[i] ?? 0)])),
    ...s.byHour.map((n, h) => row([`${h}시`, String(n)])),
  );
  $('dailyTable').querySelector('tbody')!.replaceChildren(...[...s.days].reverse().map((d) => row([d.key, String(d.completed), String(d.attention), String(d.other)])));
}

function row(cells: string[]) {
  const tr = document.createElement('tr');
  for (const c of cells) { const td = document.createElement('td'); td.textContent = c; tr.append(td); }
  return tr;
}

async function render() {
  const stats = ((await chrome.storage.local.get('stats')).stats as Stats | undefined) ?? {};
  const s = summarize(stats, Date.now(), range);
  tiles(s);
  insights(s);
  bars($('daily'), s.days.map((d) => d.key.slice(5).replace('-', '/')), [
    { cls: 's1', name: '완료', values: s.days.map((d) => d.completed) },
    { cls: 's2', name: '응답·승인 요청', values: s.days.map((d) => d.attention) },
  ], { every: range > 14 ? Math.ceil(range / 10) : 1 });
  bars($('buckets'), RESPONSE_BUCKET_LABELS, [{ cls: 's1', name: '건수', values: s.responseBuckets }], { height: 200, width: 340 });
  bars($('hours'), Array.from({ length: 24 }, (_, h) => String(h)), [{ cls: 's1', name: '알림', values: s.byHour }], { every: 3, height: 200, width: 340 });
  tables(s);
}

for (const b of document.querySelectorAll<HTMLButtonElement>('[data-range]')) {
  b.onclick = () => {
    range = Number(b.dataset.range);
    for (const x of document.querySelectorAll('[data-range]')) x.setAttribute('aria-pressed', String(x === b));
    void render();
  };
}
chrome.storage.onChanged.addListener((c) => { if (c.stats) void render(); });
void render();
