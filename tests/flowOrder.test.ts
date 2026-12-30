import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  flowKeyOf,
  parseFlowKey,
  insertFlowKeyAfter,
  deriveFlowItems,
  flowKeys,
} from '../src/logic/flowOrder.ts';

describe('flowKeyOf / parseFlowKey', () => {
  it('tạo và đọc lại khóa luồng', () => {
    assert.equal(flowKeyOf('video', 'v1'), 'video:v1');
    assert.deepEqual(parseFlowKey('quiz:q9'), { type: 'quiz', id: 'q9' });
    assert.deepEqual(parseFlowKey('theory:t2'), { type: 'theory', id: 't2' });
  });
  it('khóa sai dạng trả null thay vì crash', () => {
    assert.equal(parseFlowKey('khong-co-hai-cham'), null);
    assert.equal(parseFlowKey('video:'), null);
    assert.equal(parseFlowKey(':v1'), null);
    assert.equal(parseFlowKey('bai-tap:1'), null);
    assert.equal(parseFlowKey(123 as any), null);
    assert.equal(parseFlowKey(null as any), null);
  });
  it('id chứa dấu hai chấm vẫn giữ nguyên phần id', () => {
    assert.deepEqual(parseFlowKey('video:a:b'), { type: 'video', id: 'a:b' });
  });
});

describe('insertFlowKeyAfter', () => {
  it('chèn bài mới ngay sau bài đang mở', () => {
    assert.deepEqual(
      insertFlowKeyAfter(['video:v1', 'quiz:q1'], 'theory:t1', 'video:v1'),
      ['video:v1', 'theory:t1', 'quiz:q1'],
    );
  });
  it('không có neo thì gắn vào cuối', () => {
    assert.deepEqual(insertFlowKeyAfter(['video:v1'], 'quiz:q1'), ['video:v1', 'quiz:q1']);
    assert.deepEqual(insertFlowKeyAfter(['video:v1'], 'quiz:q1', null), ['video:v1', 'quiz:q1']);
  });
  it('neo không còn trong danh sách thì gắn vào cuối', () => {
    assert.deepEqual(
      insertFlowKeyAfter(['video:v1'], 'quiz:q1', 'video:da-xoa'),
      ['video:v1', 'quiz:q1'],
    );
  });
  it('khóa đã tồn tại thì không chèn trùng', () => {
    const keys = ['video:v1', 'quiz:q1'];
    assert.equal(insertFlowKeyAfter(keys, 'quiz:q1', 'video:v1'), keys);
  });
  it('không sửa mảng gốc', () => {
    const keys = ['video:v1'];
    insertFlowKeyAfter(keys, 'quiz:q1', 'video:v1');
    assert.deepEqual(keys, ['video:v1']);
  });
});

describe('deriveFlowItems', () => {
  it('giữ thứ tự giáo viên đã sắp, bổ sung mục chưa có vào cuối', () => {
    const items = deriveFlowItems(
      ['quiz:q1', 'video:v1'],
      ['v1', 'v2'],
      ['t1'],
      ['q1'],
    );
    assert.deepEqual(flowKeys(items), ['quiz:q1', 'video:v1', 'video:v2', 'theory:t1']);
  });
  it('bỏ khóa của mục đã bị xóa và khóa trùng', () => {
    const items = deriveFlowItems(
      ['video:da-xoa', 'video:v1', 'video:v1', 'rac'],
      ['v1'],
      [],
      [],
    );
    assert.deepEqual(flowKeys(items), ['video:v1']);
  });
  it('chưa có thứ tự lưu thì dùng thứ tự dự phòng video → lý thuyết → quiz', () => {
    const items = deriveFlowItems(undefined, ['v1'], ['t1'], ['q1']);
    assert.deepEqual(flowKeys(items), ['video:v1', 'theory:t1', 'quiz:q1']);
  });
  it('chủ đề trống trả mảng rỗng', () => {
    assert.deepEqual(deriveFlowItems([], [], [], []), []);
  });
});
