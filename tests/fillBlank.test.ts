import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLANK_TOKEN,
  countBlanks,
  splitPromptBlanks,
  normFillText,
  blankVariants,
  gradeFillBlanks,
  passageLeaksAnswer,
  createBlankFromSelection,
  deleteBlank,
} from '../src/logic/fillBlank.ts';

describe('đếm và tách ô trống', () => {
  it('đếm đúng số ô', () => {
    assert.equal(countBlanks(`Trời ${BLANK_TOKEN} và đất ${BLANK_TOKEN}`), 2);
    assert.equal(countBlanks('Không có ô nào'), 0);
  });
  it('tách câu thành đoạn quanh ô', () => {
    assert.deepEqual(splitPromptBlanks(`A ${BLANK_TOKEN} B`), ['A ', ' B']);
  });
});

describe('normFillText', () => {
  it('bỏ dấu tiếng Việt, hạ chữ thường, gọn khoảng trắng', () => {
    assert.equal(normFillText('  Nguyễn   Du '), 'nguyen du');
    assert.equal(normFillText('Đà Nẵng'), 'da nang');
  });
  it('bỏ dấu câu ở cuối', () => {
    assert.equal(normFillText('Truyện Kiều.'), 'truyen kieu');
  });
  it('null/undefined thành chuỗi rỗng', () => {
    assert.equal(normFillText(null), '');
    assert.equal(normFillText(undefined), '');
  });
});

describe('blankVariants', () => {
  it('tách các cách chấp nhận theo dấu | và chuẩn hóa', () => {
    assert.deepEqual(blankVariants('Nguyễn Du | Tố Như'), ['nguyen du', 'to nhu']);
  });
  it('bỏ cách rỗng', () => {
    assert.deepEqual(blankVariants(' | Kiều | '), ['kieu']);
    assert.deepEqual(blankVariants(''), []);
  });
});

describe('gradeFillBlanks', () => {
  it('học sinh gõ không dấu vẫn đúng', () => {
    const r = gradeFillBlanks(['Nguyễn Du'], ['nguyen du']);
    assert.deepEqual(r, { gradeable: 1, matched: 1, scoreRatio: 1, isCorrect: true });
  });
  it('chấp nhận một trong nhiều cách viết', () => {
    assert.equal(gradeFillBlanks(['Nguyễn Du|Tố Như'], ['Tố Như']).isCorrect, true);
  });
  it('đúng một phần thì tính tỉ lệ', () => {
    const r = gradeFillBlanks(['Kiều', 'Kim Trọng'], ['Kiều', 'Sở Khanh']);
    assert.equal(r.matched, 1);
    assert.equal(r.scoreRatio, 0.5);
    assert.equal(r.isCorrect, false);
  });
  it('ô đáp án rỗng không tính vào điểm', () => {
    const r = gradeFillBlanks(['Kiều', ''], ['Kiều', 'bất kỳ']);
    assert.equal(r.gradeable, 1);
    assert.equal(r.isCorrect, true);
  });
  it('không có ô chấm được thì tỉ lệ 0, không coi là đúng', () => {
    assert.deepEqual(gradeFillBlanks([], []), {
      gradeable: 0, matched: 0, scoreRatio: 0, isCorrect: false,
    });
  });
  it('bỏ trống bài làm thì sai', () => {
    assert.equal(gradeFillBlanks(['Kiều'], ['']).matched, 0);
    assert.equal(gradeFillBlanks(['Kiều'], null).matched, 0);
  });
});

describe('passageLeaksAnswer', () => {
  it('đoạn trích chứa đáp án nguyên từ thì coi là lộ', () => {
    assert.equal(passageLeaksAnswer('Tác giả là Nguyễn Du, hiệu Tố Như.', ['Nguyễn Du']), true);
  });
  it('đáp án nằm trong từ khác không tính là lộ', () => {
    assert.equal(passageLeaksAnswer('Cô Lan đi học.', ['an']), false);
  });
  it('đoạn trống không lộ', () => {
    assert.equal(passageLeaksAnswer('', ['Kiều']), false);
    assert.equal(passageLeaksAnswer(null, ['Kiều']), false);
  });
});

describe('createBlankFromSelection / deleteBlank', () => {
  it('bôi đen một từ tạo ô trống và chèn đáp án đúng vị trí', () => {
    const sentence = 'Nguyễn Du viết Truyện Kiều';
    const start = sentence.indexOf('Truyện Kiều');
    const r = createBlankFromSelection(sentence, [], start, sentence.length);
    assert.equal(r?.sentence, `Nguyễn Du viết ${BLANK_TOKEN}`);
    assert.deepEqual(r?.answers, ['Truyện Kiều']);
  });
  it('vùng chọn chạm ô trống đã có thì từ chối', () => {
    const sentence = `A ${BLANK_TOKEN} B`;
    assert.equal(createBlankFromSelection(sentence, ['x'], 0, sentence.length), null);
  });
  it('xóa ô trống trả lại chữ gốc và gỡ đáp án', () => {
    const r = deleteBlank(`Nguyễn Du viết ${BLANK_TOKEN}`, ['Truyện Kiều'], 0);
    assert.equal(r.sentence, 'Nguyễn Du viết Truyện Kiều');
    assert.deepEqual(r.answers, []);
  });
  it('xóa ô ngoài phạm vi thì giữ nguyên', () => {
    const r = deleteBlank('Không có ô', [], 0);
    assert.equal(r.sentence, 'Không có ô');
  });
});
