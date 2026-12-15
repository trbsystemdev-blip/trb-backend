'use strict';

// 勤怠の支給計算をまとめたモジュール。
// ドライバーは従来どおり「打刻の見なし時間（6時間超は休憩60分控除）× 時給」。
// ガイドは打刻はドライバーと同じだが、支給の時間は「1ツアー＝4時間」の枠で数える。

const GUIDE_ROLE = 'ガイド';
const GUIDE_TOUR_MINUTES = 240; // 1ツアー＝4時間
// 出勤〜退勤（見なし時刻）がこの分数を超えたら午前・午後の2ツアーとみなす。
const GUIDE_SECOND_TOUR_THRESHOLD_MINUTES = 360;
const GUIDE_AUTO_MAX_TOURS = 2;
// 管理者の手修正で入力できるツアー数の上限（例外日のための余裕）。
const GUIDE_MANUAL_MAX_TOURS = 3;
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

// 役職に応じて支給対象の勤務分数を決める。
// calcWorkMin はドライバー用の既存関数（休憩控除ルール）を渡す。
// manualTourCount が数値なら、管理者が確定したツアー数として優先する。
function calcWorkForRole({ role, spanMinutes, manualTourCount = null, calcWorkMin }) {
  if (isGuideRoleName(role)) {
    const tourCount = Number.isInteger(manualTourCount)
      ? manualTourCount
      : guideToursFromSpan(spanMinutes);
    return { workMinutes: tourCount * GUIDE_TOUR_MINUTES, tourCount };
  }
  return { workMinutes: calcWorkMin(spanMinutes), tourCount: null };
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

function formatWorkHours(workMinutes, tourCount) {
  const wMin = workMinutes || 0;
  const hm = wMin ? `${Math.floor(wMin / 60)}h${wMin % 60}m` : '-';
  if (Number.isInteger(tourCount)) return `${tourCount}ツアー（${hm}）`;
  return hm;
}

module.exports = {
  GUIDE_ROLE,
  GUIDE_TOUR_MINUTES,
  GUIDE_SECOND_TOUR_THRESHOLD_MINUTES,
  GUIDE_AUTO_MAX_TOURS,
  GUIDE_MANUAL_MAX_TOURS,
  REVIEW_BONUS_YEN,
  DEFAULT_TRANSPORT_FEE,
  isGuideRoleName,
  guideToursFromSpan,
  calcWorkForRole,
  resolveTransportFee,
  normalizeTransportFeeInput,
  normalizeTourCountInput,
  normalizeReviewCountInput,
  normalizeYmInput,
  calcDayPay,
  calcReviewBonus,
  formatWorkHours
};
