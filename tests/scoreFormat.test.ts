import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatScore } from '../src/utils/scoreFormat.ts';

describe('formatScore', () => {
  it('điểm nguyên bỏ phần thập phân .0', () => {
    assert.equal(formatScore(8), '8');
    assert.equal(formatScore(10), '10');
    assert.equal(formatScore(0), '0');
  });
  it('điểm lẻ giữ 1 chữ số thập phân', () => {
    assert.equal(formatScore(7.5), '7.5');
    assert.equal(formatScore(8.25), '8.3');
  });
  it('tránh lỗi số thực 7.200000000000001', () => {
    assert.equal(formatScore(3.6 + 3.6), '7.2');
  });
  it('null/undefined/NaN hiển thị dấu gạch', () => {
    assert.equal(formatScore(null), '—');
    assert.equal(formatScore(undefined), '—');
    assert.equal(formatScore(NaN), '—');
  });
});
