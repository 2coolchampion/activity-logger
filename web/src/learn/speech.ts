import type { FeatureLesson } from '@activity-logger/core/workspace';
import { lessons } from './seeds';

interface Voice {
  getVoices(): unknown[];
  speak(text: string, done: (ok: boolean) => void): void;
  cancel(): void;
}
export function browserVoice(): Voice | undefined {
  const synth = window.speechSynthesis;
  if (synth && window.SpeechSynthesisUtterance)
    return {
      getVoices: () => synth.getVoices().filter((v) => v.localService),
      speak: (text, done) => {
        const utterance = new SpeechSynthesisUtterance(text);
        const local = synth.getVoices().filter((v) => v.localService);
        utterance.voice = local.find((v) => v.lang.startsWith('en')) ?? local[0];
        if (!utterance.voice) throw Error('No local voice');
        utterance.onend = () => done(true);
        utterance.onerror = () => done(false);
        synth.speak(utterance);
      },
      cancel: () => synth.cancel(),
    };
}
export function tutor(voice?: Voice) {
  let speaking = false;
  let generation = 0;
  function stop() {
    generation++;
    if (speaking) {
      speaking = false;
      try {
        voice?.cancel();
      } catch {
        /* The browser may have removed the voice. */
      }
    }
  }
  return {
    stop,
    play(row: FeatureLesson, index: number, done: (ok: boolean) => void = () => {}) {
      stop();
      const shipped = lessons.find((l) => l.slug === row.slug && l.kind === 'demo')?.steps[index];
      if (!shipped || shipped.prompt !== row.steps[index]?.prompt) return false;
      try {
        if (!voice?.getVoices().length) return false;
        const token = generation;
        speaking = true;
        voice.speak(shipped.prompt, (ok) => {
          if (token !== generation || !speaking) return;
          speaking = false;
          done(ok);
        });
        return true;
      } catch {
        stop();
        return false;
      }
    },
  };
}
