import { useEffect, useState } from "react";
import { api } from "./api";

let audio;
async function unlockAudio() {
  audio ||= new AudioContext();
  if (audio.state !== "running") await audio.resume();
  return audio.state === "running";
}

export async function playCompletionSound(volume = 0.35) {
  if (!Number.isFinite(volume) || volume <= 0) return;
  if (!(await unlockAudio())) throw new Error("请先点击页面启用声音。");
  const start = audio.currentTime;
  for (const [offset, frequency] of [
    [0, 880],
    [0.2, 660],
  ]) {
    const tone = audio.createOscillator(),
      gain = audio.createGain();
    tone.type = "sine";
    tone.frequency.value = frequency;
    gain.gain.setValueAtTime(0, start + offset);
    gain.gain.linearRampToValueAtTime(
      Math.max(0, Math.min(1, volume)) * 0.2,
      start + offset + 0.015,
    );
    gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.65);
    tone.connect(gain).connect(audio.destination);
    tone.start(start + offset);
    tone.stop(start + offset + 0.7);
    tone.onended = () => {
      tone.disconnect();
      gain.disconnect();
    };
  }
}

export function useCompletionSound(state) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    const unlock = () => {
      void unlockAudio()
        .then((ok) => {
          if (active) setReady(ok);
        })
        .catch(() => {});
    };
    // The desktop permits local notification audio while hidden in the tray.
    // Browsers require a user gesture; don't consume a cue before that gesture.
    if (window.xiaoyiDesktop) unlock();
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      active = false;
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);
  useEffect(() => {
    if (!state || (!ready && state.settings.completionSound !== false)) return;
    const timer = setTimeout(() => {
      void api("notifications/claim-completion", {})
        .then((cue) => {
          if (cue.play) return playCompletionSound(cue.volume);
        })
        .catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [ready, state?.completionCueSequence, state?.settings.completionSound]);
}
