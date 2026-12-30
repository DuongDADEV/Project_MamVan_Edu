import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isSentinelId, SENTINEL_IDS, teacherClassIds } from '../api/_lib/scope.ts';

describe('isSentinelId', () => {
  it('nhận diện id sentinel gv001', () => {
    assert.equal(isSentinelId('gv001'), true);
  });
  it('nhận diện UUID sentinel', () => {
    assert.equal(isSentinelId('00000000-0000-0000-0000-000000000001'), true);
    assert.equal(isSentinelId('00000000-0000-0000-0000-000000000010'), true);
  });
  it('id thật không phải sentinel', () => {
    assert.equal(isSentinelId('a1b2c3d4-0000-4000-8000-000000000001'), false);
    assert.equal(isSentinelId('gv002'), false);
  });
  it('null/undefined/rỗng không phải sentinel', () => {
    assert.equal(isSentinelId(null), false);
    assert.equal(isSentinelId(undefined), false);
    assert.equal(isSentinelId(''), false);
  });
  it('có đúng 3 id sentinel', () => {
    assert.equal(SENTINEL_IDS.size, 3);
  });
});

describe('teacherClassIds chặn sentinel trước khi chạm DB', () => {
  it('throw SENTINEL_ID và không gọi db.query', async () => {
    let queried = false;
    const fakeDb: any = { query: async () => { queried = true; return []; } };
    await assert.rejects(() => teacherClassIds(fakeDb, 'gv001'), /SENTINEL_ID/);
    assert.equal(queried, false);
  });
  it('giáo viên thật: trả danh sách id lớp từ DB', async () => {
    const fakeDb: any = { query: async () => [{ id: 'lop-1' }, { id: 'lop-2' }] };
    assert.deepEqual(await teacherClassIds(fakeDb, 'gv-that'), ['lop-1', 'lop-2']);
  });
});
