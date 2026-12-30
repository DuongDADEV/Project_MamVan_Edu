import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { vnTodayStr, vnWeekKey, ATTENDANCE_DAILY_XP_FALLBACK } from '../api/_lib/xp.ts';

describe('vnTodayStr (ngày VN = UTC+7)', () => {
  it('17:30 UTC đã sang ngày mới ở VN', () => {
    assert.equal(vnTodayStr(new Date('2026-12-30T17:30:00Z')), '2026-12-31');
  });
  it('16:59 UTC vẫn là ngày cũ ở VN', () => {
    assert.equal(vnTodayStr(new Date('2026-12-30T16:59:00Z')), '2026-12-30');
  });
  it('đúng mốc 17:00 UTC là 00:00 VN ngày hôm sau', () => {
    assert.equal(vnTodayStr(new Date('2026-12-31T17:00:00Z')), '2027-01-01');
  });
});

describe('vnWeekKey (thứ Hai của tuần)', () => {
  it('thứ Năm 2026-12-31 thuộc tuần bắt đầu thứ Hai 2026-12-28', () => {
    assert.equal(vnWeekKey('2026-12-31'), '2026-12-28');
  });
  it('thứ Hai tự là khóa tuần của chính nó', () => {
    assert.equal(vnWeekKey('2026-12-28'), '2026-12-28');
  });
  it('Chủ Nhật 2027-01-03 vẫn thuộc tuần 2026-12-28', () => {
    assert.equal(vnWeekKey('2027-01-03'), '2026-12-28');
  });
  it('thứ Hai 2027-01-04 mở tuần mới', () => {
    assert.equal(vnWeekKey('2027-01-04'), '2027-01-04');
  });
});

describe('hằng số XP', () => {
  it('XP điểm danh fallback là 2', () => {
    assert.equal(ATTENDANCE_DAILY_XP_FALLBACK, 2);
  });
});
