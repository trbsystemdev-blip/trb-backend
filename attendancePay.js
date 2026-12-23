'use strict';

// 勤怠の支給計算をまとめたモジュール。
// ドライバーは従来どおり「打刻の見なし時間（6時間超は休憩60分控除）× 時給」。
// ガイドは打刻はドライバーと同じだが、支給の時間は「1ツアー＝4時間」の枠で数える。

const GUIDE_ROLE = 'ガイド';
const GUIDE_TOUR_MINUTES = 240; // 昼ツアー（午前・午後）1回＝4時間
const GUIDE_NIGHT_TOUR_MINUTES = 150; // ナイトツアー1回＝2時間30分
// 出勤〜退勤（見なし時刻）がこの分数を超えたら午前・午後の2ツアーとみなす。
const GUIDE_SECOND_TOUR_THRESHOLD_MINUTES = 360;
const GUIDE_AUTO_MAX_TOURS = 2;
// ナイトツアーは18:00開始。退勤（見なし時刻）がこの時刻以降ならナイト1回と自動判定する。
// 開始時刻ちょうどではなく90分後にしているのは、昼ツアーの後に18時を少し過ぎて退勤した日を
// ナイトと数えないため。
const GUIDE_NIGHT_TOUR_START = '18:00';
const GUIDE_NIGHT_DETECT_CLOCK_OUT = '19:30';
// ナイトのある日、出勤〜18:00がこれ未満なら昼ツアーは無し（ナイトだけの日）とみなす。
const GUIDE_MIN_DAY_TOUR_SPAN_MINUTES = 120;
// 管理者の手修正で入力できる回数・時間の上限（例外日のための余裕）。
const GUIDE_MANUAL_MAX_TOURS = 3;
const GUIDE_MANUAL_MAX_NIGHT_TOURS = 2;
const GUIDE_MAX_EXTRA_MINUTES = 720; // ツアー以外の仕事（引き継ぎ等）の実時間
const REVIEW_BONUS_YEN = 500; // お客様レビュー1件あたり
const DEFAULT_TRANSPORT_FEE = 500; // 従来の一律交通費
const MAX_TRANSPORT_FEE = 100000;
const MAX_REVIEW_COUNT = 1000;

function isGuideRoleName(role) {
  return role === GUIDE_ROLE;
}

// 見なし出退勤の差（分）からガイドのツアー数を自動判定する。
function guideToursFromSpan(spanMinutes) {
  const span = Number(spanMinutes);
  if (!Number.isFinite(span) || span <= 0) return 0;
  return span > GUIDE_SECOND_TOUR_THRESHOLD_MINUTES ? GUIDE_AUTO_MAX_TOURS : 1;
}

