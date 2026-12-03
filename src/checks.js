// checks.js - rules on the values read for one item. A leaf module.

const FIELD_OPS = ['not-empty', 'number', 'gt', 'gte', 'lt', 'lte', 'eq', 'contains', 'matches'];
const OPS_WITHOUT_VALUE = ['not-empty', 'number'];
const COMPARE = {
  gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b,
};
// A pattern is run against page text. A pattern that backtracks without end would stall the
// whole process (no timer fires meanwhile), so it runs under a time limit in its own context.
const MATCHED_CHARS = 2000;
const MATCH_LIMIT_MS = 100;
const vm = require('node:vm');

// true / false, or null when the pattern ran out of time.
function matchesInTime(pattern, text) {
  try {
    return vm.runInNewContext('new RegExp(pattern, "u").test(text)', { pattern, text }, { timeout: MATCH_LIMIT_MS });
  } catch (err) {
    if (err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return null;
    throw err;
  }
}

// The number a value shows: "₹ 1,234.50", "-3%", "$12", "12,5". null for anything with words
// in it. Separators: when both appear, the last one is the decimal mark ("1.234,50" and
// "1,234.50" are both read right). A lone comma is a decimal mark when 1-2 digits follow it
// ("12,5"), and groups thousands when exactly 3 follow ("1,234").
function numberIn(text) {
  const plain = String(text).replace(/[\s\u00a0]/g, '').replace(/^([-+−]?)\p{Sc}/u, '$1').replace(/(\p{Sc}|%)$/u, '')
    .replace(/^\p{Sc}/u, '').replace('−', '-');
  let digits = plain;
  if (plain.includes(',')) {
    if (plain.includes('.')) {
      digits = plain.lastIndexOf('.') > plain.lastIndexOf(',') ? plain.replace(/,/g, '') : plain.replace(/\./g, '').replace(',', '.');
    } else if (/^[-+]?\d{1,3}(,\d{3})+$/.test(plain)) digits = plain.replace(/,/g, '');
    else if (/^[-+]?\d+,\d{1,2}$/.test(plain)) digits = plain.replace(',', '.');
    else return null;
  }
  return /^[-+]?(\d+(\.\d+)?|\.\d+)$/.test(digits) ? Number(digits) : null;
}

// Why the field fails the check, or null when it passes.
function fieldProblem({ field, op, value }, record) {
  const actual = record && Object.hasOwn(record, field) ? record[field] : undefined;
  const named = `field "${field}"`;
  if (actual === undefined) return `${named} has not been read for this item`;
  const text = actual === null ? '' : String(actual);
  const got = `got ${JSON.stringify(actual)}`;
  if (op === 'not-empty') return text.trim() ? null : `${named} is empty`;
  if (op === 'eq') return text === String(value) ? null : `${named} should be ${JSON.stringify(String(value))}, ${got}`;
  if (op === 'contains') return text.includes(String(value)) ? null : `${named} should contain ${JSON.stringify(String(value))}, ${got}`;
  if (op === 'matches') {
    const matched = matchesInTime(String(value), text.slice(0, MATCHED_CHARS));
    if (matched === null) return `${named}: the pattern /${value}/ took longer than ${MATCH_LIMIT_MS} ms to test (too much backtracking); write it more simply`;
    return matched ? null : `${named} should match /${value}/, ${got}`;
  }
  const number = numberIn(text);
  if (number === null) return `${named} should be a number, ${got}`;
  if (op === 'number') return null;
  const words = { gt: 'more than', gte: 'at least', lt: 'less than', lte: 'at most' };
  return COMPARE[op](number, numberIn(value)) ? null : `${named} should be ${words[op]} ${value}, ${got}`;
}

// What is wrong with the way a field check is written.
function fieldCheckErrors({ field, op, value }) {
  const errors = [];
  if (typeof field !== 'string' || !field) errors.push('needs a "field" name');
  if (!FIELD_OPS.includes(op)) errors.push(`needs "op": ${FIELD_OPS.join(', ')}`);
  else if (!OPS_WITHOUT_VALUE.includes(op)) {
    if (value === undefined || value === '') errors.push(`"${op}" needs a "value"`);
    else if (COMPARE[op] && numberIn(value) === null) errors.push(`"${op}" needs a number as "value"`);
    else if (op === 'matches') {
      try { new RegExp(String(value), 'u'); } catch { errors.push(`"value" is not a valid pattern: ${JSON.stringify(value)}`); }
    }
  }
  return errors;
}

module.exports = { fieldProblem, fieldCheckErrors, numberIn };
