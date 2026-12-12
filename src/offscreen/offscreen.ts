import { TONES, type SoundKind } from './tones';

let ctx: AudioContext | null = null;

function play(kind: SoundKind, volume: number) {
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