function hhmmToMinutes(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// 見なし出退勤時刻（HH:mm）からガイドの回数を自動判定する。
// ・退勤が19:30以降 → ナイト1回。昼ツアーは「出勤〜18:00」の長さで数える
//   （2時間未満＝0回、6時間以下＝1回、6時間超＝2回）。
// ・退勤が19:30より前 → ナイト0回。昼ツアーは従来どおり「出勤〜退勤」で数える。
function guideAutoBreakdown(inTime, outTime) {
  const inMin = hhmmToMinutes(inTime);
  const outMin = hhmmToMinutes(outTime);
  if (inMin === null || outMin === null || outMin <= inMin) return { dayTours: 0, nightTours: 0, extraMinutes: 0 };
  if (outMin >= hhmmToMinutes(GUIDE_NIGHT_DETECT_CLOCK_OUT)) {
    const daySpan = hhmmToMinutes(GUIDE_NIGHT_TOUR_START) - inMin;
    const dayTours = daySpan < GUIDE_MIN_DAY_TOUR_SPAN_MINUTES ? 0 : guideToursFromSpan(daySpan);
    return { dayTours, nightTours: 1, extraMinutes: 0 };
  }
  return { dayTours: guideToursFromSpan(outMin - inMin), nightTours: 0, extraMinutes: 0 };
}

// ガイドの支給時間＝昼ツアー×4時間＋ナイト×2時間30分＋ツアー以外の実時間
function guideWorkMinutes({ dayTours = 0, nightTours = 0, extraMinutes = 0 }) {
  return dayTours * GUIDE_TOUR_MINUTES + nightTours * GUIDE_NIGHT_TOUR_MINUTES + extraMinutes;
}

// 勤怠行から、管理者が確定したガイドの内訳を取り出す（未確定ならnull）。
function manualGuideBreakdownFromRecord(rec) {
  if (!rec || rec.tour_count_manual !== true || !Number.isInteger(rec.tour_count)) return null;
  return {
    dayTours: rec.tour_count,
    nightTours: Number.isInteger(rec.night_tour_count) ? rec.night_tour_count : 0,
    extraMinutes: Number.isInteger(rec.extra_minutes) ? rec.extra_minutes : 0
  };
}

// 役職に応じて支給対象の勤務分数を決める。
// calcWorkMin はドライバー用の既存関数（休憩控除ルール）を渡す。
// manual（{ dayTours, nightTours, extraMinutes }）があれば、管理者が確定した内訳として優先する。
// 自動判定は昼・ナイトの回数（inTime/outTimeがあれば時刻で判定）。ツアー以外の時間は管理者が入力する。
function calcWorkForRole({ role, spanMinutes, inTime = null, outTime = null, manual = null, calcWorkMin }) {
  if (isGuideRoleName(role)) {
    let breakdown;
    if (manual) {
      breakdown = { dayTours: manual.dayTours || 0, nightTours: manual.nightTours || 0, extraMinutes: manual.extraMinutes || 0 };
    } else if (inTime && outTime) {
      breakdown = guideAutoBreakdown(inTime, outTime);
    } else {
      breakdown = { dayTours: guideToursFromSpan(spanMinutes), nightTours: 0, extraMinutes: 0 };
    }
    return {
      workMinutes: guideWorkMinutes(breakdown),
      tourCount: breakdown.dayTours,
      nightTourCount: breakdown.nightTours,
      extraMinutes: breakdown.extraMinutes
    };
  }
  return { workMinutes: calcWorkMin(spanMinutes), tourCount: null, nightTourCount: null, extraMinutes: null };
}

// 人ごとの基本交通費。未設定なら従来の一律額を使う。
function resolveTransportFee(userTransportFee) {
  return Number.isInteger(userTransportFee) && userTransportFee >= 0
    ? userTransportFee
    : DEFAULT_TRANSPORT_FEE;
}

function parseIntegerInRange(value, min, max) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().replace(/[,，円]/g, '');
  if (!/^\d+$/.test(text)) return null;
  const n = parseInt(text, 10);
  if (n < min || n > max) return null;
  return n;
}

// 管理画面からの交通費入力。空欄は「未設定（一律額を使う）」として null を返す。
function normalizeTransportFeeInput(value, { allowEmpty = false } = {}) {
  if (allowEmpty && (value === null || value === undefined || String(value).trim() === '')) {
    return { ok: true, value: null };
  }
  const n = parseIntegerInRange(value, 0, MAX_TRANSPORT_FEE);
  if (n === null) return { ok: false, error: `交通費は0〜${MAX_TRANSPORT_FEE}円の整数で入力してください。` };
  return { ok: true, value: n };
}

function normalizeTourCountInput(value) {
  const n = parseIntegerInRange(value, 0, GUIDE_MANUAL_MAX_TOURS);
  if (n === null) return { ok: false, error: `ツアー数は0〜${GUIDE_MANUAL_MAX_TOURS}の整数で入力してください。` };
  return { ok: true, value: n };
}

function normalizeNightTourCountInput(value) {
  const n = parseIntegerInRange(value, 0, GUIDE_MANUAL_MAX_NIGHT_TOURS);
  if (n === null) return { ok: false, error: `ナイトツアー数は0〜${GUIDE_MANUAL_MAX_NIGHT_TOURS}の整数で入力してください。` };
  return { ok: true, value: n };
}

