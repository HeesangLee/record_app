// ```calc 블록 계산기 — 줄마다 식을 계산해 결과를 돌려준다 (eval 을 쓰지 않는 작은 파서, 편집기와 따로 시험 가능)
//
//  단가 = 12,500          → 변수 (이름: 한글·영문·숫자·_)
//  수량 = 30
//  단가 * 수량 * 1.1      → 412,500
//  3만 + 1.2억            → 만·억 단위
//  200,000 + 10%          → 220,000 (더하기·빼기의 %는 앞 값의 %)
//  합계 / sum             → 바로 위 빈 줄 이후 결과의 합 (평균 / avg, 이전 / prev = 바로 위 결과)
//  round(x, 2) floor ceil abs min max sqrt / 반올림 올림 내림
//  # 또는 // 뒤는 주석, 숫자·식이 없는 줄은 제목으로 봄
// md 에는 식만 저장하고 결과는 화면에만 보인다.

const FUNCS = {
  round: (x, n = 0) => { const f = 10 ** n; return Math.round(x * f) / f; },
  floor: (x, n = 0) => { const f = 10 ** n; return Math.floor(x * f) / f; },
  ceil: (x, n = 0) => { const f = 10 ** n; return Math.ceil(x * f) / f; },
  abs: Math.abs, sqrt: Math.sqrt,
  min: (...a) => Math.min(...a), max: (...a) => Math.max(...a),
};
FUNCS['반올림'] = FUNCS.round; FUNCS['내림'] = FUNCS.floor; FUNCS['올림'] = FUNCS.ceil;
FUNCS['최소'] = FUNCS.min; FUNCS['최대'] = FUNCS.max;
const AGG = { sum: 'sum', '합계': 'sum', total: 'sum', avg: 'avg', '평균': 'avg', prev: 'prev', '이전': 'prev', ans: 'prev' };
const UNITS = { '만': 1e4, '억': 1e8, '조': 1e12 };

class CalcError extends Error {}

function tokenize(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    // 쉼표는 세 자리마다일 때만 숫자의 일부 (round(10, 2) 의 쉼표는 함수 인수 구분)
    const num = /^(\d{1,3}(?:,\d{3})+(?!\d)(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:\s*([만억조]))?(%)?/.exec(s.slice(i));
    if (num) {
      let v = Number(num[1].replace(/,/g, ''));
      if (num[2]) v *= UNITS[num[2]];
      out.push({ t: 'num', v, pct: !!num[3] });
      i += num[0].length;
      continue;
    }
    const id = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(s.slice(i));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = { '×': '*', '÷': '/', '−': '-', '**': '^' }[s.slice(i, i + 2)] || { '×': '*', '÷': '/', '−': '-' }[c] || c;
    if ('+-*/^(),'.includes(op)) { out.push({ t: op }); i += s.slice(i, i + 2) === '**' ? 2 : 1; continue; }
    throw new CalcError(`알 수 없는 글자 "${c}"`);
  }
  return out;
}

