import test from 'node:test';
import assert from 'node:assert/strict';
import { calcLines, formatNumber } from '../src/calc.js';

const vals = (src) => calcLines(src).map((r) => (r.error ? 'E:' + r.error : r.value));

test('기본 사칙연산·괄호·거듭제곱·쉼표 숫자', () => {
  assert.deepEqual(vals('1 + 2 * 3\n(1 + 2) * 3\n2 ^ 3 ^ 2\n12,500 * 2\n10 / 4\n-3 + 5'), [7, 9, 512, 25000, 2.5, 2]);
});

test('변수·한글 이름·만/억 단위·기호', () => {
  const r = calcLines('단가 = 12,500\n수량 = 30\n단가 * 수량 * 1.1\n3만 + 1.2억\n6 × 7 ÷ 2');
  assert.equal(r[0].name, '단가');
  assert.deepEqual(r.map((x) => x.value), [12500, 30, 412500.00000000006, 120030000, 21]);
  assert.equal(formatNumber(r[2].value), '412,500');
});

test('퍼센트: 더하기·빼기는 앞 값의 %, 곱하기는 비율', () => {
  assert.deepEqual(vals('200,000 + 10%\n200,000 - 10%\n200,000 * 10%\n50%'), [220000, 180000, 20000, 0.5]);
});

test('합계·평균·이전: 빈 줄에서 새로 시작, 합계 줄은 다시 안 더함', () => {
  const r = vals('자재비\n100\n200\n합계\n평균\n\n5\nsum\nprev * 2');
  assert.deepEqual(r, [null, 100, 200, 300, 150, null, 5, 5, 10]);
});

test('함수·주석·제목 줄', () => {
  assert.deepEqual(vals('round(10 / 3, 2)  # 소수 둘째\n반올림(2.5)\nmax(1, 7, 3) // 큰 값\n견적 계산\n# 메모만'), [3.33, 3, 7, null, null]);
});

test('오류는 그 줄만, 아래 줄은 계속', () => {
  const r = calcLines('a = 1 / 0\n없는값 + 1\n(1 + 2\n2 3\n1 + 1');
  assert.match(r[0].error, /0으로/);
  assert.match(r[1].error, /정해지지/);
  assert.match(r[2].error, /괄호/);
  assert.match(r[3].error, /연산자/);
  assert.equal(r[4].value, 2);
});
