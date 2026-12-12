import type { SoundKind } from '../offscreen/tones';

let creating: Promise<void> | null = null;

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument?.();
  if (has) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
        justification: 'Play AgentDock alert sounds (completion / approval / error).',
      })
      .catch((e: unknown) => {
        if (!String(e).includes('Only a single offscreen')) throw e;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}

export async function playSound(kind: SoundKind, volume: number) {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'play', kind, volume });
}