function parse(tokens, env) {
  let p = 0;
  const peek = () => tokens[p];
  const eat = (t) => { if (peek()?.t !== t) throw new CalcError(t === ')' ? '괄호가 닫히지 않았습니다' : `"${t}"가 필요합니다`); p++; };
  // 반환: { v, pct } — pct 는 '10%' 같은 글자 그대로의 퍼센트 (더하기·빼기에서 앞 값의 %로 씀)
  function expr() {
    let a = term();
    while (peek() && (peek().t === '+' || peek().t === '-')) {
      const op = tokens[p++].t;
      const b = term();
      const bv = b.pct ? a.v * b.v : b.v;
      a = { v: op === '+' ? a.v + bv : a.v - bv };
    }
    return a;
  }
  function term() {
    let a = power();
    while (peek() && (peek().t === '*' || peek().t === '/' || (peek().t === '(' ) || peek().t === 'id' || peek().t === 'num')) {
      // 2(3+4) · 2단가 같은 곱하기 생략은 받지 않음 (헷갈림) → 오류
      if (peek().t !== '*' && peek().t !== '/') throw new CalcError('연산자가 빠졌습니다');
      const op = tokens[p++].t;
      const b = power();
      if (op === '/' && b.v === 0) throw new CalcError('0으로 나눌 수 없습니다');
      a = { v: op === '*' ? a.v * b.v : a.v / b.v };
    }
    return a;
  }
  function power() {
    const a = unary();
    if (peek()?.t === '^') { p++; const b = power(); return { v: a.v ** b.v }; }
    return a;
  }
  function unary() {
    if (peek()?.t === '-') { p++; const a = unary(); return { v: -a.v, pct: a.pct }; }
    if (peek()?.t === '+') { p++; return unary(); }
    return primary();
  }
  function primary() {
    const tk = peek();
    if (!tk) throw new CalcError('식이 끝나지 않았습니다');
    if (tk.t === 'num') { p++; return { v: tk.pct ? tk.v / 100 : tk.v, pct: tk.pct }; }
    if (tk.t === '(') { p++; const a = expr(); eat(')'); return { v: a.v }; }
    if (tk.t === 'id') {
      p++;
      const name = tk.v;
      if (peek()?.t === '(') {
        const fn = FUNCS[name.toLowerCase()] || FUNCS[name];
        if (!fn) throw new CalcError(`모르는 함수 "${name}"`);
        p++;
        const args = [];
        if (peek()?.t !== ')') { args.push(expr().v); while (peek()?.t === ',') { p++; args.push(expr().v); } }
        eat(')');
        return { v: fn(...args) };
      }
      const agg = AGG[name.toLowerCase()] || AGG[name];
      if (agg) {
        const vals = env.block;
        if (agg === 'prev') { if (env.prev == null) throw new CalcError('위에 결과가 없습니다'); return { v: env.prev }; }
        if (!vals.length) throw new CalcError('위에 더할 결과가 없습니다');
        const s = vals.reduce((x, y) => x + y, 0);
        return { v: agg === 'sum' ? s : s / vals.length };
      }
      if (Object.prototype.hasOwnProperty.call(env.vars, name)) return { v: env.vars[name] };
      throw new CalcError(`"${name}"이(가) 정해지지 않았습니다`);
    }
    throw new CalcError(`"${tk.t}" 자리가 이상합니다`);
  }
  const r = expr();
  if (p < tokens.length) throw new CalcError(tokens[p].t === ')' ? '여는 괄호가 없습니다' : '식 뒤에 남은 글자가 있습니다');
  return r.v;
}

/** 결과 숫자를 보기 좋게: 천 단위 쉼표, 소수 6자리까지 (부동소수 오차 정리) */
export function formatNumber(v) {
  if (!Number.isFinite(v)) return String(v);
  const x = Number(v.toPrecision(12));
  return x.toLocaleString('ko-KR', { maximumFractionDigits: 6 });
}

/**
 * 블록 전체를 계산한다. 반환: 줄마다 { text, name, value(숫자|null), error(글|''), kind: 'calc'|'label'|'empty' }
 * 결과는 그 아래 줄에서 변수(이름 = 식)·합계·이전으로 쓸 수 있다. 빈 줄을 만나면 합계 범위를 새로 시작한다.
 */
export function calcLines(src) {
  const env = { vars: {}, block: [], prev: null };
  return String(src || '').split('\n').map((raw) => {
    const text = raw;
    const body = raw.replace(/(^|\s)(#|\/\/).*$/, '').trim();
    if (!body) {
      if (!raw.trim()) env.block = [];
      return { text, name: '', value: null, error: '', kind: raw.trim() ? 'label' : 'empty' };
    }
    const asg = /^([\p{L}_][\p{L}\p{N}_]*)\s*=\s*(.+)$/u.exec(body);
    const exprText = asg ? asg[2] : body;
    // 숫자·연산자가 하나도 없고 변수·함수도 아니면 제목 줄로 본다 (예: "자재비")
    let tokens;
    try { tokens = tokenize(exprText); } catch (e) {
      if (!/[\d+\-*/^()%×÷]/.test(exprText)) return { text, name: '', value: null, error: '', kind: 'label' };
      return { text, name: asg?.[1] || '', value: null, error: e.message, kind: 'calc' };
    }
    const onlyWords = tokens.every((t) => t.t === 'id') && tokens.length > 0;
    if (onlyWords && !(tokens.length === 1 && (AGG[tokens[0].v.toLowerCase()] || AGG[tokens[0].v] || env.vars[tokens[0].v] != null))) {
      return { text, name: '', value: null, error: '', kind: 'label' };
    }
    try {
      const v = parse(tokens, env);
      if (!Number.isFinite(v)) throw new CalcError('계산할 수 없는 값입니다');
      if (asg) env.vars[asg[1]] = v;
      const isAgg = tokens.length === 1 && tokens[0].t === 'id' && (AGG[tokens[0].v.toLowerCase()] || AGG[tokens[0].v]);
      if (!isAgg) env.block.push(v); // 합계 줄 자신은 다음 합계에 다시 더하지 않는다
      env.prev = v;
      return { text, name: asg?.[1] || '', value: v, error: '', kind: 'calc' };
    } catch (e) {
      if (!(e instanceof CalcError)) throw e;
      return { text, name: asg?.[1] || '', value: null, error: e.message, kind: 'calc' };
    }
  });
}