// ツアー以外の時間。「1:30」（時間:分）または分の数字（90）で受け付ける。
function normalizeExtraMinutesInput(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  let n = null;
  const hm = text.match(/^(\d{1,2})[:：]([0-5]\d)$/);
  if (hm) n = parseInt(hm[1], 10) * 60 + parseInt(hm[2], 10);
  else if (/^\d+$/.test(text)) n = parseInt(text, 10);
  if (n === null || n > GUIDE_MAX_EXTRA_MINUTES) {
    return { ok: false, error: 'ツアー以外の時間は「1:30」のような時間:分、または分（例：90）で、12時間以内で入力してください。' };
  }
  return { ok: true, value: n };
}

function normalizeReviewCountInput(value) {
  const n = parseIntegerInRange(value, 0, MAX_REVIEW_COUNT);
  if (n === null) return { ok: false, error: `口コミ件数は0〜${MAX_REVIEW_COUNT}の整数で入力してください。` };
  return { ok: true, value: n };
}

function normalizeYmInput(ym) {
  const clean = String(ym || '').replace(/-/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const month = parseInt(clean.substring(4, 6), 10);
  if (month < 1 || month > 12) return null;
  return `${clean.substring(0, 4)}-${clean.substring(4, 6)}`;
}

// 1日分の支給額。リザーブ単独日は交通費0。
function calcDayPay({ workMinutes, hourlyWage, penalty, rainAllowance, transportation, reserveOnly }) {
  const wMin = workMinutes || 0;
  const basePay = Math.round((wMin / 60) * (hourlyWage || 0));
  const pen = penalty || 0;
  const rain = rainAllowance || 0;
  const transport = reserveOnly ? 0 : (transportation || 0);
  return { basePay, penalty: pen, rain, transport, dayPay: basePay + pen + rain + transport };
}

function calcReviewBonus(reviewCount) {
  const n = Number.isInteger(reviewCount) && reviewCount > 0 ? reviewCount : 0;
  return n * REVIEW_BONUS_YEN;
}

function formatMinutes(min) {
  const m = min || 0;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

// guide が null ならドライバー表示。guide は { dayTours, nightTours, extraMinutes }。
function formatWorkHours(workMinutes, guide = null) {
  const wMin = workMinutes || 0;
  const hm = wMin ? `${Math.floor(wMin / 60)}h${wMin % 60}m` : '-';
  if (!guide) return hm;
  const parts = [`昼${guide.dayTours || 0}`];
  if (guide.nightTours) parts.push(`ナイト${guide.nightTours}`);
  if (guide.extraMinutes) parts.push(`他${formatMinutes(guide.extraMinutes)}`);
  return `${parts.join('・')}（${hm}）`;
}

module.exports = {
  GUIDE_ROLE,
  GUIDE_TOUR_MINUTES,
  GUIDE_NIGHT_TOUR_MINUTES,
  GUIDE_MANUAL_MAX_NIGHT_TOURS,
  GUIDE_MAX_EXTRA_MINUTES,
  GUIDE_SECOND_TOUR_THRESHOLD_MINUTES,
  GUIDE_AUTO_MAX_TOURS,
  GUIDE_MANUAL_MAX_TOURS,
  REVIEW_BONUS_YEN,
  DEFAULT_TRANSPORT_FEE,
  isGuideRoleName,
  guideToursFromSpan,
  guideAutoBreakdown,
  GUIDE_NIGHT_TOUR_START,
  GUIDE_NIGHT_DETECT_CLOCK_OUT,
  calcWorkForRole,
  guideWorkMinutes,
  manualGuideBreakdownFromRecord,
  normalizeNightTourCountInput,
  normalizeExtraMinutesInput,
  formatMinutes,
  resolveTransportFee,
  normalizeTransportFeeInput,
  normalizeTourCountInput,
  normalizeReviewCountInput,
  normalizeYmInput,
  calcDayPay,
  calcReviewBonus,
  formatWorkHours
};
