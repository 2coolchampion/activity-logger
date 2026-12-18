import type { FeatureLesson } from '@activity-logger/core/workspace';
import { lessons } from './seeds';

interface Voice {
  getVoices(): unknown[];
  speak(text: string, onError: () => void): void;
  cancel(): void;
}
export function browserVoice(): Voice | undefined {
  const synth = window.speechSynthesis;
  if (synth && window.SpeechSynthesisUtterance)
    return {
      getVoices: () => synth.getVoices().filter((v) => v.localService),
      speak: (text, onError) => {
        const utterance = new SpeechSynthesisUtterance(text);
        const local = synth.getVoices().filter((v) => v.localService);
        utterance.voice = local.find((v) => v.lang.startsWith('en')) ?? local[0];
        if (!utterance.voice) throw Error('No local voice');
        utterance.onerror = onError;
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
    play(row: FeatureLesson, index: number, onError = () => {}) {
      stop();
      const shipped = lessons.find((l) => l.slug === row.slug && l.kind === 'demo')?.steps[index];
      if (!shipped || shipped.prompt !== row.steps[index]?.prompt) return false;
      try {
        if (!voice?.getVoices().length) return false;
        const token = generation;
        voice.speak(shipped.prompt, () => {
          if (token === generation) onError();
        });
        speaking = true;
        return true;
      } catch {
        return false;
      }
    },
  };
}
