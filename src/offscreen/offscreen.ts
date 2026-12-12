import { soundDecision, TONES, type SoundKind } from './tones';

let ctx: AudioContext | null = null;
let last: { kind: SoundKind; at: number } | null = null;
let playing: OscillatorNode[] = [];

function play(kind: SoundKind, volume: number) {
  const now = Date.now();
  const decision = soundDecision(last, kind, now);
  if (decision === 'skip') return;
  if (decision === 'replace') for (const o of playing) { try { o.stop(); } catch { /* already stopped */ } }
  playing = [];
  last = { kind, at: now };
  ctx ??= new AudioContext();
  const t0 = ctx.currentTime + 0.02;
  for (const [freq, start, dur] of TONES[kind]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const v = Math.max(0, Math.min(1, volume)) * 0.5;
    gain.gain.setValueAtTime(0, t0 + start);
    gain.gain.linearRampToValueAtTime(v, t0 + start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
    osc.connect(gain).connect(ctx.destination);
    playing.push(osc);
    osc.start(t0 + start);
    osc.stop(t0 + start + dur + 0.05);
  }
}

chrome.runtime.onMessage.addListener((msg: { target?: string; type?: string; kind?: SoundKind; volume?: number }, _s, reply) => {
  if (msg?.target !== 'offscreen' || msg.type !== 'play' || !msg.kind) return false;
  play(msg.kind, msg.volume ?? 0.6);
  reply({ ok: true });
  return false;
});
