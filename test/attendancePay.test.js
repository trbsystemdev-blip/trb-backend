const test = require('node:test');
const assert = require('node:assert');
const pay = require('../lib/attendancePay');

// 既存のドライバー用ルール（api/index.jsのcalcWorkMinと同じ）
const calcWorkMin = (t) => (t <= 360 ? Math.max(0, t) : Math.max(0, t - 60));

test('ガイドは打刻時間ではなく1ツアー＝4時間で計算する', () => {
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 210, calcWorkMin }), { workMinutes: 240, tourCount: 1, nightTourCount: 0, extraMinutes: 0 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 360, calcWorkMin }), { workMinutes: 240, tourCount: 1, nightTourCount: 0, extraMinutes: 0 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 390, calcWorkMin }), { workMinutes: 480, tourCount: 2, nightTourCount: 0, extraMinutes: 0 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 600, calcWorkMin }), { workMinutes: 480, tourCount: 2, nightTourCount: 0, extraMinutes: 0 });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 0, calcWorkMin }), { workMinutes: 0, tourCount: 0, nightTourCount: 0, extraMinutes: 0 });
});

test('管理者が確定した内訳（昼・ナイト・ツアー以外）は自動判定より優先する', () => {
  // 午前・午後・ナイトの3回＝10時間30分
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 780, manual: { dayTours: 2, nightTours: 1, extraMinutes: 0 }, calcWorkMin }),
    { workMinutes: 630, tourCount: 2, nightTourCount: 1, extraMinutes: 0 });
  // 昼1回＋ナイト1回＝6時間30分
  assert.strictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 510, manual: { dayTours: 1, nightTours: 1 }, calcWorkMin }).workMinutes, 390);
  // ナイトのみ＋引き継ぎ45分
  assert.strictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 200, manual: { dayTours: 0, nightTours: 1, extraMinutes: 45 }, calcWorkMin }).workMinutes, 195);
  // 昼2回＋引き継ぎ1時間30分
  assert.strictEqual(pay.calcWorkForRole({ role: 'ガイド', spanMinutes: 600, manual: { dayTours: 2, nightTours: 0, extraMinutes: 90 }, calcWorkMin }).workMinutes, 570);
});

test('勤怠行から確定済みの内訳を取り出す', () => {
  assert.strictEqual(pay.manualGuideBreakdownFromRecord({ tour_count: 2, tour_count_manual: false }), null);
  assert.deepStrictEqual(pay.manualGuideBreakdownFromRecord({ tour_count: 2, night_tour_count: 1, extra_minutes: 30, tour_count_manual: true }), { dayTours: 2, nightTours: 1, extraMinutes: 30 });
  assert.deepStrictEqual(pay.manualGuideBreakdownFromRecord({ tour_count: 1, night_tour_count: null, extra_minutes: null, tour_count_manual: true }), { dayTours: 1, nightTours: 0, extraMinutes: 0 });
});

test('ナイト回数とツアー以外の時間の入力を検証する', () => {
  assert.deepStrictEqual(pay.normalizeNightTourCountInput('1'), { ok: true, value: 1 });
  assert.strictEqual(pay.normalizeNightTourCountInput('3').ok, false);
  assert.deepStrictEqual(pay.normalizeExtraMinutesInput('1:30'), { ok: true, value: 90 });
  assert.deepStrictEqual(pay.normalizeExtraMinutesInput('0:45'), { ok: true, value: 45 });
  assert.deepStrictEqual(pay.normalizeExtraMinutesInput('90'), { ok: true, value: 90 });
  assert.deepStrictEqual(pay.normalizeExtraMinutesInput('0:00'), { ok: true, value: 0 });
  assert.strictEqual(pay.normalizeExtraMinutesInput('1:75').ok, false);
  assert.strictEqual(pay.normalizeExtraMinutesInput('13:00').ok, false);
});

test('ドライバーの計算は従来どおり（6時間超は休憩60分控除）', () => {
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'メインドライバー', spanMinutes: 360, calcWorkMin }), { workMinutes: 360, tourCount: null, nightTourCount: null, extraMinutes: null });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'サブドライバー', spanMinutes: 540, calcWorkMin }), { workMinutes: 480, tourCount: null, nightTourCount: null, extraMinutes: null });
  assert.deepStrictEqual(pay.calcWorkForRole({ role: 'サブドライバー', spanMinutes: 540, manualTourCount: 1, calcWorkMin }), { workMinutes: 480, tourCount: null, nightTourCount: null, extraMinutes: null });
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
  assert.strictEqual(pay.formatWorkHours(480, { dayTours: 2, nightTours: 0, extraMinutes: 0 }), '昼2（8h0m）');
  assert.strictEqual(pay.formatWorkHours(720, { dayTours: 2, nightTours: 1, extraMinutes: 90 }), '昼2・ナイト1・他1h30m（12h0m）');
  assert.strictEqual(pay.formatWorkHours(450, null), '7h30m');
});

test('ナイトツアー（18:00開始）を退勤時刻から自動判定する', () => {
  const work = (inT, outT) => {
    const w = pay.calcWorkForRole({ role: 'ガイド', inTime: inT, outTime: outT, calcWorkMin });
    return [w.tourCount, w.nightTourCount, w.workMinutes];
  };
  // 午前・午後・ナイト：10時間30分
  assert.deepStrictEqual(work('09:00', '20:30'), [2, 1, 630]);
  // 午後・ナイト：6時間30分
  assert.deepStrictEqual(work('13:00', '20:30'), [1, 1, 390]);
  // ナイトだけ：2時間30分
  assert.deepStrictEqual(work('17:30', '20:30'), [0, 1, 150]);
  // 午前・午後だけで18時を少し過ぎて退勤：ナイトと数えない（8時間）
  assert.deepStrictEqual(work('09:00', '18:00'), [2, 0, 480]);
  assert.deepStrictEqual(work('09:00', '19:00'), [2, 0, 480]);
  // 午後だけで18時台に退勤：ナイトと数えない（4時間）
  assert.deepStrictEqual(work('13:00', '18:30'), [1, 0, 240]);
  // 判定の境目：19:30以降の退勤はナイトあり
  assert.deepStrictEqual(work('09:00', '19:30'), [2, 1, 630]);
  // 午前だけ
  assert.deepStrictEqual(work('09:00', '13:00'), [1, 0, 240]);
  // 管理者が確定した日は時刻より優先
  assert.strictEqual(pay.calcWorkForRole({ role: 'ガイド', inTime: '09:00', outTime: '20:30', manual: { dayTours: 1, nightTours: 1, extraMinutes: 0 }, calcWorkMin }).workMinutes, 390);
  // ドライバーは時刻があっても従来どおり
  assert.strictEqual(pay.calcWorkForRole({ role: 'メインドライバー', spanMinutes: 690, inTime: '09:00', outTime: '20:30', calcWorkMin }).workMinutes, 630);
});
