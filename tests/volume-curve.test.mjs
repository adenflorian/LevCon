import { test } from 'node:test';
import assert from 'node:assert/strict';
import { curvedVolumeDelta, protectedVolumeBounds, resolveVolumeCurve, stepProtectedVolume } from '../src/services/volume-curve.ts';
test('protected two-percent steps use the even grid with either curve', () => {
  for (const curve of ['linear', 'logarithmic']) {
    assert.deepEqual(protectedVolumeBounds(2, 0, 99), { min: 1, max: 98 });
    assert.equal(stepProtectedVolume(10, 2, -20, curve, 0, 99), 1);
    assert.equal(stepProtectedVolume(2, 2, -1, curve, 0, 99), 1);
    assert.equal(stepProtectedVolume(3, 2, -1, curve, 0, 99), 2);
    assert.equal(stepProtectedVolume(1, 2, 1, curve, 0, 99), 2);
    assert.equal(stepProtectedVolume(2, 2, 1, curve, 0, 99), 4);
  }
  assert.deepEqual(protectedVolumeBounds(2, 0, 1), { min: 1, max: 1 });
});
test('a saved Spotify rule follows the executable name across session changes', () => {
  const rules = [{ matcher: ' Spotify ', curve: 'logarithmic' }];
  assert.equal(resolveVolumeCurve({ displayName: 'New Spotify session', processName: 'Spotify.exe' }, rules, 'linear'), 'logarithmic');
  assert.equal(resolveVolumeCurve({ displayName: 'Music', processName: 'SPOTIFY.EXE' }, rules, 'linear'), 'logarithmic');
  assert.equal(resolveVolumeCurve({ displayName: 'Other', processName: 'other.exe' }, rules, 'linear'), 'linear');
});
test('linear remains the default', () => {
  for (const mode of [undefined, 'linear', 'invalid']) assert.equal(curvedVolumeDelta(50, 10, mode), 10);
});
test('logarithmic turns are bounded, monotonic, and never stall', () => {
  for (let volume = 0; volume <= 100; volume++) {
    for (const delta of [-500, -5, -1, 0, 1, 5, 500]) {
      const change = curvedVolumeDelta(volume, delta, 'logarithmic');
      assert.ok(volume + change >= 0 && volume + change <= 100);
      if (delta > 0 && volume < 100) assert.ok(change >= 1);
      if (delta < 0 && volume > 0) assert.ok(change <= -1);
      if (delta === 0) assert.equal(change, 0);
    }
  }
  assert.ok(curvedVolumeDelta(10, 5, 'logarithmic') < curvedVolumeDelta(70, 5, 'logarithmic'));
});
