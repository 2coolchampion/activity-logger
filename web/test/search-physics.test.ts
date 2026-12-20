import { expect, test } from 'vitest';
import { searchPhysics } from '../src/commands/searchPhysics';
import { scintillation } from '../src/commands/starlight';

// Ten pixels per grapheme, with room to move in either direction.
const paths = [-1, 1].map(side => Array.from({ length: 18 }, (_, i) => 200 + side * i * 10));

test('the same caret clock fires three whispers then one accent with a perimeter glint', () => {
  const clock = searchPhysics();
  for (const [beat, strength] of [.25, .25, .25, 1, .25].entries()) {
    const now = beat * 1060;
    const start = clock.frame(now, paths);
    expect(start.caret).toBe(true);
    expect(start.waves.map(w => w.alpha)).toEqual([strength, strength]);
    expect(start.glint > 0).toBe(beat === 3);
    expect(clock.frame(now + 529, paths).caret).toBe(true);
    expect(clock.frame(now + 530, paths).caret).toBe(false);
    expect(clock.frame(now + 1059, paths).glint).toBe(0);
  }
});

test('typing keeps each launched wave alive and postpones the next beat until 550ms after the last edit', () => {
  const clock = searchPhysics();
  clock.frame(0, paths);
  const edited = [[300], [300, 320]];
  clock.activity(100);
  const overlapping = clock.frame(650, edited).waves;
  expect(overlapping.map(w => w.origin)).toEqual([200, 200, 300]);
  expect(overlapping[0].tail).toBeGreaterThan(0);
  clock.activity(800);
  clock.activity(1110);
  expect(clock.frame(1200, edited).waves.map(w => w.origin)).toEqual([300]);
  expect(clock.frame(1659, edited).waves).toEqual([]);
  expect(clock.frame(1660, edited).waves[0].alpha).toBe(.25);
  clock.activity(2660);
  expect(clock.frame(2720, edited).glint).toBe(0);
  expect(clock.frame(3210, edited).glint).toBe(1);
  clock.activity(3230);
  expect(clock.frame(3330, null).glint).toBeGreaterThan(0);
  expect(clock.frame(3700, edited).waves[0].alpha).toBe(1);
});

test.each([-1, 1])('sweeping across the %i wave accelerates just that side without extending its life', side => {
  const clock = searchPhysics();
  const control = searchPhysics();
  clock.frame(0, paths);
  control.frame(0, paths);
  clock.activity(150, 200, 200 + side * 10);
  expect(clock.frame(200, paths).waves).toEqual(control.frame(200, paths).waves);
  clock.activity(220, 200 + side * 10, 200 + side * 80);
  const front = (waves: { x: number; direction: number }[]) =>
    waves.find(w => w.direction === side)!.x;
  const pushed = clock.frame(220, paths).waves;
  const later = clock.frame(460, paths).waves;
  expect((front(later) - front(pushed)) * side).toBeGreaterThan(60);
  expect(later.find(w => w.direction !== side)).toEqual(control.frame(460, paths).waves.find(w => w.direction !== side));
  expect(Math.abs(front(clock.frame(900, null).waves) - 200)).toBeGreaterThan(170);
  expect(clock.frame(1000, null).waves).toEqual([]);
});

test('stars peak at the pushed text crest, even beyond the original 17 characters', () => {
  const clock = searchPhysics();
  clock.frame(0, paths);
  clock.activity(250, 200, 300);
  const waves = clock.frame(480, paths).waves;
  const crest = waves.find(w => w.direction > 0)!;
  const light = (x: number) => scintillation({ x, lag: 0, decay: 1 }, waves);
  expect(crest.x).toBeGreaterThan(370);
  expect(light(crest.x)).toBe(crest.alpha);
  expect(light(280)).toBe(0);
});
