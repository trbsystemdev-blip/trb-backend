const test = require('node:test');
const assert = require('node:assert');
const pay = require('../lib/attendancePay');

// 既存のドライバー用ルール（api/index.jsのcalcWorkMinと同じ）
const calcWorkMin = (t) => (t <= 360 ? Math.max(0, t) : Math.max(0, t - 60));

test('ガイドは打刻時間ではなく1ツアー＝4時間で計算する', () => {
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 210, calcWorkMin }), { workMinutes: 240, tourCount: 1 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 360, calcWorkMin }), { workMinutes: 240, tourCount: 1 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 390, calcWorkMin }), { workMinutes: 480, tourCount: 2 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 600, calcWorkMin }), { workMinutes: 480, tourCount: 2 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 0, calcWorkMin }), { workMinutes: 0, tourCount: 0 });
});

test('管理者が確定したツアー数は自動判定より優先する', () => {
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 600, manualTourCount: 1, calcWorkMin }), { workMinutes: 240, tourCount: 1 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 120, manualTourCount: 3, calcWorkMin }), { workMinutes: 720, tourCount: 3 });
});

test('ドライバーの計算は従来どおり（6時間超は休憩60分控除）', () => {
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'メインドライバー', spanMinutes: 360, calcWorkMin }), { workMinutes: 360, tourCount: null });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'サブドライバー', spanMinutes: 540, calcWorkMin }), { workMinutes: 480, tourCount: null });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'サブドライバー', spanMinutes: 540, manualTourCount: 1, calcWorkMin }), { workMinutes: 480, tourCount: null });
});

test('交通費は人ごとの基本額、未設定なら一律500円', () => {
  assert.strictEqual(pay.resolveTransportFee(753), 753);
  assert.strictEqual(pay.resolveTransportFee(0), 0);
  assert.strictEqual(pay.resolveTransportFee(null), 500);
  assert.strictEqual(pay.resolveTransportFee(undefined), 500);
});

test('交通費・ツアー数・口コミ件数の入力を検証する', () => {
  assert.deepStrictEqual(pay.normalizeTransportFeeInput('1,000'), { ok: true, value: 1000 });
  assert.deepStrictEqual(pay.normalizeTransportFeeInput('753円'), { ok: true, value: 753 });
  assert.deepStrictEqual(pay.normalizeTransportFeeInput('', { allowEmpty: true }), { ok: true, value: null });
  assert.strictEqual(pay.normalizeTransportFeeInput('').ok, false);
  assert.strictEqual(pay.normalizeTransportFeeInput('-5').ok, false);
  assert.strictEqual(pay.normalizeTransportFeeInput('100001').ok, false);
  assert.deepStrictEqual(pay.normalizeTourCountInput('2'), { ok: true, value: 2 });
  assert.strictEqual(pay.normalizeTourCountInput('4').ok, false);
  assert.deepStrictEqual(pay.normalizeReviewCountInput(7), { ok: true, value: 7 });
  assert.strictEqual(pay.normalizeReviewCountInput('1.5').ok, false);
  assert.strictEqual(pay.normalizeYmInput('202612'), '2026-12');
  assert.strictEqual(pay.normalizeYmInput('2026-12'), '2026-12');
  assert.strictEqual(pay.normalizeYmInput('2026-13'), null);
});

test('日給と口コミ加算の計算', () => {
  // ガイド：2ツアー（8h）× 時給1,200円 ＋ 交通費753円
  assert.strictEqual(pay.calcDayPay({ workMinutes: 480, hourlyWage: 1200, transportation: 753 }).dayPay, 10353);
  // リザーブ単独日は交通費0
  assert.strictEqual(pay.calcDayPay({ workMinutes: 0, hourlyWage: 1200, rainAllowance: 3000, transportation: 500, reserveOnly: true }).dayPay, 3000);
  assert.strictEqual(pay.calcReviewBonus(7), 3500);
  assert.strictEqual(pay.calcReviewBonus(0), 0);
  assert.strictEqual(pay.formatWorkHours(480, 2), '2ツアー（8h0m）');
  assert.strictEqual(pay.formatWorkHours(450, null), '7h30m');
});
