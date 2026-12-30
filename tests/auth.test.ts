import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  synthEmail,
  readBearer,
  signAccessToken,
  verifyAccessToken,
  hashPassword,
  verifyPassword,
} from '../api/_lib/auth.ts';

describe('synthEmail', () => {
  it('tạo email tổng hợp {role}_{username}@mamvan.internal', () => {
    assert.equal(synthEmail('teacher', 'toangv'), 'teacher_toangv@mamvan.internal');
  });
  it('chuẩn hóa hoa/thường và khoảng trắng', () => {
    assert.equal(synthEmail('Teacher', '  ToanGV '), 'teacher_toangv@mamvan.internal');
  });
});

describe('readBearer', () => {
  it('đọc token sau Bearer', () => {
    assert.equal(readBearer({ headers: { authorization: 'Bearer abc.def' } }), 'abc.def');
  });
  it('không phân biệt hoa/thường ở chữ Bearer và tên header', () => {
    assert.equal(readBearer({ headers: { Authorization: 'bearer xyz' } }), 'xyz');
  });
  it('thiếu header hoặc sai định dạng trả chuỗi rỗng', () => {
    assert.equal(readBearer({ headers: {} }), '');
    assert.equal(readBearer({ headers: { authorization: 'Basic abc' } }), '');
    assert.equal(readBearer(null), '');
    assert.equal(readBearer(undefined), '');
  });
});

describe('access token JWT', () => {
  const oldSecret = process.env.JWT_SECRET;
  before(() => { process.env.JWT_SECRET = 'test-secret-chi-dung-cho-unit-test'; });
  after(() => {
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  });

  it('ký rồi verify trả đúng sub và role', () => {
    const token = signAccessToken({ sub: 'user-1', role: 'teacher' });
    assert.deepEqual(verifyAccessToken(token), { sub: 'user-1', role: 'teacher' });
  });
  it('token bị sửa nội dung thì verify trả null', () => {
    const token = signAccessToken({ sub: 'user-1', role: 'student' });
    const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
    assert.equal(verifyAccessToken(tampered), null);
  });
  it('token rác/rỗng trả null, không throw', () => {
    assert.equal(verifyAccessToken('khong-phai-jwt'), null);
    assert.equal(verifyAccessToken(''), null);
  });
  it('thiếu JWT_SECRET: ký throw, verify trả null', () => {
    const token = signAccessToken({ sub: 'u', role: 'admin' });
    delete process.env.JWT_SECRET;
    try {
      assert.throws(() => signAccessToken({ sub: 'u', role: 'admin' }), /SERVER_NOT_CONFIGURED/);
      assert.equal(verifyAccessToken(token), null);
    } finally {
      process.env.JWT_SECRET = 'test-secret-chi-dung-cho-unit-test';
    }
  });
});

describe('mật khẩu bcrypt', () => {
  it('hash rồi verify đúng mật khẩu, sai mật khẩu bị từ chối', async () => {
    const hash = await hashPassword('mat-khau-test-123');
    assert.notEqual(hash, 'mat-khau-test-123');
    assert.equal(await verifyPassword('mat-khau-test-123', hash), true);
    assert.equal(await verifyPassword('mat-khau-sai', hash), false);
  });
});
