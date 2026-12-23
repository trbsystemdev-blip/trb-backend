const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { format } = require('date-fns');
const { toZonedTime } = require('date-fns-tz');
const { createClient } = require('@supabase/supabase-js');
const { buildShiftSubmissionNotification } = require('../lib/shiftSubmissionNotification');
const {
  isGuideRoleName,
  calcWorkForRole,
  guideWorkMinutes,
  manualGuideBreakdownFromRecord,
  normalizeNightTourCountInput,
  normalizeExtraMinutesInput,
  resolveTransportFee,
  normalizeTransportFeeInput,
  normalizeTourCountInput,
  normalizeReviewCountInput,
  normalizeYmInput,
  calcDayPay,
  calcReviewBonus,
  formatWorkHours
} = require('../lib/attendancePay');
const {
  BANK_ACCOUNT_STEPS,
  encryptObject,
  decryptObject,
  normalizeAccountInput,
  maskAccountNumber,
  maskHolderKana,
  looksLikeBankInfoMessage
} = require('../lib/snsVideoEnrollment');
const {
  validateLiffBankFormInput
} = require('../lib/snsVideoLiffForm');
const {
  normalizeDisclosureRequest,
  normalizePasswordSetupRequest,
  passwordMatches,
  hashDisclosurePassword,
  verifyDisclosurePassword,
  getRequestAuditContext
} = require('../lib/snsVideoBankDisclosure');
const { normalizeStaffActionRequest, normalizeRoleChangeRequest } = require('../lib/staffAdministration');

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-password']
}));
// LINEの署名はJSONに変換する前の生バイト列で検証する。既存のWebhookも含め、
// ルートごとの動作を変えずにrawBodyだけを保持する。
app.use(express.json({
  verify: (req, res, buffer) => {
    req.rawBody = Buffer.from(buffer);
  }
}));
app.use(express.text({ type: 'text/plain' }));

// text/plainで送られたJSONをパースするミドルウェア
app.use((req, res, next) => {
  if (req.headers['content-type'] === 'text/plain' && typeof req.body === 'string') {
    try {
      req.body = JSON.parse(req.body);
    } catch (e) {}
  }
  next();
});

// --- 定数 ---
const BREAK_MINUTES = 60;
const BREAK_THRESHOLD_MINUTES = 360; // 6時間超のみ休憩控除

// 実稼働時間計算：6時間以下は休憩控除なし、6時間超は60分控除
function calcWorkMin(totalMin) {
  if (totalMin <= BREAK_THRESHOLD_MINUTES) return Math.max(0, totalMin);
  return Math.max(0, totalMin - BREAK_MINUTES);
}
const ROUND_MINUTES = 30;

// ymパラメータのパース（"202606" または "2026-06" 両方対応）
function parseYm(ym) {
  if (!ym) return null;
  const clean = ym.replace(/-/g, ''); // ハイフン除去
  if (clean.length !== 6) return null;
  const year = clean.substring(0, 4);
  const month = clean.substring(4, 6);
  const startDate = `${year}-${month}-01`;
  const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
  const endDate = `${year}-${month}-${String(lastDay).padStart(2, '0')}`;
  return { year, month, startDate, endDate };
}
const LATE_PENALTY = -500;
const RAIN_ALLOWANCE = 3000;
const TRANSPORT_FEE = 500;

// --- 環境変数 ---
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY; // Service Role Key推奨
const LINE_CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const TRB_STAFF_LINE_CHANNEL_ACCESS_TOKEN = process.env.TRB_STAFF_LINE_CHANNEL_ACCESS_TOKEN;
const TRB_STAFF_LINE_CHANNEL_SECRET = process.env.TRB_STAFF_LINE_CHANNEL_SECRET;
const BANK_INFO_ENCRYPTION_KEY = process.env.BANK_INFO_ENCRYPTION_KEY;
const LINE_LOGIN_CHANNEL_ID = process.env.LINE_LOGIN_CHANNEL_ID;
const LIFF_ID = process.env.SNS_VIDEO_LIFF_ID;
const SNS_VIDEO_LIFF_URL = LIFF_ID ? `https://liff.line.me/${LIFF_ID}` : null;
const SNS_VIDEO_CONSENT_LIFF_URL = SNS_VIDEO_LIFF_URL ? `${SNS_VIDEO_LIFF_URL}?mode=consent` : null;
const SNS_VIDEO_FORM_ORIGIN = process.env.SNS_VIDEO_FORM_ORIGIN || 'https://trb-backend.vercel.app';
const SNS_VIDEO_LIFF_FORM_VERSION = '2026-09-03';

// 同一プロバイダー配下の既存TRB Bike TourとTRB Bike Tour STAFFを併用する。
// Webhook処理中の返信・画像取得は受信チャネルのトークンを使い、管理者承認などの
// 非同期Push通知はスタッフが最後に利用した主チャネルへ送る。
const lineChannelContext = new AsyncLocalStorage();
const LINE_CHANNELS = {
  legacy: { accessToken: LINE_CHANNEL_ACCESS_TOKEN },
  staff: { accessToken: TRB_STAFF_LINE_CHANNEL_ACCESS_TOKEN }
};

function getLineChannelConfig(channel = 'legacy') {
  const selected = LINE_CHANNELS[channel] || LINE_CHANNELS.legacy;
  // STAFF用の値が未設定の期間でも、既存勤怠用チャネルを停止させない。
  return selected && selected.accessToken ? selected : LINE_CHANNELS.legacy;
}

function getCurrentLineChannel() {
  return lineChannelContext.getStore() || { key: 'legacy', ...getLineChannelConfig('legacy') };
}

function getCurrentLineAccessToken() {
  return getCurrentLineChannel().accessToken || LINE_CHANNEL_ACCESS_TOKEN;
}

// --- Supabase クライアント ---
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// --- ユーザー情報管理 ---
async function getUserInfo(uid) {
  const { data, error } = await supabase
    .from('users')
    .select('*')
    .eq('line_uid', uid)
    .single();
  
  if (error && error.code !== 'PGRST116') { // PGRST116 is "No rows found"
    console.error('getUserInfo error:', error);
  }
  
  if (data) {
    return {
      id: data.id,
      name: data.name || uid,
      role: data.role || 'メインドライバー',
      isActive: data.is_active !== false,
      preferredLineChannel: data.preferred_line_channel === 'staff' ? 'staff' : 'legacy',
      hourlyWage: data.hourly_wage || 0,
      transportFee: Number.isInteger(data.transport_fee) ? data.transport_fee : null,
      state: data.state || '',
      stateData: data.state_data || {}
    };
  }
  return null;
}

async function ensureUserExists(uid) {
  const user = await getUserInfo(uid);
  if (!user) {
    const { error } = await supabase
      .from('users')
      .insert([{
        line_uid: uid,
        name: '',
        role: 'メインドライバー',
        is_active: true,
        hourly_wage: 0,
        state: ''
      }]);
    if (error) console.error('ensureUserExists error:', error);
  }
}

async function setUserState(uid, state, stateData = {}) {
  await ensureUserExists(uid);
  const { error } = await supabase
    .from('users')
    .update({ state: state, state_data: stateData })
    .eq('line_uid', uid);
  if (error) console.error('setUserState error:', error);
}

async function rememberPreferredLineChannel(uid, channel) {
  if (channel !== 'staff' && channel !== 'legacy') return;
  await ensureUserExists(uid);
  const { error } = await supabase
    .from('users')
    .update({ preferred_line_channel: channel })
    .eq('line_uid', uid);
  if (error) console.error('rememberPreferredLineChannel error:', error);
}

async function getPreferredLineAccessToken(uid) {
  const user = await getUserInfo(uid);
  return getLineChannelConfig(user ? user.preferredLineChannel : 'legacy').accessToken;
}

function isGuideRole(user) {
  return !!user && isGuideRoleName(user.role);
}

// 管理者操作で使う：対象スタッフの役職を取得する。
async function getRoleByUid(uid) {
  const { data } = await supabase.from('users').select('role').eq('line_uid', uid).single();
  return data ? data.role : null;
}

// 見なし時刻（HH:mm）から、役職ごとの支給対象時間を計算する。
// ガイドは「昼ツアー×4時間＋ナイト×2時間30分＋ツアー以外の実時間」。
// 管理者が内訳を確定済み（tour_count_manual）ならそれを優先する。
function calcRecordWork(role, dateStr, inTime, outTime, rec = {}) {
  const inDate = new Date(`${dateStr}T${inTime}:00+09:00`);
  const outDate = new Date(`${dateStr}T${outTime}:00+09:00`);
  const spanMinutes = Math.round((outDate - inDate) / 60000);
  const work = calcWorkForRole({ role, spanMinutes, inTime, outTime, manual: manualGuideBreakdownFromRecord(rec), calcWorkMin });
  return { ...work, spanMinutes };
}

function workUpdateFields(work) {
  const fields = { work_minutes: work.workMinutes };
  if (work.tourCount !== null) {
    fields.tour_count = work.tourCount;
    fields.night_tour_count = work.nightTourCount;
    fields.extra_minutes = work.extraMinutes;
  }
  return fields;
}

// 画面表示用：ガイドの内訳（ドライバーはnull）
function guideBreakdownForDisplay(isGuide, r) {
  if (!isGuide || !Number.isInteger(r.tour_count)) return null;
  return {
    dayTours: r.tour_count,
    nightTours: Number.isInteger(r.night_tour_count) ? r.night_tour_count : 0,
    extraMinutes: Number.isInteger(r.extra_minutes) ? r.extra_minutes : 0
  };
}

// --- 勤怠打刻ロジック ---
// 出勤：切り上げ（遅刻側負担）例 08:46 → 09:00
// 退勤：切り上げ（スタッフ有利）例 17:14 → 17:30
function roundTime(dateObj, isClockIn) {
  const minutes = dateObj.getMinutes();
  const rounded = new Date(dateObj);
  const mod = minutes % ROUND_MINUTES;
  if (mod === 0) return rounded; // ちょうどの場合はそのまま
  if (isClockIn) {
    // 出勤は切り上げ（遅刻側負担：08:46→09:00）
    rounded.setMinutes(minutes + (ROUND_MINUTES - mod), 0, 0);
  } else {
    // 退勤は切り捨て（早退側負担：18:16→18:00）
    rounded.setMinutes(minutes - mod, 0, 0);
  }
  return rounded;
}

async function findTodayAttendance(uid) {
  const today = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd');
  const { data, error } = await supabase
    .from('attendance')
    .select('*')
    .eq('line_uid', uid)
    .eq('date', today)
    .single();
    
  if (error && error.code !== 'PGRST116') console.error('findTodayAttendance error:', error);
  return data;
}

async function handleLocation(uid, lat, lng, replyToken) {
  try {
    await ensureUserExists(uid);
    const user = await getUserInfo(uid);
    if (user && user.isActive === false) {
      await replyToUser(replyToken, 'このスタッフ登録は無効化されています。勤務を再開する場合は管理者へご連絡ください。');
      return;
    }
    const gps = `${lat},${lng}`;
    const now = toZonedTime(new Date(), 'Asia/Tokyo');
    const todayStr = format(now, 'yyyy-MM-dd');
    const record = await findTodayAttendance(uid);

    if (!record) {
      // 出勤
      const roundedIn = roundTime(now, true);
      const timeStr = format(roundedIn, 'HH:mm');
      const actualStr = format(now, 'HH:mm');
      const transportFee = resolveTransportFee(user.transportFee);

      const { error } = await supabase
        .from('attendance')
        .insert([{
          line_uid: uid,
          date: todayStr,
          clock_in: timeStr,
          clock_in_raw: actualStr,
          break_minutes: BREAK_MINUTES,
          transportation: transportFee,
          gps: gps
        }]);
      
      if (error) console.error('Clock in error:', error);

      let msg = `《出勤》${user.name}さん\n打刻時刻：${actualStr}`;
      if (actualStr !== timeStr) msg += `\n見なし時刻：${timeStr}（前後${ROUND_MINUTES}分見なし）`;
      msg += `\n交通費：${transportFee.toLocaleString()}円 ✅`;
      if (isGuideRole(user)) msg += `\n※ガイドは1ツアー＝4時間で計算します（退勤時に自動判定）。`;
      await replyToUser(replyToken, msg);

    } else if (record.reserve_only) {
      await replyToUser(replyToken, '本日はリザーブ手当のみの申請日として登録されています。出勤・退勤の打刻はできません。勤務することになった場合は、管理者に連絡してください。');

    } else if (!record.clock_out) {
      // 退勤
      const roundedOut = roundTime(now, false);
      const timeStr = format(roundedOut, 'HH:mm');
      const actualStr = format(now, 'HH:mm');

      // time型（HH:mm:ss）の場合も対応するため先頭5文字（HH:mm）のみ使用
      const inTime = record.clock_in ? record.clock_in.substring(0, 5) : null;
      let workMin = 0;
      let pay = 0;
      let totalMin = 0;
      let work = null;

      if (inTime) {
        work = calcRecordWork(user.role, todayStr, inTime, timeStr, record);
        totalMin = work.spanMinutes;
        workMin = work.workMinutes;

        const transport = Number.isInteger(record.transportation) ? record.transportation : TRANSPORT_FEE;
        pay = calcDayPay({
          workMinutes: workMin,
          hourlyWage: user.hourlyWage,
          penalty: record.penalty,
          rainAllowance: record.rain_allowance,
          transportation: transport
        }).dayPay;
      }

      const clockOutUpdate = {
        clock_out: timeStr,
        clock_out_raw: actualStr,
        ...(work ? workUpdateFields(work) : { work_minutes: workMin })
      };
      const { error } = await supabase
        .from('attendance')
        .update(clockOutUpdate)
        .eq('id', record.id);
        
      if (error) console.error('Clock out error:', error);

      const workH = Math.floor(workMin / 60);
      const workM = workMin % 60;
      let msg = `《退勤》${user.name}さん\n打刻時刻：${actualStr}`;
      if (actualStr !== timeStr) msg += `\n見なし時刻：${timeStr}（切り捨て）`;
      if (work && work.tourCount !== null) {
        msg += `\n昼ツアー：${work.tourCount}本（1回＝4時間）`;
        if (work.nightTourCount) msg += `\nナイトツアー：${work.nightTourCount}本（1回＝2時間30分）`;
        if (work.extraMinutes) msg += `\nツアー以外：${Math.floor(work.extraMinutes / 60)}時間${work.extraMinutes % 60}分`;
        msg += `\n支給対象：${workH}時間${workM}分`;
        msg += `\n※ツアー以外の仕事（事務所での引き継ぎ等）があった日、回数が違う日は管理者へご連絡ください。`;
      } else {
        const breakNote = totalMin > BREAK_THRESHOLD_MINUTES ? '（休憩１時間自動控除）' : '（休憩控除なし）';
        msg += `\n実労働：${workH}時間${workM}分${breakNote}`;
      }
      if (user.hourlyWage > 0) msg += `\n本日の給与目安：${pay.toLocaleString()}円`;
      msg += `\n\n退勤しました。「日報」ボタンから日報を入力してください。`;
      await replyToUser(replyToken, msg);

    } else {
      await replyToUser(replyToken, `${user.name}さん、本日の出退勤はすでに記録されています。`);
    }
  } catch (err) {
    console.error('handleLocation error:', err);
  }
}

// --- 日報フロー（インメモリキャッシュ） ---
const tempCache = {};

// --- 経費管理（共通の車内経費袋1袋） ---
const EXPENSE_RECEIPT_BUCKET = 'expense-receipts';

async function getExpenseSettings() {
  const { data, error } = await supabase
    .from('expense_settings')
    .select('*')
    .eq('id', 1)
    .single();
  if (error) {
    console.error('getExpenseSettings error:', error);
    return null;
  }
  return data;
}

async function ensureExpenseAlertRecipient(settings) {
  if (!settings || settings.alert_line_uid) return settings;
  // 渡部大輔さんを初期通知先として自動設定する。見つからない場合は管理画面で設定する。
  const { data: users } = await supabase
    .from('users')
    .select('line_uid')
    .ilike('name', '%渡部大輔%')
    .limit(1);
  if (users && users[0]) {
    const { data } = await supabase
      .from('expense_settings')
      .update({ alert_line_uid: users[0].line_uid, updated_at: new Date().toISOString() })
      .eq('id', 1)
      .select()
      .single();
    return data || settings;
  }
  return settings;
}

async function calculateExpenseBalance() {
  let settings = await getExpenseSettings();
  settings = await ensureExpenseAlertRecipient(settings);
  if (!settings) return { balance: null, settings: null, totals: null };

  const { data: rows, error } = await supabase
    .from('expenses')
    .select('transaction_type, amount');
  if (error) {
    console.error('calculateExpenseBalance error:', error);
    return { balance: null, settings, totals: null };
  }

  const totals = { expense: 0, replenishment: 0, income: 0, loss: 0 };
  (rows || []).forEach(row => {
    if (Object.prototype.hasOwnProperty.call(totals, row.transaction_type)) {
      totals[row.transaction_type] += Number(row.amount) || 0;
    }
  });
  const balance = Number(settings.opening_balance || 0) + totals.replenishment + totals.income - totals.expense - totals.loss;
  return { balance, settings, totals };
}

async function updateLowBalanceAlert() {
  const result = await calculateExpenseBalance();
  const { balance, settings } = result;
  if (balance === null || !settings) return result;

  const isLow = balance < Number(settings.low_balance_threshold || 0);
  if (isLow && !settings.is_low_balance_alerted && settings.alert_line_uid) {
    await pushToUser(settings.alert_line_uid,
      `【経費袋 残高アラート】\n現在残高：${balance.toLocaleString()}円\nアラート基準：${Number(settings.low_balance_threshold || 0).toLocaleString()}円未満\n経費管理タブで内容を確認し、必要に応じて補充を登録してください。`);
    await supabase.from('expense_settings')
      .update({ is_low_balance_alerted: true, updated_at: new Date().toISOString() })
      .eq('id', 1);
  } else if (!isLow && settings.is_low_balance_alerted) {
    // 補充により閾値以上へ戻ったら、次の残高低下時に再通知できるようにする。
    await supabase.from('expense_settings')
      .update({ is_low_balance_alerted: false, updated_at: new Date().toISOString() })
      .eq('id', 1);
  }
  return result;
}

// シフト希望の即時通知は、経費残高アラートと同じ通知先（渡部大輔さん）を利用する。
// 同じLIFF保存操作の再送では、DBの一意キーにより重複通知を防止する。
async function getShiftNotificationRecipient() {
  let settings = await getExpenseSettings();
  settings = await ensureExpenseAlertRecipient(settings);
  return settings && settings.alert_line_uid ? settings.alert_line_uid : null;
}

async function reserveShiftSubmissionNotification(lineUid, entries) {
  const notification = buildShiftSubmissionNotification(lineUid, entries);
  const { error } = await supabase
    .from('shift_submission_notifications')
    .insert([{
      submission_key: notification.submissionKey,
      line_uid: lineUid,
      target_months: notification.targetMonths.join('・'),
      entry_count: notification.entryCount
    }]);

  if (!error) return { status: 'reserved', notification };
  if (error.code === '23505') return { status: 'duplicate', notification };
  console.error('reserveShiftSubmissionNotification error:', error);
  return { status: 'error', notification };
}

async function notifyShiftSubmission(user, lineUid, entries) {
  const recipient = await getShiftNotificationRecipient();
  if (!recipient) {
    console.error('Shift submission notification recipient is not configured.');
    return { sent: false, reason: '通知先未設定' };
  }

  const reserved = await reserveShiftSubmissionNotification(lineUid, entries);
  if (reserved.status === 'duplicate') return { sent: false, reason: '重複提出' };
  if (reserved.status === 'error') return { sent: false, reason: '通知記録エラー' };

  const name = user && user.name ? user.name : 'スタッフ';
  const message = `【シフト希望 提出通知】\n${name}さんが${reserved.notification.targetMonths.join('・')}分のシフト希望を提出しました。\n提出件数：${reserved.notification.entryCount}件\n\n管理画面の「シフト希望」タブで内容を確認してください。`;
  const sent = await pushToUser(recipient, message);
  if (!sent) {
    await supabase.from('shift_submission_notifications').delete().eq('submission_key', reserved.notification.submissionKey);
    return { sent: false, reason: 'LINE送信エラー' };
  }
  return { sent: true };
}

async function addExpenseTransaction({ transactionType, amount, purpose, receiptPath = null, reportedBy = null, note = null }) {
  const { data, error } = await supabase
    .from('expenses')
    .insert([{
      transaction_date: format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd'),
      transaction_type: transactionType,
      amount: amount,
      purpose: purpose,
      receipt_path: receiptPath,
      reported_by: reportedBy,
      note: note
    }])
    .select()
    .single();
  if (error) {
    console.error('addExpenseTransaction error:', error);
    return { data: null, error };
  }
  const balanceResult = await updateLowBalanceAlert();
  return { data, error: null, balance: balanceResult.balance };
}

async function startExpenseFlow(uid, replyToken) {
  await setUserState(uid, 'EXPENSE_AMOUNT', { transactionType: 'expense' });
  await replyToUser(replyToken, '【経費報告】\n使用した金額を数字で入力してください。\n例）1280\n\n※現金を補充する場合は、管理画面の「経費管理」タブから登録してください。');
}

// スタッフが経費袋へ現金を戻す・入れる場合の報告フロー
async function startIncomeFlow(uid, replyToken) {
  await setUserState(uid, 'INCOME_AMOUNT', { transactionType: 'income' });
  await replyToUser(replyToken, '【入金報告】\n経費袋へ入金した金額を数字で入力してください。\n例）3000');
}

async function handleIncomeFlow(uid, text, replyToken) {
  const user = await getUserInfo(uid);
  const state = user ? user.state : '';
  const data = user && user.stateData ? user.stateData : {};

  if (state === 'INCOME_AMOUNT') {
    const normalized = String(text).replace(/[，,円\s]/g, '');
    const amount = Number(normalized);
    if (!Number.isInteger(amount) || amount <= 0 || amount > 1000000) {
      await replyToUser(replyToken, '金額は1円以上1,000,000円以下の数字で入力してください。\n例）3000');
      return;
    }
    await setUserState(uid, 'INCOME_PURPOSE', { ...data, amount });
    await replyToUser(replyToken, '入金内容を入力してください。\n例）売上精算分を経費袋へ入金');
    return;
  }

  if (state === 'INCOME_PURPOSE') {
    const purpose = String(text || '').trim();
    if (!purpose || purpose.length > 200) {
      await replyToUser(replyToken, '入金内容を1〜200文字で入力してください。');
      return;
    }
    const result = await addExpenseTransaction({
      transactionType: 'income',
      amount: Number(data.amount),
      purpose,
      reportedBy: uid,
      note: 'スタッフ入金報告'
    });
    if (result.error) {
      await replyToUser(replyToken, '入金報告の保存中にエラーが発生しました。管理者に連絡してください。');
      return;
    }
    await setUserState(uid, '');
    await replyToUser(replyToken, `【入金報告を登録しました】\n金額：+${Number(data.amount).toLocaleString()}円\n内容：${purpose}\n経費袋残高：${Number(result.balance).toLocaleString()}円`);
  }
}

async function handleExpenseFlow(uid, text, replyToken) {
  const user = await getUserInfo(uid);
  const state = user ? user.state : '';
  const data = user && user.stateData ? user.stateData : {};

  if (state === 'EXPENSE_AMOUNT') {
    const normalized = String(text).replace(/[，,円\s]/g, '');
    const amount = Number(normalized);
    if (!Number.isInteger(amount) || amount <= 0 || amount > 1000000) {
      await replyToUser(replyToken, '金額は1円以上1,000,000円以下の数字で入力してください。\n例）1280');
      return;
    }
    await setUserState(uid, 'EXPENSE_PURPOSE', { ...data, amount });
    await replyToUser(replyToken, '用途を入力してください。\n例）自転車用チェーンオイル');
    return;
  }

  if (state === 'EXPENSE_PURPOSE') {
    const purpose = String(text || '').trim();
    if (!purpose || purpose.length > 200) {
      await replyToUser(replyToken, '用途を1〜200文字で入力してください。');
      return;
    }
    await setUserState(uid, 'EXPENSE_RECEIPT', { ...data, purpose });
    await replyToUser(replyToken, 'レシート写真をこのまま1枚送信してください。\nレシートがない場合は「レシートなし」と送信してください。');
    return;
  }

  if (state === 'EXPENSE_RECEIPT') {
    if (text !== 'レシートなし' && text !== 'なし') {
      await replyToUser(replyToken, 'レシート写真を送信するか、「レシートなし」と入力してください。');
      return;
    }
    const result = await addExpenseTransaction({
      transactionType: 'expense',
      amount: Number(data.amount),
      purpose: data.purpose,
      reportedBy: uid,
      note: 'レシートなし'
    });
    if (result.error) {
      await replyToUser(replyToken, '経費報告の保存中にエラーが発生しました。管理者に連絡してください。');
      return;
    }
    await setUserState(uid, '');
    await replyToUser(replyToken, `【経費報告を登録しました】\n金額：${Number(data.amount).toLocaleString()}円\n用途：${data.purpose}\nレシート：なし\n経費袋残高：${Number(result.balance).toLocaleString()}円`);
  }
}

async function handleExpenseReceiptImage(uid, messageId, replyToken) {
  const user = await getUserInfo(uid);
  if (!user || user.state !== 'EXPENSE_RECEIPT') {
    await replyToUser(replyToken, 'レシート写真は「経費報告」の入力途中に送信してください。');
    return;
  }
  const data = user.stateData || {};
  try {
    const content = await axios.get(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
      responseType: 'arraybuffer',
      headers: { 'Authorization': `Bearer ${getCurrentLineAccessToken()}` }
    });
    const contentType = String(content.headers['content-type'] || 'image/jpeg').toLowerCase();
    const ext = contentType.includes('png') ? 'png' : (contentType.includes('webp') ? 'webp' : 'jpg');
    const datePart = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM');
    const path = `${datePart}/${uid}/${messageId}.${ext}`;
    const { error: uploadError } = await supabase.storage
      .from(EXPENSE_RECEIPT_BUCKET)
      .upload(path, Buffer.from(content.data), { contentType, upsert: false });
    if (uploadError) throw uploadError;

    const result = await addExpenseTransaction({
      transactionType: 'expense',
      amount: Number(data.amount),
      purpose: data.purpose,
      receiptPath: path,
      reportedBy: uid
    });
    if (result.error) throw result.error;

    await setUserState(uid, '');
    await replyToUser(replyToken, `【経費報告を登録しました】\n金額：${Number(data.amount).toLocaleString()}円\n用途：${data.purpose}\nレシート：保存済み\n経費袋残高：${Number(result.balance).toLocaleString()}円`);
  } catch (err) {
    console.error('handleExpenseReceiptImage error:', err.response ? err.response.data : err.message);
    await replyToUser(replyToken, 'レシート写真の保存中にエラーが発生しました。もう一度送信するか、管理者に連絡してください。');
  }
}

// --- SNS動画施策：参加同意・振込先口座登録 ---
// 口座情報の途中入力も含め、平文はusers.state_dataへ保存しない。
async function getBankAccountDraft(uid) {
  const { data, error } = await supabase
    .from('sns_video_bank_account_drafts')
    .select('*')
    .eq('line_uid', uid)
    .single();
  if (error && error.code !== 'PGRST116') console.error('getBankAccountDraft error:', error);
  if (!data) return {};
  try { return decryptObject(data.encrypted_draft, BANK_INFO_ENCRYPTION_KEY); }
  catch (err) { console.error('getBankAccountDraft decrypt error:', err.message); return {}; }
}

async function saveBankAccountDraft(uid, draft, step) {
  const { error } = await supabase.from('sns_video_bank_account_drafts').upsert({
    line_uid: uid,
    encrypted_draft: encryptObject(draft, BANK_INFO_ENCRYPTION_KEY),
    current_step: step,
    updated_at: new Date().toISOString()
  });
  if (error) throw error;
}

async function clearBankAccountDraft(uid) {
  const { error } = await supabase.from('sns_video_bank_account_drafts').delete().eq('line_uid', uid);
  if (error) console.error('clearBankAccountDraft error:', error);
}

function getBankStepIndex(state) {
  return BANK_ACCOUNT_STEPS.findIndex(step => step.state === state);
}

async function startBankAccountFlow(uid, replyToken) {
  if (!BANK_INFO_ENCRYPTION_KEY || String(BANK_INFO_ENCRYPTION_KEY).length < 32 || !LINE_LOGIN_CHANNEL_ID || !LIFF_ID) {
    await replyToUser(replyToken, '口座登録の受付準備中です。恐れ入りますが、管理者へご連絡ください。');
    return;
  }
  await clearBankAccountDraft(uid);
  await setUserState(uid, '');
  await replyToUser(replyToken, `【SNS動画施策｜振込先口座登録】\n以下の専用フォームを開いて入力してください。口座情報は、このLINEトークには送信しないでください。\n\n${SNS_VIDEO_LIFF_URL}`);
}

async function saveSnsVideoConsent(uid, messageId) {
  const { error } = await supabase.from('sns_video_consents').upsert({
    line_uid: uid,
    consented_at: new Date().toISOString(),
    consent_message_id: messageId || null,
    updated_at: new Date().toISOString()
  }, { onConflict: 'line_uid' });
  if (error) throw error;
}

async function sendSnsVideoConsentGuide(replyToken) {
  if (!LINE_LOGIN_CHANNEL_ID || !LIFF_ID || !SNS_VIDEO_CONSENT_LIFF_URL) {
    await replyToUser(replyToken, '参加同意の閲覧準備中です。恐れ入りますが、管理者へご連絡ください。');
    return;
  }
  await replyToUser(replyToken, `【SNS動画施策｜参加同意】\n内容の確認と同意は、以下の専用画面から行えます。\n\n${SNS_VIDEO_CONSENT_LIFF_URL}\n\n同意後、振込先を登録する場合は「口座登録」と送信してください。口座情報をLINEトークへ送信しないでください。`);
}

async function handleBankAccountFlow(uid, text, replyToken, state) {
  if (!BANK_INFO_ENCRYPTION_KEY || String(BANK_INFO_ENCRYPTION_KEY).length < 32) {
    await setUserState(uid, '');
    await replyToUser(replyToken, '口座登録の受付準備中です。管理者へご連絡ください。');
    return;
  }
  const index = getBankStepIndex(state);
  if (index < 0) return;
  const step = BANK_ACCOUNT_STEPS[index];
  const normalized = normalizeAccountInput(step.key, text);
  if (!normalized.ok) {
    await replyToUser(replyToken, normalized.message);
    return;
  }
  const draft = await getBankAccountDraft(uid);
  draft[step.key] = normalized.value;
  if (index < BANK_ACCOUNT_STEPS.length - 1) {
    const next = BANK_ACCOUNT_STEPS[index + 1];
    await saveBankAccountDraft(uid, draft, next.state);
    await setUserState(uid, next.state);
    await replyToUser(replyToken, next.prompt);
    return;
  }
  await saveBankAccountDraft(uid, draft, 'BANK_ACCOUNT_CONFIRM');
  await setUserState(uid, 'BANK_ACCOUNT_CONFIRM');
  await replyToUser(replyToken,
    `【振込先口座の確認】\n銀行名：${draft.bankName}\n支店名：${draft.branchName}\n預金種別：${draft.accountType}\n口座番号：${maskAccountNumber(draft.accountNumber)}\n名義カナ：${draft.accountHolderKana}\n\n内容に誤りがなければ「確定」と送信してください。やり直す場合は「キャンセル」と送信後、もう一度「口座登録」と送信してください。`);
}

async function confirmBankAccountFlow(uid, text, replyToken) {
  if (text !== '確定') {
    await replyToUser(replyToken, '内容に誤りがなければ「確定」と送信してください。やり直す場合は「キャンセル」と送信してください。');
    return;
  }
  try {
    const draft = await getBankAccountDraft(uid);
    if (!draft.bankName || !draft.branchName || !draft.accountType || !draft.accountNumber || !draft.accountHolderKana) throw new Error('Incomplete bank account draft');
    const now = new Date().toISOString();
    const { error } = await supabase.from('sns_video_bank_accounts').upsert({
      line_uid: uid,
      bank_name_encrypted: encryptObject({ value: draft.bankName }, BANK_INFO_ENCRYPTION_KEY),
      branch_name_encrypted: encryptObject({ value: draft.branchName }, BANK_INFO_ENCRYPTION_KEY),
      account_type_encrypted: encryptObject({ value: draft.accountType }, BANK_INFO_ENCRYPTION_KEY),
      account_number_encrypted: encryptObject({ value: draft.accountNumber }, BANK_INFO_ENCRYPTION_KEY),
      account_holder_kana_encrypted: encryptObject({ value: draft.accountHolderKana }, BANK_INFO_ENCRYPTION_KEY),
      submission_status: 'complete',
      submitted_at: now,
      updated_at: now
    }, { onConflict: 'line_uid' });
    if (error) throw error;
    await clearBankAccountDraft(uid);
    await setUserState(uid, '');
    await replyToUser(replyToken, '【振込先口座を登録しました】\n支払い時に登録内容を確認します。内容を変更する場合は、もう一度「口座登録」と送信してください。');
  } catch (err) {
    console.error('confirmBankAccountFlow error:', err.message);
    await replyToUser(replyToken, '口座情報の登録中にエラーが発生しました。管理者へご連絡ください。');
  }
}

async function handleTextMessage(uid, text, replyToken, messageId = null) {
  await ensureUserExists(uid);
  const user = await getUserInfo(uid);
  const state = user ? user.state : '';

  if (user && user.isActive === false) {
    await replyToUser(replyToken, 'このスタッフ登録は無効化されています。操作を再開する場合は管理者へご連絡ください。');
    return;
  }

  // どのフロー中でも「キャンセル」でリセットできる
  if (text === 'キャンセル' || text === 'cancel') {
    await setUserState(uid, '');
    await replyToUser(replyToken, '操作をキャンセルしました。メニューから操作してください。');
    return;
  }

  if (state && state.startsWith('EXPENSE_')) {
    await handleExpenseFlow(uid, text, replyToken);
    return;
  }

  if (state && state.startsWith('INCOME_')) {
    await handleIncomeFlow(uid, text, replyToken);
    return;
  }

  if (state && state.startsWith('BANK_ACCOUNT_')) {
    if (state === 'BANK_ACCOUNT_CONFIRM') await confirmBankAccountFlow(uid, text, replyToken);
    else await handleBankAccountFlow(uid, text, replyToken, state);
    return;
  }

  if (state && state.startsWith('CLOCK_IN_REASON:')) {
    await handleClockInRequest(uid, state.substring('CLOCK_IN_REASON:'.length), replyToken, text);
    return;
  }

  if (state && state.startsWith('CLOCK_OUT_REASON:')) {
    await handleClockOutRequest(uid, state.substring('CLOCK_OUT_REASON:'.length), replyToken, text);
    return;
  }

  if (state && state.startsWith('REPORT_')) {
    await handleReportFlow(uid, text, replyToken);
    return;
  }

  if (state === 'REGISTER_NAME') {
    await handleRegisterName(uid, text, replyToken);
    return;
  }

  if (state === 'REGISTER_WAGE') {
    await handleRegisterWage(uid, text, replyToken);
    return;
  }

  if (state === 'REGISTER_ROLE') {
    await handleRegisterRole(uid, text, replyToken);
    return;
  }

  if (text === '経費報告' || text === '経費申請') {
    await startExpenseFlow(uid, replyToken);
    return;
  }

  if (text === '入金報告') {
    await startIncomeFlow(uid, replyToken);
    return;
  }

  if (/^同意します[。！!]?$/u.test(text)) {
    try {
      await saveSnsVideoConsent(uid, messageId);
      await replyToUser(replyToken, '【SNS動画施策】同意を受け付けました。\n続けて振込先口座を登録する場合は「口座登録」と送信してください。');
    } catch (err) {
      console.error('saveSnsVideoConsent error:', err.message);
      await replyToUser(replyToken, '同意の保存中にエラーが発生しました。お手数ですが管理者へご連絡ください。');
    }
    return;
  }

  if (['参加同意', '参加同意内容', 'SNS動画施策', 'SNS動画施策の同意'].includes(text)) {
    await sendSnsVideoConsentGuide(replyToken);
    return;
  }

  if (text === '口座登録' || text === '振込先登録' || text === '口座情報登録') {
    await startBankAccountFlow(uid, replyToken);
    return;
  }

  // 旧案内に従って口座情報をまとめて送った場合も、メニュー案内ではなく安全な順番入力へ誘導する。
  if (looksLikeBankInfoMessage(text)) {
    await replyToUser(replyToken, '振込先口座は項目ごとに確認しながら登録します。\nまず「口座登録」と送信してください。\n\n銀行名 → 支店名 → 預金種別 → 口座番号 → 名義カナの順に案内します。');
    return;
  }

  if (text === 'リザーブ申請' || text === '雨天補償申請') {
    const record = await findTodayAttendance(uid);

    // リザーブ手当は、業務中止日に出勤せず単独で申請できる。
    // 出勤済みの勤務日には誤って重複申請しないよう、管理者確認を案内する。
    if (record && !record.reserve_only) {
      await replyToUser(replyToken, '本日は出勤または勤怠申告の記録があります。リザーブ手当の追加が必要な場合は、管理者に連絡してください。');
      return;
    }

    if (record && record.reserve_only) {
      await replyToUser(replyToken, `${user.name}さん、本日のリザーブ手当（${RAIN_ALLOWANCE}円）はすでに申請済みです。`);
      return;
    }

    const today = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd');
    const { error } = await supabase.from('attendance').insert([{
      line_uid: uid,
      date: today,
      reserve_only: true,
      rain_allowance: RAIN_ALLOWANCE,
      transportation: 0,
      break_minutes: 0,
      work_minutes: 0
    }]);

    if (error) {
      console.error('Reserve-only application error:', error);
      await replyToUser(replyToken, 'リザーブ申請の登録中にエラーが発生しました。管理者に連絡してください。');
      return;
    }

    await replyToUser(replyToken, `${user.name}さん、リザーブ手当（${RAIN_ALLOWANCE}円）を記録しました。\n出勤打刻・交通費・勤務時間は加算されません。`);
    return;
  }

  if (text === '名前登録' || text === '登録') {
    await setUserState(uid, 'REGISTER_NAME');
    await replyToUser(replyToken, '【スタッフ登録】\nお名前を入力してください。\n例）山田 太郎');
    return;
  }

  if (text === '打刻') {
    await replyToUser(replyToken, '📍 位置情報を送信して打刻してください。\n\n画面下の「+」ボタン → 「位置情報」をタップしてください。');
    return;
  }

  if (text === 'マニュアル' || text === '就業規則') {
    await replyToUser(replyToken, '📖 使い方マニュアルはこちらから確認できます。\n\nhttps://trbsystemdev-blip.github.io/trb-liff/manual.html\n\n打刻・日報・シフト提出の手順を確認できます。');
    return;
  }

  if (text === '日報' || text === '日報入力') {
    await startReportFlow(uid, replyToken);
    return;
  }

  // 退勤後申告（例：「退勤申告 18:30」）
  const clockOutMatch = text.match(/^退勤申告\s*(\d{1,2}:\d{2})/);
  if (clockOutMatch) {
    await handleClockOutRequest(uid, clockOutMatch[1], replyToken);
    return;
  }

  // 出勤後申告（例：「出勤申告 09:00」）
  const clockInMatch = text.match(/^出勤申告\s*(\d{1,2}:\d{2})/);
  if (clockInMatch) {
    await handleClockInRequest(uid, clockInMatch[1], replyToken);
    return;
  }

  await replyToUser(replyToken, 'メニューから操作してください。');
}

// --- スタッフ登録フロー ---
async function handleRegisterName(uid, text, replyToken) {
  const name = text.trim();
  if (!name) {
    await replyToUser(replyToken, 'お名前を入力してください。');
    return;
  }
  await supabase.from('users').update({ name: name }).eq('line_uid', uid);
  await setUserState(uid, 'REGISTER_ROLE');
  await replyToUser(replyToken, `お名前「${name}」を登録しました。\n\n役職を入力してください。\n1. メインドライバー\n2. サブドライバー\n3. ガイド\n\n「1」「2」または「3」を送信してください。`);
}

async function handleRegisterWage(uid, text, replyToken) {
  // このステートは現在未使用だが、万が一入った場合はリセットする
  await setUserState(uid, '');
  await replyToUser(replyToken, 'メニューから操作してください。');
}

async function handleRegisterRole(uid, text, replyToken) {
  let role = '';
  if (text === '1' || text.includes('メイン')) {
    role = 'メインドライバー';
  } else if (text === '2' || text.includes('サブ')) {
    role = 'サブドライバー';
  } else if (text === '3' || text.includes('ガイド')) {
    role = 'ガイド';
  } else {
    await replyToUser(replyToken, '「1」（メインドライバー）、「2」（サブドライバー）または「3」（ガイド）を送信してください。');
    return;
  }
  await supabase.from('users').update({ role: role }).eq('line_uid', uid);
  await setUserState(uid, '');
  const user = await getUserInfo(uid);
  await replyToUser(replyToken, `【登録完了】\nお名前：${user.name}\n役職：${role}\n\n登録が完了しました！メニューから打刻を開始してください。\n※時給は管理者が設定します。`);
}

// --- 出勤後申告フロー ---
async function handleClockInRequest(uid, timeStr, replyToken, reason = '') {
  await ensureUserExists(uid);
  const user = await getUserInfo(uid);
  const record = await findTodayAttendance(uid);

  if (record && record.reserve_only) {
    await replyToUser(replyToken, '本日はリザーブ手当のみの申請日として登録されています。出勤申告はできません。勤務することになった場合は、管理者に連絡してください。');
    return;
  }

  if (record && record.clock_in) {
    await replyToUser(replyToken, `本日の出勤時刻はすでに記録されています（${record.clock_in.substring(0,5)}）。`);
    return;
  }

  // 時刻バリデーション
  const timeMatch = timeStr.match(/^(\d{1,2}):(\d{2})$/);
  if (!timeMatch) {
    await replyToUser(replyToken, '時刻の形式が正しくありません。例）出勤申告 09:00');
    return;
  }

  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason || normalizedReason.length > 200) {
    await setUserState(uid, `CLOCK_IN_REASON:${timeStr}`);
    await replyToUser(replyToken, '出勤打刻を忘れた理由を入力してください（1〜200文字）。\n例）打刻操作を失念しました');
    return;
  }

  if (record) {
    // 既存レコード（出勤なし）に pending_clock_in を保存
    const { error } = await supabase
      .from('attendance')
      .update({ pending_clock_in: timeStr, pending_clock_in_reason: normalizedReason })
      .eq('id', record.id);
    if (error) {
      console.error('handleClockInRequest update error:', error);
      await replyToUser(replyToken, 'エラーが発生しました。管理者に連絡してください。');
      return;
    }
  } else {
    // 当日レコードがない場合は新規作成
    const today = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd');
    const { error } = await supabase
      .from('attendance')
      .insert([{
        line_uid: uid,
        date: today,
          pending_clock_in: timeStr,
          pending_clock_in_reason: normalizedReason,
          break_minutes: BREAK_MINUTES,
        transportation: resolveTransportFee(user ? user.transportFee : null)
      }]);
    if (error) {
      console.error('handleClockInRequest insert error:', error);
      await replyToUser(replyToken, 'エラーが発生しました。管理者に連絡してください。');
      return;
    }
  }

  await setUserState(uid, '');
  await replyToUser(replyToken, `出勤後申告（${timeStr}）を受付けました。\n理由：${normalizedReason}\n管理者の承認待ちとなります。承認後に出勤時刻が確定されます。`);
}

// --- 退勤後申告フロー ---
async function handleClockOutRequest(uid, timeStr, replyToken, reason = '') {
  const record = await findTodayAttendance(uid);
  
  if (!record) {
    await replyToUser(replyToken, '本日の出勤記録がありません。先に出勤打刻をしてください。');
    return;
  }
  if (record.reserve_only) {
    await replyToUser(replyToken, '本日はリザーブ手当のみの申請日として登録されています。退勤申告はできません。勤務することになった場合は、管理者に連絡してください。');
    return;
  }
  if (record.clock_out) {
    await replyToUser(replyToken, `本日の退勤時刻はすでに記録されています（${record.clock_out.substring(0,5)}）。`);
    return;
  }

  // 時刻バリデーション
  const timeMatch = timeStr.match(/^(\d{1,2}):(\d{2})$/);
  if (!timeMatch) {
    await replyToUser(replyToken, '時刻の形式が正しくありません。例）退勤申告 18:30');
    return;
  }

  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason || normalizedReason.length > 200) {
    await setUserState(uid, `CLOCK_OUT_REASON:${timeStr}`);
    await replyToUser(replyToken, '退勤打刻を忘れた理由を入力してください（1〜200文字）。\n例）打刻操作を失念しました');
    return;
  }

  // 承認待ちレコードとして保存
  const { error } = await supabase
    .from('attendance')
    .update({
      pending_clock_out: timeStr,
      pending_clock_out_reason: normalizedReason,
      pending_reason: normalizedReason
    })
    .eq('id', record.id);

  if (error) {
    console.error('handleClockOutRequest error:', error);
    await replyToUser(replyToken, 'エラーが発生しました。管理者に連絡してください。');
    return;
  }

  await setUserState(uid, '');
  await replyToUser(replyToken, `退勤後申告（${timeStr}）を受付けました。\n理由：${normalizedReason}\n管理者の承認待ちとなります。承認後に退勤時刻が確定されます。`);
}

async function startReportFlow(uid, replyToken) {
  // replyTokenの有効期限切れを防ぐため、返信を先に送る
  await replyToUser(replyToken, '【日報入力】\n本日の主な業務内容を入力してください。\n\n例）ツアー運搬、レンタル運搬、両方、その他');
  await setUserState(uid, 'REPORT_1');
  tempCache[uid] = {};
}

async function handleReportFlow(uid, text, replyToken) {
  const user = await getUserInfo(uid);
  const state = user.state;
  const data = tempCache[uid] || {};

  if (state === 'REPORT_1') {
    data.taskType = text;
    tempCache[uid] = data;
    await replyToUser(replyToken, '運搬した自転車の台数を入力してください。\n例）10台');
    await setUserState(uid, 'REPORT_2');
  } else if (state === 'REPORT_2') {
    data.count = text;
    tempCache[uid] = data;
    await replyToUser(replyToken, '特記事項・申し送り事項があれば入力してください。\nなければ「なし」と送信してください。');
    await setUserState(uid, 'REPORT_3');
  } else if (state === 'REPORT_3') {
    data.note = text;
    await saveReport(uid, data, replyToken);
  }
}

async function saveReport(uid, data, replyToken) {
  const todayStr = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd');

  // replyTokenの有効期限切れを防ぐため、返信を先に送る
  await replyToUser(replyToken, `【日報を保存しました】\n業務内容：${data.taskType}\n台数：${data.count}\n特記事項：${data.note}\n\nお疲れ様でした！`);

  const { error } = await supabase
    .from('reports')
    .insert([{
      line_uid: uid,
      date: todayStr,
      task_type: data.taskType || '',
      count: data.count || '',
      note: data.note || ''
    }]);
    
  if (error) console.error('saveReport error:', error);

  await setUserState(uid, '');
  delete tempCache[uid];
}

// --- LINE 送信ユーティリティ ---
async function pushWithAccessToken(uid, message, accessToken, logLabel = 'pushToUser') {
  if (!accessToken) {
    console.error(`${logLabel} error: LINE channel access token is not configured`);
    return false;
  }
  try {
    await axios.post('https://api.line.me/v2/bot/message/push', {
      to: uid,
      messages: [{ type: 'text', text: message }]
    }, { headers: { 'Authorization': `Bearer ${accessToken}` } });
    return true;
  } catch (err) {
    console.error(`${logLabel} error:`, err.response ? err.response.data : err.message);
    return false;
  }
}

async function replyWithAccessToken(replyToken, message, accessToken, logLabel = 'replyToUser') {
  if (!accessToken) {
    console.error(`${logLabel} error: LINE channel access token is not configured`);
    return false;
  }
  const isPush = replyToken && replyToken.startsWith('U');
  const url = isPush ? 'https://api.line.me/v2/bot/message/push' : 'https://api.line.me/v2/bot/message/reply';
  const payload = isPush ? { to: replyToken, messages: [{ type: 'text', text: message }] } : { replyToken: replyToken, messages: [{ type: 'text', text: message }] };

  try {
    await axios.post(url, payload, { headers: { 'Authorization': `Bearer ${accessToken}` } });
    return true;
  } catch (err) {
    console.error(`${logLabel} error:`, err.response ? err.response.data : err.message);
    return false;
  }
}

async function pushToUser(uid, message, explicitAccessToken = null) {
  const accessToken = explicitAccessToken || await getPreferredLineAccessToken(uid);
  return pushWithAccessToken(uid, message, accessToken, 'pushToUser');
}

async function replyToUser(replyToken, message) {
  return replyWithAccessToken(replyToken, message, getCurrentLineAccessToken(), 'replyToUser');
}

async function replyToStaffUser(replyToken, message) {
  return replyWithAccessToken(replyToken, message, getLineChannelConfig('staff').accessToken, 'replyToStaffUser');
}

function verifyLineWebhookSignature(rawBody, signature, channelSecret) {
  if (!Buffer.isBuffer(rawBody) || !signature || !channelSecret) return false;
  const expected = crypto.createHmac('sha256', channelSecret).update(rawBody).digest('base64');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const receivedBuffer = Buffer.from(String(signature), 'utf8');
  return expectedBuffer.length === receivedBuffer.length && crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

async function sendStaffSnsConsentGuide(replyToken, preface = '') {
  if (!LINE_LOGIN_CHANNEL_ID || !LIFF_ID || !SNS_VIDEO_CONSENT_LIFF_URL) {
    await replyToUser(replyToken, '参加同意の案内は現在準備中です。恐れ入りますが、管理者へご連絡ください。');
    return;
  }
  const intro = preface ? `${preface}\n\n` : '';
  await replyToUser(replyToken, `${intro}【SNS動画施策｜参加同意】\n内容の確認と同意は、以下の専用画面から行えます。\n\n${SNS_VIDEO_CONSENT_LIFF_URL}\n\n同意後、振込先を登録する場合は「口座登録」と送信してください。口座情報をこのLINEトークへ送信しないでください。`);
}

async function sendStaffSnsBankGuide(replyToken) {
  if (!BANK_INFO_ENCRYPTION_KEY || String(BANK_INFO_ENCRYPTION_KEY).length < 32 || !LINE_LOGIN_CHANNEL_ID || !LIFF_ID || !SNS_VIDEO_LIFF_URL) {
    await replyToUser(replyToken, '口座登録の受付準備中です。恐れ入りますが、管理者へご連絡ください。');
    return;
  }
  await replyToUser(replyToken, `【SNS動画施策｜振込先口座登録】\n以下の専用フォームを開いて入力してください。口座情報は、このLINEトークには送信しないでください。\n\n${SNS_VIDEO_LIFF_URL}`);
}

// STAFFは勤怠・経費・シフト・日報・SNS動画施策をまとめて扱うスタッフ用主チャネル。
// SNS同意だけは、古い即時保存ではなく本人確認を伴うLIFF画面を必ず案内する。
async function handleStaffMainTextMessage(uid, text, replyToken, messageId = null) {
  if (['参加同意', '参加同意内容', 'SNS動画施策', 'SNS動画施策の同意'].includes(text)) {
    await sendStaffSnsConsentGuide(replyToken);
    return;
  }
  if (/^同意します[。！!]?$/u.test(text)) {
    await sendStaffSnsConsentGuide(replyToken, 'ありがとうございます。本人確認を伴う記録のため、同意は専用画面から受け付けています。画面内の同意ボタンを押して完了してください。');
    return;
  }
  if (text === '口座登録' || text === '振込先登録' || text === '口座情報登録') {
    await sendStaffSnsBankGuide(replyToken);
    return;
  }
  if (text === 'マニュアル' || text === '使い方') {
    await replyToUser(replyToken, '【TRB Bike Tour STAFF｜操作案内】\n勤怠・経費・シフト・日報・SNS動画施策をこのアカウントから操作できます。\n\nSNS動画施策は、参加同意を「参加同意」、振込先口座の登録を「口座登録」と送信してください。\n\nスタッフ用マニュアル：\nhttps://trbsystemdev-blip.github.io/trb-liff/manual.html');
    return;
  }
  await handleTextMessage(uid, text, replyToken, messageId);
}

async function processLineChannelEvent(event, channelKey) {
  const channel = getLineChannelConfig(channelKey);
  return lineChannelContext.run({ key: channelKey, ...channel }, async () => {
    const uid = event && event.source && event.source.userId;
    const replyToken = event && event.replyToken;
    if (!uid || !replyToken) return;

    // STAFFを利用したスタッフは、承認・却下などの後続PushもSTAFFへ返す。
    // legacy側の利用だけでは既存の送信先を変えない。
    if (channelKey === 'staff') await rememberPreferredLineChannel(uid, 'staff');

    if (event.type === 'message' && event.message) {
      if (event.message.type === 'text') {
        const text = String(event.message.text || '').trim();
        if (channelKey === 'staff') {
          await handleStaffMainTextMessage(uid, text, replyToken, event.message.id || null);
        } else {
          await handleTextMessage(uid, text, replyToken, event.message.id || null);
        }
      } else if (event.message.type === 'location') {
        await handleLocation(uid, event.message.latitude, event.message.longitude, replyToken);
      } else if (event.message.type === 'image') {
        await handleExpenseReceiptImage(uid, event.message.id, replyToken);
      }
      return;
    }

    if (event.type === 'follow') {
      await ensureUserExists(uid);
      const welcome = channelKey === 'staff'
        ? 'TRB Bike Tour STAFFへようこそ！\n\nこのアカウントで、出勤・退勤打刻、打刻申告、日報、シフト、経費報告、入金報告、SNS動画施策の参加同意・口座登録を操作できます。\n\n打刻は「打刻」と送信後、位置情報を送ってください。SNS動画施策は「参加同意」、口座登録は「口座登録」と送信してください。'
        : 'TRB勤怠管理システムへようこそ！\nメニューから操作してください。\n\n出勤・退勤は「打刻」ボタンから位置情報を送信してください。';
      await replyToUser(replyToken, welcome);
    }
  });
}

// --- エンドポイント ---
// 既存TRB Bike Tour／勤怠用チャネル。動作とURLを維持する。
app.post('/webhook', async (req, res) => {
  try {
    const events = req.body && req.body.events;
    if (!Array.isArray(events) || events.length === 0) return res.status(200).send('OK');
    for (const event of events) await processLineChannelEvent(event, 'legacy');
    return res.status(200).send('OK');
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(500).send('Error');
  }
});

// TRB Bike Tour STAFF（@628wxzwj）用。勤怠とSNS動画施策を同じ主チャネルで扱う。
// STAFFチャネルのシークレットによる署名検証が通ったイベントだけを受け付ける。
app.post('/webhook/sns-video-staff', async (req, res) => {
  if (!TRB_STAFF_LINE_CHANNEL_ACCESS_TOKEN || !TRB_STAFF_LINE_CHANNEL_SECRET) {
    console.error('STAFF SNS webhook is not configured');
    return res.status(503).send('STAFF SNS webhook is not configured');
  }
  if (!verifyLineWebhookSignature(req.rawBody, req.get('x-line-signature'), TRB_STAFF_LINE_CHANNEL_SECRET)) {
    console.warn('STAFF SNS webhook signature verification failed');
    return res.status(401).send('Invalid signature');
  }
  try {
    const events = req.body && req.body.events;
    if (!Array.isArray(events) || events.length === 0) return res.status(200).send('OK');

    for (const event of events) await processLineChannelEvent(event, 'staff');
    return res.status(200).send('OK');
  } catch (err) {
    console.error('STAFF SNS webhook error:', err);
    return res.status(500).send('Error');
  }
});

// LIFF用エンドポイント
app.get('/api/liff', async (req, res) => {
  const { action, lineUid, ym } = req.query;
  if (!lineUid) return res.json({ success: false, error: 'lineUid is required' });

  if (action === 'getUserInfo') {
    const user = await getUserInfo(lineUid);
    if (!user) return res.json({ success: false, error: 'User not found' });
    return res.json({ success: true, user: user });
  }

  if (action === 'getAttendanceData') {
    if (!ym) return res.json({ success: false, error: 'ym is required' });
    const user = await getUserInfo(lineUid);
    if (!user) return res.json({ success: false, error: 'User not found' });

    const year = ym.substring(0, 4);
    const month = ym.substring(4, 6);
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
    const endDate = `${year}-${month}-${String(lastDay).padStart(2, '0')}`;

    const { data: monthRes } = await supabase
      .from('attendance')
      .select('*')
      .eq('line_uid', lineUid)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true });
    
    let records = [];
    let totalWorkMin = 0;
    let totalPay = 0;
    let workDays = 0;

    if (monthRes) {
      records = monthRes.map(r => {
        const reserveOnly = r.reserve_only === true;
        const wMin = r.work_minutes || 0;
        const { penalty, rain, transport, dayPay } = calcDayPay({
          workMinutes: wMin,
          hourlyWage: user.hourlyWage,
          penalty: r.penalty,
          rainAllowance: r.rain_allowance,
          transportation: r.transportation,
          reserveOnly
        });
        const guide = guideBreakdownForDisplay(isGuideRole(user), r);

        totalWorkMin += wMin;
        totalPay += dayPay;
        if (r.clock_in) workDays++;

        return {
          date: r.date,
          clockIn: r.clock_in ? r.clock_in.substring(0, 5) : null,
          clockOut: r.clock_out ? r.clock_out.substring(0, 5) : null,
          workMin: wMin,
          workHours: reserveOnly ? 'リザーブのみ' : formatWorkHours(wMin, guide),
          tourCount: guide ? guide.dayTours : null,
          nightTourCount: guide ? guide.nightTours : null,
          extraMinutes: guide ? guide.extraMinutes : null,
          reserveOnly: reserveOnly,
          penalty: penalty,
          rain: rain,
          transport: transport,
          dayPay: dayPay
        };
      });
    }

    const todayStr = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd');
    const { data: todayRes } = await supabase
      .from('attendance')
      .select('*')
      .eq('line_uid', lineUid)
      .eq('date', todayStr)
      .single();
      
    let todayData = null;
    if (todayRes) {
      todayData = {
        clockIn: todayRes.clock_in ? todayRes.clock_in.substring(0, 5) : null,
        clockOut: todayRes.clock_out ? todayRes.clock_out.substring(0, 5) : null,
        workMin: todayRes.work_minutes || 0,
        reserveOnly: todayRes.reserve_only === true
      };
    }

    // ガイドの口コミ加算（月ごとに管理者が件数を入力）
    let reviewCount = 0;
    let reviewBonus = 0;
    if (isGuideRole(user)) {
      const { data: reviewRow } = await supabase
        .from('guide_review_counts')
        .select('review_count')
        .eq('line_uid', lineUid)
        .eq('ym', `${year}-${month}`)
        .maybeSingle();
      reviewCount = reviewRow ? (reviewRow.review_count || 0) : 0;
      reviewBonus = calcReviewBonus(reviewCount);
      totalPay += reviewBonus;
    }

    const { data: shiftRes } = await supabase
      .from('shifts')
      .select('*')
      .eq('line_uid', lineUid)
      .gte('shift_date', startDate)
      .lte('shift_date', endDate)
      .order('shift_date', { ascending: true });
      
    let shifts = [];
    if (shiftRes) {
      shifts = shiftRes.map(r => ({
        date: r.shift_date,
        type: r.shift_type,
        startTime: r.start_time ? String(r.start_time).substring(0, 5) : null,
        endTime: r.end_time ? String(r.end_time).substring(0, 5) : null
      }));
    }

    return res.json({
      success: true,
      userName: user.name,
      role: user.role,
      hourlyWage: user.hourlyWage,
      today: todayData,
      summary: {
        workDays: workDays,
        totalWorkHours: `${Math.floor(totalWorkMin/60)}時間${totalWorkMin%60}分`,
        totalPay: totalPay,
        reviewCount: reviewCount,
        reviewBonus: reviewBonus,
        breakMinutes: BREAK_MINUTES
      },
      records: records,
      shifts: shifts
    });
  }

  res.json({ success: false, error: 'Unknown action' });
});

app.post('/api/action', async (req, res) => {
  const { action, lineUid, entries } = req.body;
  if (!lineUid) return res.json({ success: false, error: 'lineUid is required' });

  if (action === 'saveShifts') {
    const user = await getUserInfo(lineUid);
    if (!user) return res.json({ success: false, error: 'User not found' });
    if (user.isActive === false) return res.json({ success: false, error: 'このスタッフ登録は無効化されています。シフト希望は送信できません。' });
    if (!Array.isArray(entries) || entries.length === 0) {
      return res.json({ success: false, error: 'シフト希望を1件以上指定してください。' });
    }

    let saved = 0;
    for (const e of entries) {
      const type = String(e.type || '').trim();
      const startTime = e.startTime || null;
      const endTime = e.endTime || null;
      if (!e.date || !['出勤希望', '休み希望'].includes(type)) {
        return res.json({ success: false, error: 'シフト希望の内容が正しくありません。' });
      }
      if (type === '出勤希望') {
        const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
        if (!timePattern.test(String(startTime)) || !timePattern.test(String(endTime)) || startTime >= endTime) {
          return res.json({ success: false, error: '出勤希望は開始時刻・終了時刻を正しく入力してください。' });
        }
      }
      const { data: existing } = await supabase
        .from('shifts')
        .select('id')
        .eq('line_uid', lineUid)
        .eq('shift_date', e.date)
        .single();
        
      if (existing) {
        const { error: updateError } = await supabase
          .from('shifts')
          .update({
            shift_type: type,
            start_time: type === '出勤希望' ? startTime : null,
            end_time: type === '出勤希望' ? endTime : null
          })
          .eq('id', existing.id);
        if (updateError) {
          console.error('saveShifts update error:', updateError);
          return res.json({ success: false, error: 'シフト希望の更新に失敗しました。通知は送信されていません。' });
        }
      } else {
        const { error: insertError } = await supabase
          .from('shifts')
          .insert([{
            line_uid: lineUid,
            shift_date: e.date,
            shift_type: type,
            start_time: type === '出勤希望' ? startTime : null,
            end_time: type === '出勤希望' ? endTime : null
          }]);
        if (insertError) {
          console.error('saveShifts insert error:', insertError);
          return res.json({ success: false, error: 'シフト希望の保存に失敗しました。通知は送信されていません。' });
        }
      }
      saved++;
    }
    const notification = await notifyShiftSubmission(user, lineUid, entries);
    return res.json({ success: true, saved: saved, notification: notification });
  }

  if (action === 'saveReport') {
    const { reportData } = req.body;
    if (!reportData) return res.json({ success: false, error: 'reportData is required' });

    const todayStr = format(toZonedTime(new Date(), 'Asia/Tokyo'), 'yyyy-MM-dd');
    await supabase.from('reports').insert([{
      line_uid: lineUid,
      date: todayStr,
      task_type: reportData.taskType || reportData.tourType || '',
      count: reportData.count || '',
      note: reportData.note || ''
    }]);

    // LINEに通知
    const user = await getUserInfo(lineUid);
    const name = user ? user.name : lineUid;
    const msg = `【日報受信】\n名前：${name}\n業務：${reportData.taskType || reportData.tourType || ''}\n数量：${reportData.count || '-'}\n備考：${reportData.note || 'なし'}`;
    await pushToUser(lineUid, msg);

    return res.json({ success: true });
  }

  res.json({ success: false, error: 'Unknown action' });
});

// --- SNS動画施策：LIFF専用口座登録フォーム ---
// LINEの署名検証とは別に、LIFFのIDトークンをサーバー側で検証して提出者を確定する。
async function verifyLiffIdToken(idToken) {
  if (!LINE_LOGIN_CHANNEL_ID) throw new Error('LIFF_LOGIN_CHANNEL_NOT_CONFIGURED');
  if (!idToken || typeof idToken !== 'string' || idToken.length < 20) throw new Error('LIFF_ID_TOKEN_REQUIRED');
  try {
    const params = new URLSearchParams({ id_token: idToken, client_id: LINE_LOGIN_CHANNEL_ID });
    const response = await axios.post('https://api.line.me/oauth2/v2.1/verify', params.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 8000
    });
    if (!response.data || !response.data.sub) throw new Error('LIFF_ID_TOKEN_INVALID');
    return response.data;
  } catch (err) {
    if (err && err.response && err.response.status === 400) throw new Error('LIFF_ID_TOKEN_INVALID');
    if (err && err.code === 'ECONNABORTED') throw new Error('LIFF_ID_TOKEN_TIMEOUT');
    throw err;
  }
}

function liffApiError(res, status, message) {
  return res.status(status).json({ success: false, error: message });
}

function requireSnsVideoFormOrigin(req, res, next) {
  const origin = req.headers.origin;
  if (origin === SNS_VIDEO_FORM_ORIGIN) return next();
  return liffApiError(res, 403, 'このフォームからの送信だけを受け付けます。LINEの登録リンクから開き直してください。');
}

app.get('/sns-video-bank', (req, res) => {
  try {
    // fs.readFileSyncとprocess.cwd()の組合せにより、VercelのNode File Traceが
    // public配下のLIFFフォームをServerless Functionへ同梱できるようにする。
    const formFilename = req.query.mode === 'consent' ? 'sns-video-consent.html' : 'sns-video-bank.html';
    const formPath = path.join(process.cwd(), 'public', formFilename);
    const formHtml = fs.readFileSync(formPath, 'utf8');
    return res.type('html').send(formHtml);
  } catch (err) {
    console.error('sns-video liff form load error:', err.message);
    return res.status(500).send('口座登録フォームを読み込めませんでした。管理者へご連絡ください。');
  }
});

app.get('/api/sns-video/liff-config', (req, res) => {
  if (!LIFF_ID || !LINE_LOGIN_CHANNEL_ID || !BANK_INFO_ENCRYPTION_KEY || String(BANK_INFO_ENCRYPTION_KEY).length < 32) {
    return liffApiError(res, 503, '口座登録フォームは準備中です。管理者へご連絡ください。');
  }
  return res.json({ success: true, liffId: LIFF_ID, formVersion: SNS_VIDEO_LIFF_FORM_VERSION });
});

// SNS動画施策：既存登録スタッフは、LINEトークへ個人情報を送らずに参加同意内容を閲覧・同意できる。
app.post('/api/sns-video/liff-consent', requireSnsVideoFormOrigin, async (req, res) => {
  const idToken = req.body && req.body.idToken;
  if (!idToken) return liffApiError(res, 400, 'LINEで本人確認できませんでした。LINEアプリ内から開き直してください。');
  try {
    const lineProfile = await verifyLiffIdToken(idToken);
    const lineUid = lineProfile.sub;
    const user = await getUserInfo(lineUid);
    if (!user || !String(user.name || '').trim() || user.name === lineUid) {
      return liffApiError(res, 403, 'スタッフ登録を確認できません。先にLINEで「登録」と送信し、氏名を登録してください。役職未登録でもSNS動画施策は利用できます。');
    }
    if (user.isActive === false) {
      return liffApiError(res, 403, 'このスタッフ登録は無効化されています。管理者へご連絡ください。');
    }
    await saveSnsVideoConsent(lineUid, null);
    const { error: accessLogError } = await supabase.from('sns_video_bank_account_access_logs').insert({
      line_uid: lineUid,
      accessed_at: new Date().toISOString(),
      access_purpose: 'liff_sns_video_consent',
      accessed_by: lineUid,
      access_outcome: 'consented',
      access_method: 'liff_form'
    });
    if (accessLogError) console.error('sns-video liff consent access log error:', accessLogError.message);
    return res.json({ success: true, userName: user.name });
  } catch (err) {
    const knownError = ['LIFF_ID_TOKEN_REQUIRED', 'LIFF_ID_TOKEN_INVALID', 'LIFF_ID_TOKEN_TIMEOUT'];
    if (knownError.includes(err.message)) {
      const messages = {
        LIFF_ID_TOKEN_REQUIRED: 'LINEで本人確認できませんでした。LINEアプリ内から開き直してください。',
        LIFF_ID_TOKEN_INVALID: 'LINEで本人確認できませんでした。LINEアプリ内から開き直してください。',
        LIFF_ID_TOKEN_TIMEOUT: '本人確認に時間がかかっています。時間をおいて再度お試しください。'
      };
      return liffApiError(res, 400, messages[err.message]);
    }
    console.error('sns-video liff consent save error:', err.message);
    return liffApiError(res, 500, '参加同意を保存できませんでした。時間をおいて再度お試しください。');
  }
});

app.post('/api/sns-video/liff-account', requireSnsVideoFormOrigin, async (req, res) => {
  const input = req.body || {};
  const validated = validateLiffBankFormInput(input);
  if (!validated.ok) return liffApiError(res, 400, validated.message);
  if (!BANK_INFO_ENCRYPTION_KEY || String(BANK_INFO_ENCRYPTION_KEY).length < 32) return liffApiError(res, 503, '口座情報の保存設定が未完了です。');

  try {
    const lineProfile = await verifyLiffIdToken(input.idToken);
    const lineUid = lineProfile.sub;
    const user = await getUserInfo(lineUid);
    if (!user || !String(user.name || '').trim() || user.name === lineUid) {
      return liffApiError(res, 403, 'スタッフ登録を確認できません。先にLINEで「登録」と送信し、氏名を登録してください。役職未登録でもSNS動画施策は利用できます。');
    }
    if (user.isActive === false) {
      return liffApiError(res, 403, 'このスタッフ登録は無効化されています。管理者へご連絡ください。');
    }

    const { data: consent, error: consentError } = await supabase
      .from('sns_video_consents')
      .select('line_uid')
      .eq('line_uid', lineUid)
      .maybeSingle();
    if (consentError) throw consentError;
    if (!consent) return liffApiError(res, 403, '参加同意を確認できません。先にLINEで「同意します」と送信してください。');

    const now = new Date().toISOString();
    const { error } = await supabase.from('sns_video_bank_accounts').upsert({
      line_uid: lineUid,
      bank_name_encrypted: encryptObject({ value: validated.value.bankName }, BANK_INFO_ENCRYPTION_KEY),
      branch_name_encrypted: encryptObject({ value: validated.value.branchName }, BANK_INFO_ENCRYPTION_KEY),
      account_type_encrypted: encryptObject({ value: validated.value.accountType }, BANK_INFO_ENCRYPTION_KEY),
      account_number_encrypted: encryptObject({ value: validated.value.accountNumber }, BANK_INFO_ENCRYPTION_KEY),
      account_holder_kana_encrypted: encryptObject({ value: validated.value.accountHolderKana }, BANK_INFO_ENCRYPTION_KEY),
      submission_status: 'complete',
      submission_source: 'liff_form',
      form_version: SNS_VIDEO_LIFF_FORM_VERSION,
      form_submitted_at: now,
      submitted_at: now,
      updated_at: now
    }, { onConflict: 'line_uid' });
    if (error) throw error;

    await clearBankAccountDraft(lineUid);
    await setUserState(lineUid, '');
    await supabase.from('sns_video_bank_account_access_logs').insert({
      line_uid: lineUid,
      accessed_at: now,
      access_purpose: 'liff_form_submission',
      accessed_by: lineUid,
      access_outcome: 'saved'
    });
    return res.json({ success: true, accountLast4: maskAccountNumber(validated.value.accountNumber) });
  } catch (err) {
    const knownError = ['LIFF_ID_TOKEN_REQUIRED', 'LIFF_ID_TOKEN_INVALID', 'LIFF_ID_TOKEN_TIMEOUT'];
    if (knownError.includes(err.message)) {
      const messages = {
        LIFF_ID_TOKEN_REQUIRED: 'LINEで本人確認できませんでした。フォームをLINEアプリ内から開き直してください。',
        LIFF_ID_TOKEN_INVALID: 'LINEで本人確認できませんでした。フォームをLINEアプリ内から開き直してください。',
        LIFF_ID_TOKEN_TIMEOUT: '本人確認に時間がかかっています。時間をおいて再度お試しください。'
      };
      return liffApiError(res, 400, messages[err.message]);
    }
    console.error('sns-video liff account save error:', err.message);
    return liffApiError(res, 500, '口座情報を保存できませんでした。時間をおいて再度お試しください。');
  }
});

// --- 管理者向けAPIエンドポイント ---
// 簡易パスワード認証ミドルウェア
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD; // HANDOFF: fixed fallback omitted; not a deployment patch.
function getConfiguredAdminPassword() {
  const configuredPassword = process.env.ADMIN_PASSWORD;
  if (typeof configuredPassword !== 'string') return null;
  if (configuredPassword.trim().length < 12) return null;
  return configuredPassword;
}
// ログイン保持用トークン。パスワードの代わりにブラウザへ保存する「期限つきの通行証」。
// 署名鍵はサーバーだけが持つ値から作るため、環境変数やDBの追加は不要。
// ADMIN_PASSWORDを変更すると、発行済みのトークンはすべて無効になる。
const ADMIN_SESSION_DAYS = 7;
function signAdminSession(expiresAt) {
  const key = crypto.createHmac('sha256', String(SUPABASE_KEY)).update(`trb-admin-session:${ADMIN_PASSWORD}`).digest();
  return crypto.createHmac('sha256', key).update(`v1.${expiresAt}`).digest('hex');
}
function createAdminSession(now = Date.now()) {
  const expiresAt = now + ADMIN_SESSION_DAYS * 24 * 60 * 60 * 1000;
  return { token: `v1.${expiresAt}.${signAdminSession(expiresAt)}`, expiresAt };
}
function isValidAdminSession(token, now = Date.now()) {
  if (!ADMIN_PASSWORD || !SUPABASE_KEY) return false;
  const matched = /^v1\.(\d{13})\.([0-9a-f]{64})$/.exec(String(token || ''));
  if (!matched || Number(matched[1]) <= now) return false;
  return passwordMatches(matched[2], signAdminSession(matched[1]));
}
function adminAuth(req, res, next) {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (bearer && isValidAdminSession(bearer[1])) return next();
  const pw = req.headers['x-admin-password'] || req.query.adminPassword || (req.body && req.body.adminPassword);
  // ADMIN_PASSWORDが未設定のときは、必ず拒否する。
  if (!ADMIN_PASSWORD || !passwordMatches(pw, ADMIN_PASSWORD)) {
    return res.status(401).json({ success: false, code: 'ADMIN_AUTH_REQUIRED', error: '認証エラー' });
  }
  next();
}

// ログイン：管理者パスワードを確認し、期限つきトークンを返す
app.post('/api/admin/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_PASSWORD || !SUPABASE_KEY || !passwordMatches(req.body && req.body.adminPassword, ADMIN_PASSWORD)) {
    return res.status(401).json({ success: false, code: 'ADMIN_AUTH_REQUIRED', error: '認証エラー' });
  }
  return res.json({ success: true, ...createAdminSession() });
});

async function writeBankAccountAccessLog({ lineUid, viewerName = null, purpose, outcome, req }) {
  const { ipAddress, userAgent } = getRequestAuditContext(req);
  const { error } = await supabase.from('sns_video_bank_account_access_logs').insert({
    line_uid: lineUid || 'unknown',
    accessed_at: new Date().toISOString(),
    access_purpose: purpose || 'payment_confirmation',
    accessed_by: viewerName,
    access_outcome: outcome,
    access_method: 'admin_dashboard',
    ip_address: ipAddress || null,
    user_agent: userAgent || null
  });
  if (error) {
    console.error('writeBankAccountAccessLog error:', error.message);
    return false;
  }
  return true;
}

async function writeStaffAdministrationAuditLog({ lineUid, staffName = null, action, reason, operatorName, outcome, req }) {
  const { ipAddress, userAgent } = getRequestAuditContext(req);
  const { error } = await supabase.from('staff_administration_audit_logs').insert({
    line_uid: lineUid || 'system',
    staff_name: staffName,
    action,
    action_reason: reason,
    performed_by: operatorName,
    outcome,
    performed_at: new Date().toISOString(),
    ip_address: ipAddress || null,
    user_agent: userAgent || null
  });
  if (error) {
    console.error('writeStaffAdministrationAuditLog error:', error.message);
    return false;
  }
  return true;
}

async function getOriginalPasswordSetting() {
  const { data, error } = await supabase
    .from('sns_video_bank_original_password_settings')
    .select('password_hash, updated_at, updated_by')
    .eq('id', 1)
    .maybeSingle();
  return { data, error };
}

// スタッフ一覧取得
app.get('/api/admin/users', adminAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('users')
    .select('*')
    .order('name', { ascending: true });
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true, users: data });
});

// SNS動画施策：同意・口座提出状況一覧。口座の平文は返さず、下4桁等だけを表示する。
app.get('/api/admin/sns-video-submissions', adminAuth, async (req, res) => {
  const { data: users, error: usersError } = await supabase
    .from('users')
    .select('line_uid, name, role, is_active')
    .order('name', { ascending: true });
  if (usersError) return res.json({ success: false, error: usersError.message });

  const [{ data: consents, error: consentError }, { data: accounts, error: accountError }] = await Promise.all([
    supabase.from('sns_video_consents').select('line_uid, consented_at'),
    supabase.from('sns_video_bank_accounts').select('line_uid, account_number_encrypted, account_holder_kana_encrypted, submission_status, submitted_at')
  ]);
  if (consentError || accountError) return res.json({ success: false, error: (consentError || accountError).message });

  const consentMap = new Map((consents || []).map(row => [row.line_uid, row]));
  const accountMap = new Map((accounts || []).map(row => [row.line_uid, row]));
  const records = (users || []).map(user => {
    const consent = consentMap.get(user.line_uid);
    const account = accountMap.get(user.line_uid);
    let accountLast4 = null;
    let accountHolderKanaMasked = null;
    if (account && BANK_INFO_ENCRYPTION_KEY) {
      try {
        accountLast4 = maskAccountNumber(decryptObject(account.account_number_encrypted, BANK_INFO_ENCRYPTION_KEY).value);
        accountHolderKanaMasked = maskHolderKana(decryptObject(account.account_holder_kana_encrypted, BANK_INFO_ENCRYPTION_KEY).value);
      } catch (err) {
        console.error('sns-video-submissions decrypt error:', err.message);
      }
    }
    return {
      lineUid: user.line_uid,
      name: user.name || '未設定',
      role: user.role || '',
      isActive: user.is_active !== false,
      consentedAt: consent ? consent.consented_at : null,
      accountStatus: account ? account.submission_status : 'not_submitted',
      accountSubmittedAt: account ? account.submitted_at : null,
      accountLast4,
      accountHolderKanaMasked
    };
  });
  return res.json({ success: true, records });
});

// SNS動画施策：支払い担当者だけが、理由と管理者パスワードの再入力後に対象者1名の口座原本を確認する。
// 通常一覧・CSVにはこのAPIの平文値を使用しない。
app.post('/api/admin/sns-video-bank-account-original', adminAuth, async (req, res) => {
  const validated = normalizeDisclosureRequest(req.body || {});
  const rawLineUid = String((req.body && req.body.lineUid) || '').trim().slice(0, 128);
  const rawViewerName = String((req.body && req.body.viewerName) || '').trim().slice(0, 100);
  const rawPurpose = String((req.body && req.body.purpose) || '').trim().replace(/\s+/g, ' ').slice(0, 300);

  if (!validated.ok) {
    await writeBankAccountAccessLog({
      lineUid: rawLineUid,
      viewerName: rawViewerName || null,
      purpose: rawPurpose || 'payment_confirmation',
      outcome: 'rejected_invalid_request',
      req
    });
    return liffApiError(res, 400, validated.message);
  }

  const { lineUid, viewerName, purpose, disclosurePassword } = validated.value;
  const { data: passwordSetting, error: passwordSettingError } = await getOriginalPasswordSetting();
  if (passwordSettingError) {
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'rejected_original_password_setting_lookup', req });
    return liffApiError(res, 503, '支払い用原本確認パスワードの設定を確認できません。SQL移行を確認してください。');
  }
  if (!passwordSetting) {
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'rejected_original_password_not_initialized', req });
    return liffApiError(res, 403, '支払い用原本確認パスワードが未設定です。管理画面で初期設定してください。');
  }
  if (!verifyDisclosurePassword(disclosurePassword, passwordSetting.password_hash)) {
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'rejected_reauthentication', req });
    return liffApiError(res, 401, '原本確認用パスワードが一致しません。口座原本は表示されません。');
  }

  if (!BANK_INFO_ENCRYPTION_KEY || String(BANK_INFO_ENCRYPTION_KEY).length < 32) {
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'rejected_encryption_key_unavailable', req });
    return liffApiError(res, 503, '口座情報の復号設定を確認できません。');
  }

  const [{ data: account, error: accountError }, { data: user, error: userError }] = await Promise.all([
    supabase.from('sns_video_bank_accounts')
      .select('line_uid, bank_name_encrypted, branch_name_encrypted, account_type_encrypted, account_number_encrypted, account_holder_kana_encrypted, submitted_at')
      .eq('line_uid', lineUid)
      .maybeSingle(),
    supabase.from('users').select('line_uid, name, role').eq('line_uid', lineUid).maybeSingle()
  ]);
  if (accountError || userError) {
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'failed_data_lookup', req });
    return liffApiError(res, 500, '口座情報を確認できませんでした。');
  }
  if (!account || !user) {
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'not_found', req });
    return liffApiError(res, 404, '対象スタッフの登録済み口座が見つかりません。');
  }

  try {
    const original = {
      name: user.name || '未設定',
      role: user.role || '',
      bankName: decryptObject(account.bank_name_encrypted, BANK_INFO_ENCRYPTION_KEY).value,
      branchName: decryptObject(account.branch_name_encrypted, BANK_INFO_ENCRYPTION_KEY).value,
      accountType: decryptObject(account.account_type_encrypted, BANK_INFO_ENCRYPTION_KEY).value,
      accountNumber: decryptObject(account.account_number_encrypted, BANK_INFO_ENCRYPTION_KEY).value,
      accountHolderKana: decryptObject(account.account_holder_kana_encrypted, BANK_INFO_ENCRYPTION_KEY).value,
      submittedAt: account.submitted_at
    };
    const logged = await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'viewed', req });
    if (!logged) return liffApiError(res, 503, '監査ログを保存できないため、口座原本は表示しません。SQL移行を確認してください。');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, original, expiresInSeconds: 60 });
  } catch (err) {
    console.error('sns-video-bank-account-original decrypt error:', err.message);
    await writeBankAccountAccessLog({ lineUid, viewerName, purpose, outcome: 'failed_decryption', req });
    return liffApiError(res, 500, '口座情報を復号できませんでした。暗号化鍵の設定を確認してください。');
  }
});

// 原本確認用の専用パスワード状態。ハッシュ・値は返さない。
app.get('/api/admin/sns-video-bank-password-status', adminAuth, async (req, res) => {
  const { data, error } = await getOriginalPasswordSetting();
  if (error) return res.status(503).json({ success: false, error: '原本確認パスワード設定を確認できません。SQL移行を確認してください。' });
  return res.json({ success: true, configured: Boolean(data), updatedAt: data ? data.updated_at : null, updatedBy: data ? data.updated_by : null });
});

// 現在の管理者パスワードで再認証してから、原本確認用の専用パスワードを設定・変更する。
app.post('/api/admin/sns-video-bank-password', adminAuth, async (req, res) => {
  const validated = normalizePasswordSetupRequest(req.body || {});
  const rawOperatorName = String((req.body && req.body.operatorName) || '').trim().slice(0, 100);
  const rawPurpose = String((req.body && req.body.purpose) || '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (!validated.ok) return res.status(400).json({ success: false, error: validated.message });
  const { operatorName, purpose, currentAdminPassword, currentDisclosurePassword, newDisclosurePassword } = validated.value;
  const configuredAdminPassword = getConfiguredAdminPassword();
  if (!configuredAdminPassword || !passwordMatches(currentAdminPassword, configuredAdminPassword)) {
    await writeStaffAdministrationAuditLog({ lineUid: 'system', action: 'bank_original_password_change', reason: rawPurpose || '未入力', operatorName: rawOperatorName || 'unknown', outcome: 'rejected_admin_reauthentication', req });
    return res.status(401).json({ success: false, error: '現在の管理者パスワードが一致しません。変更していません。' });
  }
  const { data: existing, error: existingError } = await getOriginalPasswordSetting();
  if (existingError) return res.status(503).json({ success: false, error: '原本確認パスワード設定を確認できません。SQL移行を確認してください。' });
  if (existing && !verifyDisclosurePassword(currentDisclosurePassword, existing.password_hash)) {
    await writeStaffAdministrationAuditLog({ lineUid: 'system', action: 'bank_original_password_change', reason: purpose, operatorName, outcome: 'rejected_current_original_password', req });
    return res.status(401).json({ success: false, error: '現在の原本確認用パスワードが一致しません。変更していません。' });
  }
  const now = new Date().toISOString();
  const { error: saveError } = await supabase.from('sns_video_bank_original_password_settings').upsert({
    id: 1,
    password_hash: hashDisclosurePassword(newDisclosurePassword),
    updated_at: now,
    updated_by: operatorName,
    update_purpose: purpose
  }, { onConflict: 'id' });
  if (saveError) return res.status(500).json({ success: false, error: '原本確認用パスワードを保存できませんでした。' });
  const outcome = existing ? 'bank_original_password_changed' : 'bank_original_password_initialized';
  if (!await writeStaffAdministrationAuditLog({ lineUid: 'system', action: 'bank_original_password_change', reason: purpose, operatorName, outcome, req })) {
    return res.status(503).json({ success: false, error: '監査ログを保存できないため、変更結果を確認してください。' });
  }
  return res.json({ success: true, configured: true, changed: Boolean(existing) });
});

async function findStaffByUid(lineUid) {
  const { data, error } = await supabase.from('users').select('line_uid, name, role, is_active').eq('line_uid', lineUid).maybeSingle();
  return { data, error };
}

async function validateStaffAdministrationAction(req, res, actionLabel) {
  const validated = normalizeStaffActionRequest(req.body || {}, actionLabel);
  if (!validated.ok) {
    res.status(400).json({ success: false, error: validated.message });
    return null;
  }
  const configuredAdminPassword = getConfiguredAdminPassword();
  if (!configuredAdminPassword || !passwordMatches(validated.value.currentAdminPassword, configuredAdminPassword)) {
    res.status(401).json({ success: false, error: '現在の管理者パスワードが一致しません。操作していません。' });
    return null;
  }
  return validated.value;
}

async function validateStaffRoleChange(req, res) {
  const validated = normalizeRoleChangeRequest(req.body || {});
  if (!validated.ok) {
    res.status(400).json({ success: false, error: validated.message });
    return null;
  }
  const configuredAdminPassword = getConfiguredAdminPassword();
  if (!configuredAdminPassword || !passwordMatches(validated.value.currentAdminPassword, configuredAdminPassword)) {
    res.status(401).json({ success: false, error: '現在の管理者パスワードが一致しません。変更していません。' });
    return null;
  }
  return validated.value;
}

async function countStaffRelatedRecords(lineUid) {
  const targets = [
    ['attendance', '勤怠'], ['reports', '日報'], ['shifts', 'シフト'], ['expenses', '経費'],
    ['sns_video_consents', 'SNS参加同意'], ['sns_video_bank_account_drafts', 'SNS口座下書き'],
    ['sns_video_bank_accounts', 'SNS口座登録'], ['sns_video_bank_account_access_logs', 'SNS口座監査ログ']
  ];
  const results = await Promise.all(targets.map(async ([table, label]) => {
    const { count, error } = await supabase.from(table).select('line_uid', { count: 'exact', head: true }).eq('line_uid', lineUid);
    if (error) throw error;
    return { label, count: count || 0 };
  }));
  return results.filter(row => row.count > 0);
}

// 役職は誤入力による給与・勤怠の誤解釈を避けるため、実施者、理由、管理者再認証、確認語を必須にする。
app.post('/api/admin/staff/role', adminAuth, async (req, res) => {
  const action = await validateStaffRoleChange(req, res);
  if (!action) return;
  const { data: staff, error } = await findStaffByUid(action.lineUid);
  if (error || !staff) return res.status(404).json({ success: false, error: '対象スタッフが見つかりません。' });
  if (staff.role === action.newRole) return res.json({ success: true, unchanged: true });
  const { error: updateError } = await supabase.from('users').update({ role: action.newRole }).eq('line_uid', action.lineUid);
  if (updateError) return res.status(500).json({ success: false, error: '役職を変更できませんでした。' });
  await writeStaffAdministrationAuditLog({
    lineUid: action.lineUid,
    staffName: staff.name,
    action: 'staff_role_change',
    reason: `${action.reason}（${staff.role || '役職未設定'} → ${action.newRole}）`,
    operatorName: action.operatorName,
    outcome: 'completed',
    req
  });
  return res.json({ success: true, role: action.newRole });
});

app.post('/api/admin/staff/deactivate', adminAuth, async (req, res) => {
  const action = await validateStaffAdministrationAction(req, res, '無効化');
  if (!action) return;
  const { data: staff, error } = await findStaffByUid(action.lineUid);
  if (error || !staff) return res.status(404).json({ success: false, error: '対象スタッフが見つかりません。' });
  const { error: updateError } = await supabase.from('users').update({
    is_active: false, state: '', deactivated_at: new Date().toISOString(), deactivated_by: action.operatorName, deactivation_reason: action.reason
  }).eq('line_uid', action.lineUid);
  if (updateError) return res.status(500).json({ success: false, error: 'スタッフを無効化できませんでした。SQL移行を確認してください。' });
  await writeStaffAdministrationAuditLog({ lineUid: action.lineUid, staffName: staff.name, action: 'staff_deactivate', reason: action.reason, operatorName: action.operatorName, outcome: 'completed', req });
  return res.json({ success: true });
});

app.post('/api/admin/staff/restore', adminAuth, async (req, res) => {
  const action = await validateStaffAdministrationAction(req, res, '復元');
  if (!action) return;
  const { data: staff, error } = await findStaffByUid(action.lineUid);
  if (error || !staff) return res.status(404).json({ success: false, error: '対象スタッフが見つかりません。' });
  const { error: updateError } = await supabase.from('users').update({ is_active: true, deactivated_at: null, deactivated_by: null, deactivation_reason: null }).eq('line_uid', action.lineUid);
  if (updateError) return res.status(500).json({ success: false, error: 'スタッフを復元できませんでした。' });
  await writeStaffAdministrationAuditLog({ lineUid: action.lineUid, staffName: staff.name, action: 'staff_restore', reason: action.reason, operatorName: action.operatorName, outcome: 'completed', req });
  return res.json({ success: true });
});

app.post('/api/admin/staff/permanent-delete', adminAuth, async (req, res) => {
  const action = await validateStaffAdministrationAction(req, res, '完全削除');
  if (!action) return;
  const confirmationName = String((req.body && req.body.confirmationName) || '').trim();
  const { data: staff, error } = await findStaffByUid(action.lineUid);
  if (error || !staff) return res.status(404).json({ success: false, error: '対象スタッフが見つかりません。' });
  if (staff.is_active !== false) return res.status(409).json({ success: false, error: '完全削除の前に、対象スタッフを無効化してください。' });
  if (!staff.name || confirmationName !== staff.name) return res.status(400).json({ success: false, error: '確認用氏名が対象スタッフの氏名と一致しません。' });
  let related;
  try { related = await countStaffRelatedRecords(action.lineUid); } catch (_) { return res.status(500).json({ success: false, error: '関連履歴を確認できませんでした。削除していません。' }); }
  if (related.length) {
    await writeStaffAdministrationAuditLog({ lineUid: action.lineUid, staffName: staff.name, action: 'staff_permanent_delete', reason: action.reason, operatorName: action.operatorName, outcome: 'rejected_related_history', req });
    return res.status(409).json({ success: false, error: `履歴があるため完全削除できません。無効化のまま保管してください（${related.map(row => `${row.label}${row.count}件`).join('、')}）。` });
  }
  const { data: expenseSettings } = await supabase.from('expense_settings').select('id').eq('alert_line_uid', action.lineUid).limit(1);
  if (expenseSettings && expenseSettings.length) return res.status(409).json({ success: false, error: '経費アラート通知先に設定されています。通知先を変更してから削除してください。' });
  const { error: deleteError } = await supabase.from('users').delete().eq('line_uid', action.lineUid);
  if (deleteError) return res.status(500).json({ success: false, error: 'スタッフを完全削除できませんでした。' });
  await writeStaffAdministrationAuditLog({ lineUid: action.lineUid, staffName: staff.name, action: 'staff_permanent_delete', reason: action.reason, operatorName: action.operatorName, outcome: 'completed', req });
  return res.json({ success: true });
});

// 時給更新
app.post('/api/admin/updateWage', adminAuth, async (req, res) => {
  const { lineUid, hourlyWage } = req.body;
  if (!lineUid || hourlyWage === undefined) return res.json({ success: false, error: 'パラメータ不足' });
  const { error } = await supabase
    .from('users')
    .update({ hourly_wage: parseInt(hourlyWage, 10) })
    .eq('line_uid', lineUid);
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true });
});

// 勤怠一覧取得（月指定）
// 人ごとの基本交通費を更新（空欄で未設定＝従来の一律額）
app.post('/api/admin/updateTransportFee', adminAuth, async (req, res) => {
  const { lineUid, transportFee } = req.body;
  if (!lineUid) return res.json({ success: false, error: 'パラメータ不足' });
  const parsed = normalizeTransportFeeInput(transportFee, { allowEmpty: true });
  if (!parsed.ok) return res.json({ success: false, error: parsed.error });
  const { error } = await supabase
    .from('users')
    .update({ transport_fee: parsed.value })
    .eq('line_uid', lineUid);
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true, transportFee: parsed.value });
});

// ガイドの口コミ件数（月ごと）を取得
app.get('/api/admin/review-counts', adminAuth, async (req, res) => {
  const ym = normalizeYmInput(req.query.ym);
  if (!ym) return res.json({ success: false, error: 'ym is required (format: 2026-06 or 202606)' });
  const { data, error } = await supabase
    .from('guide_review_counts')
    .select('line_uid, ym, review_count, updated_at')
    .eq('ym', ym);
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true, ym, counts: data || [] });
});

// ガイドの口コミ件数（月ごと）を保存。1件あたりの加算額はlib/attendancePay.jsのREVIEW_BONUS_YEN。
app.post('/api/admin/review-counts', adminAuth, async (req, res) => {
  const { lineUid, ym: rawYm, reviewCount } = req.body;
  const ym = normalizeYmInput(rawYm);
  if (!lineUid || !ym) return res.json({ success: false, error: 'パラメータ不足' });
  const parsed = normalizeReviewCountInput(reviewCount);
  if (!parsed.ok) return res.json({ success: false, error: parsed.error });
  const role = await getRoleByUid(lineUid);
  if (!isGuideRoleName(role)) return res.json({ success: false, error: '口コミ件数はガイドだけに入力できます。' });
  const { error } = await supabase
    .from('guide_review_counts')
    .upsert({ line_uid: lineUid, ym, review_count: parsed.value, updated_at: new Date().toISOString() }, { onConflict: 'line_uid,ym' });
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true, reviewCount: parsed.value, reviewBonus: calcReviewBonus(parsed.value) });
});

app.get('/api/admin/attendance', adminAuth, async (req, res) => {
  const { ym } = req.query;
  const parsed = parseYm(ym);
  if (!parsed) return res.json({ success: false, error: 'ym is required (format: 2026-06 or 202606)' });
  const { year, month, startDate, endDate } = parsed;

  const { data: attData, error } = await supabase
    .from('attendance')
    .select('*')
    .gte('date', startDate)
    .lte('date', endDate)
    .order('date', { ascending: true });
  if (error) return res.json({ success: false, error: error.message });

  const { data: usersData } = await supabase.from('users').select('line_uid, name, role, hourly_wage');
  const userMap = {};
  if (usersData) usersData.forEach(u => { userMap[u.line_uid] = u; });

  const records = (attData || []).map(r => {
    const u = userMap[r.line_uid] || {};
    const reserveOnly = r.reserve_only === true;
    const wMin = r.work_minutes || 0;
    const hourlyWage = u.hourly_wage || 0;
    const { basePay, penalty, rain, transport, dayPay } = calcDayPay({
      workMinutes: wMin,
      hourlyWage,
      penalty: r.penalty,
      rainAllowance: r.rain_allowance,
      transportation: r.transportation,
      reserveOnly
    });
    const isGuide = isGuideRoleName(u.role);
    const guide = guideBreakdownForDisplay(isGuide, r);
    return {
      id: r.id,
      date: r.date,
      lineUid: r.line_uid,
      name: u.name || r.line_uid,
      role: u.role || '',
      clockIn: r.clock_in ? r.clock_in.substring(0, 5) : '-',
      clockOut: r.clock_out ? r.clock_out.substring(0, 5) : '-',
      workMin: wMin,
      workHours: reserveOnly ? 'リザーブのみ' : formatWorkHours(wMin, guide),
      isGuide: isGuide,
      tourCount: guide ? guide.dayTours : null,
      nightTourCount: guide ? guide.nightTours : null,
      extraMinutes: guide ? guide.extraMinutes : null,
      tourCountManual: r.tour_count_manual === true,
      transportRaw: Number.isInteger(r.transportation) ? r.transportation : 0,
      reserveOnly: reserveOnly,
      hourlyWage: hourlyWage,
      basePay: basePay,
      penalty: penalty,
      rain: rain,
      transport: transport,
      dayPay: dayPay
    };
  });
  return res.json({ success: true, records });
});

// シフト一覧取得（月指定）
app.get('/api/admin/shifts', adminAuth, async (req, res) => {
  const { ym } = req.query;
  const parsed = parseYm(ym);
  if (!parsed) return res.json({ success: false, error: 'ym is required (format: 2026-06 or 202606)' });
  const { year, month, startDate, endDate } = parsed;

  const { data, error } = await supabase
    .from('shifts')
    .select('*')
    .gte('shift_date', startDate)
    .lte('shift_date', endDate)
    .order('shift_date', { ascending: true });
  if (error) return res.json({ success: false, error: error.message });

  const { data: usersData } = await supabase.from('users').select('line_uid, name');
  const userMap = {};
  if (usersData) usersData.forEach(u => { userMap[u.line_uid] = u.name || u.line_uid; });

  const records = (data || []).map(r => ({
    id: r.id,
    date: r.shift_date,
    lineUid: r.line_uid,
    name: userMap[r.line_uid] || r.line_uid,
    type: r.shift_type,
    startTime: r.start_time ? String(r.start_time).substring(0, 5) : null,
    endTime: r.end_time ? String(r.end_time).substring(0, 5) : null
  }));
  return res.json({ success: true, records });
});

// 日報一覧取得（月指定）
app.get('/api/admin/reports', adminAuth, async (req, res) => {
  const { ym } = req.query;
  const parsed = parseYm(ym);
  if (!parsed) return res.json({ success: false, error: 'ym is required (format: 2026-06 or 202606)' });
  const { year, month, startDate, endDate } = parsed;

  const { data, error } = await supabase
    .from('reports')
    .select('*')
    .gte('date', startDate)
    .lte('date', endDate)
    .order('date', { ascending: true });
  if (error) return res.json({ success: false, error: error.message });

  const { data: usersData } = await supabase.from('users').select('line_uid, name');
  const userMap = {};
  if (usersData) usersData.forEach(u => { userMap[u.line_uid] = u.name || u.line_uid; });

  const records = (data || []).map(r => ({
    id: r.id,
    date: r.date,
    lineUid: r.line_uid,
    name: userMap[r.line_uid] || r.line_uid,
    taskType: r.task_type,
    count: r.count,
    note: r.note,
    createdAt: r.created_at
  }));
  return res.json({ success: true, records });
});

// 月次集計（スタッフ別）
app.get('/api/admin/monthly-summary', adminAuth, async (req, res) => {
  const { ym } = req.query;
  const parsed = parseYm(ym);
  if (!parsed) return res.json({ success: false, error: 'ym is required (format: 2026-06 or 202606)' });
  const { year, month, startDate, endDate } = parsed;

  const { data: attData } = await supabase
    .from('attendance')
    .select('*')
    .gte('date', startDate)
    .lte('date', endDate);

  const { data: usersData } = await supabase.from('users').select('line_uid, name, role, hourly_wage');
  const userMap = {};
  if (usersData) usersData.forEach(u => { userMap[u.line_uid] = u; });

  const { data: reviewData, error: reviewError } = await supabase
    .from('guide_review_counts')
    .select('line_uid, review_count')
    .eq('ym', `${year}-${month}`);
  if (reviewError) return res.json({ success: false, error: `口コミ件数を取得できませんでした：${reviewError.message}` });

  const summary = {};
  const ensureSummary = (uid) => {
    if (!summary[uid]) {
      const u = userMap[uid] || {};
      summary[uid] = {
        lineUid: uid,
        name: u.name || uid,
        role: u.role || '',
        isGuide: isGuideRoleName(u.role),
        hourlyWage: u.hourly_wage || 0,
        workDays: 0,
        totalWorkMin: 0,
        totalTours: 0,
        totalNightTours: 0,
        totalExtraMin: 0,
        totalBasePay: 0,
        totalPenalty: 0,
        totalRain: 0,
        totalTransport: 0,
        reviewCount: 0,
        reviewBonus: 0,
        totalPay: 0
      };
    }
    return summary[uid];
  };
  (attData || []).forEach(r => {
    const s = ensureSummary(r.line_uid);
    const wMin = r.work_minutes || 0;
    const { basePay, penalty, rain, transport, dayPay } = calcDayPay({
      workMinutes: wMin,
      hourlyWage: s.hourlyWage,
      penalty: r.penalty,
      rainAllowance: r.rain_allowance,
      transportation: r.transportation,
      reserveOnly: r.reserve_only === true
    });
    if (r.clock_in && !r.reserve_only) s.workDays++;
    if (s.isGuide && Number.isInteger(r.tour_count)) s.totalTours += r.tour_count;
    if (s.isGuide && Number.isInteger(r.night_tour_count)) s.totalNightTours += r.night_tour_count;
    if (s.isGuide && Number.isInteger(r.extra_minutes)) s.totalExtraMin += r.extra_minutes;
    s.totalWorkMin += wMin;
    s.totalBasePay += basePay;
    s.totalPenalty += penalty;
    s.totalRain += rain;
    s.totalTransport += transport;
    s.totalPay += dayPay;
  });
  // 口コミ加算：その月に勤怠が無いガイドでも件数があれば集計に出す
  (reviewData || []).forEach(row => {
    if (!isGuideRoleName((userMap[row.line_uid] || {}).role)) return;
    const s = ensureSummary(row.line_uid);
    s.reviewCount = row.review_count || 0;
    s.reviewBonus = calcReviewBonus(s.reviewCount);
    s.totalPay += s.reviewBonus;
  });

  const result = Object.values(summary).map(s => ({
    ...s,
    totalWorkHours: `${Math.floor(s.totalWorkMin/60)}時間${s.totalWorkMin%60}分`
  }));

  return res.json({ success: true, summary: result });
});

// 経費管理：設定・台帳・残高
app.get('/api/admin/expense-settings', adminAuth, async (req, res) => {
  let settings = await getExpenseSettings();
  settings = await ensureExpenseAlertRecipient(settings);
  if (!settings) return res.json({ success: false, error: '経費設定を取得できませんでした。SQL移行を実行してください。' });
  const { data: users, error } = await supabase
    .from('users')
    .select('line_uid, name, role')
    .order('name', { ascending: true });
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true, settings, users: users || [] });
});

app.post('/api/admin/expense-settings', adminAuth, async (req, res) => {
  const { openingBalance, lowBalanceThreshold, alertLineUid } = req.body;
  const opening = Number(openingBalance);
  const threshold = Number(lowBalanceThreshold);
  if (!Number.isInteger(opening) || opening < 0 || !Number.isInteger(threshold) || threshold < 0) {
    return res.json({ success: false, error: '開始残高・アラート基準は0以上の整数で入力してください。' });
  }
  let resolvedAlertLineUid = alertLineUid || null;
  // フロントエンドが候補を取得できない場合でも、既定通知先の渡部大輔さんを安全に解決する。
  if (resolvedAlertLineUid === '__WATANABE_DAISUKE__') {
    const { data: defaultRecipient } = await supabase
      .from('users')
      .select('line_uid')
      .ilike('name', '%渡部大輔%')
      .limit(1);
    if (!defaultRecipient || !defaultRecipient[0]) {
      return res.json({ success: false, error: '渡部大輔さんのLINE登録情報が見つかりません。スタッフ管理で登録状況を確認してください。' });
    }
    resolvedAlertLineUid = defaultRecipient[0].line_uid;
  }
  if (!resolvedAlertLineUid) {
    return res.json({ success: false, error: '通知先を選択してください。' });
  }

  const { data, error } = await supabase
    .from('expense_settings')
    .upsert({
      id: 1,
      opening_balance: opening,
      low_balance_threshold: threshold,
      alert_line_uid: resolvedAlertLineUid,
      is_low_balance_alerted: false,
      updated_at: new Date().toISOString()
    })
    .select()
    .single();
  if (error) return res.json({ success: false, error: error.message });
  const balanceResult = await updateLowBalanceAlert();
  return res.json({ success: true, settings: data, balance: balanceResult.balance });
});

app.get('/api/admin/expenses', adminAuth, async (req, res) => {
  const { ym } = req.query;
  const parsed = ym ? parseYm(ym) : null;
  if (ym && !parsed) return res.json({ success: false, error: 'ym must be 2026-06 or 202606' });

  let query = supabase
    .from('expenses')
    .select('*')
    .order('transaction_date', { ascending: false })
    .order('created_at', { ascending: false });
  if (parsed) query = query.gte('transaction_date', parsed.startDate).lte('transaction_date', parsed.endDate);
  const { data: rows, error } = await query;
  if (error) return res.json({ success: false, error: error.message });

  const { data: usersData } = await supabase.from('users').select('line_uid, name');
  const userMap = {};
  (usersData || []).forEach(u => { userMap[u.line_uid] = u.name || u.line_uid; });
  const records = await Promise.all((rows || []).map(async row => {
    let receiptUrl = null;
    if (row.receipt_path) {
      const { data: signed } = await supabase.storage
        .from(EXPENSE_RECEIPT_BUCKET)
        .createSignedUrl(row.receipt_path, 60 * 60);
      receiptUrl = signed ? signed.signedUrl : null;
    }
    return {
      id: row.id,
      date: row.transaction_date,
      type: row.transaction_type,
      amount: Number(row.amount) || 0,
      purpose: row.purpose,
      note: row.note || '',
      reporter: row.reported_by ? (userMap[row.reported_by] || row.reported_by) : '管理者',
      receiptUrl,
      createdAt: row.created_at
    };
  }));

  const monthTotals = { expense: 0, replenishment: 0, income: 0, loss: 0 };
  records.forEach(r => {
    if (Object.prototype.hasOwnProperty.call(monthTotals, r.type)) monthTotals[r.type] += r.amount;
  });
  const balanceResult = await calculateExpenseBalance();
  if (balanceResult.balance === null) return res.json({ success: false, error: '残高を計算できませんでした。SQL移行を確認してください。' });
  return res.json({
    success: true,
    records,
    balance: balanceResult.balance,
    settings: balanceResult.settings,
    allTimeTotals: balanceResult.totals,
    monthTotals
  });
});

app.post('/api/admin/expense-transaction', adminAuth, async (req, res) => {
  const { transactionType, amount, purpose, note } = req.body;
  if (!['replenishment', 'income', 'loss', 'expense'].includes(transactionType)) {
    return res.json({ success: false, error: '取引種別が不正です。' });
  }
  const numericAmount = Number(amount);
  const normalizedPurpose = String(purpose || '').trim();
  if (!Number.isInteger(numericAmount) || numericAmount <= 0 || numericAmount > 1000000 || !normalizedPurpose || normalizedPurpose.length > 200) {
    return res.json({ success: false, error: '金額（1〜1,000,000円）と用途（1〜200文字）を入力してください。' });
  }
  const result = await addExpenseTransaction({
    transactionType,
    amount: numericAmount,
    purpose: normalizedPurpose,
    note: String(note || '').trim() || null
  });
  if (result.error) return res.json({ success: false, error: result.error.message });
  return res.json({ success: true, record: result.data, balance: result.balance });
});

// 承認待き申告一覧取得（出勤申告・退勤申告の両方）
app.get('/api/admin/pending', adminAuth, async (req, res) => {
  // 退勤申告待ち
  const { data: outData, error: outErr } = await supabase
    .from('attendance')
    .select('*')
    .not('pending_clock_out', 'is', null)
    .is('clock_out', null)
    .order('date', { ascending: false });
  if (outErr) return res.json({ success: false, error: outErr.message });

  // 出勤申告待ち
  const { data: inData, error: inErr } = await supabase
    .from('attendance')
    .select('*')
    .not('pending_clock_in', 'is', null)
    .is('clock_in', null)
    .order('date', { ascending: false });
  if (inErr) return res.json({ success: false, error: inErr.message });

  const { data: usersData } = await supabase.from('users').select('line_uid, name');
  const userMap = {};
  if (usersData) usersData.forEach(u => { userMap[u.line_uid] = u.name || u.line_uid; });

  const outRecords = (outData || []).map(r => ({
    id: r.id,
    date: r.date,
    lineUid: r.line_uid,
    name: userMap[r.line_uid] || r.line_uid,
    type: 'clockOut',
    clockIn: r.clock_in ? r.clock_in.substring(0, 5) : '-',
    clockOut: r.clock_out ? r.clock_out.substring(0, 5) : '-',
    pendingClockOut: r.pending_clock_out,
    pendingClockIn: null,
    pendingReason: r.pending_clock_out_reason || r.pending_reason || '理由未入力'
  }));

  const inRecords = (inData || []).map(r => ({
    id: r.id,
    date: r.date,
    lineUid: r.line_uid,
    name: userMap[r.line_uid] || r.line_uid,
    type: 'clockIn',
    clockIn: '-',
    clockOut: r.clock_out ? r.clock_out.substring(0, 5) : '-',
    pendingClockOut: null,
    pendingClockIn: r.pending_clock_in,
    pendingReason: r.pending_clock_in_reason || '理由未入力'
  }));

  // 日付降順でマージ
  const records = [...outRecords, ...inRecords].sort((a, b) => b.date.localeCompare(a.date));
  return res.json({ success: true, records });
});

// 出勤後申告を承認
app.post('/api/admin/approveClockIn', adminAuth, async (req, res) => {
  const { attendanceId } = req.body;
  if (!attendanceId) return res.json({ success: false, error: 'attendanceId is required' });

  const { data: rec, error: fetchErr } = await supabase
    .from('attendance')
    .select('*')
    .eq('id', attendanceId)
    .single();
  if (fetchErr || !rec) return res.json({ success: false, error: 'レコードが見つかりません' });

  const TZ = 'Asia/Tokyo';
  const pendingIn = rec.pending_clock_in;
  const inDate = new Date(`${rec.date}T${pendingIn.padStart(5,'0')}:00+09:00`);
  const roundedIn = roundTime(inDate, true);
  const clockInStr = format(toZonedTime(roundedIn, TZ), 'HH:mm');

  // work_minutesは退勤も揃っている場合のみ計算
  const outTime = rec.clock_out ? rec.clock_out.substring(0, 5) : null;

  const updateData = {
    clock_in: clockInStr,
    clock_in_raw: pendingIn,
    pending_clock_in: null,
    pending_clock_in_reason: null
  };
  if (outTime) {
    const role = await getRoleByUid(rec.line_uid);
    Object.assign(updateData, workUpdateFields(calcRecordWork(role, rec.date, clockInStr, outTime, rec)));
  }

  const { error } = await supabase
    .from('attendance')
    .update(updateData)
    .eq('id', attendanceId);
  if (error) return res.json({ success: false, error: error.message });

  // スタッフにLINE通知
  try {
    const { data: user } = await supabase.from('users').select('name').eq('line_uid', rec.line_uid).single();
    const name = user ? user.name : rec.line_uid;
    await pushToUser(rec.line_uid, `【出勤承認】${name}さん
出勤時刻：${pendingIn} → 見なし時刻：${clockInStr}（管理者承認済）`);
  } catch(e) {}

  return res.json({ success: true, clockIn: clockInStr });
});

// 出勤後申告を却下
app.post('/api/admin/rejectClockIn', adminAuth, async (req, res) => {
  const { attendanceId } = req.body;
  if (!attendanceId) return res.json({ success: false, error: 'attendanceId is required' });

  const { data: rec } = await supabase.from('attendance').select('line_uid, pending_clock_in').eq('id', attendanceId).single();

  const { error } = await supabase
    .from('attendance')
    .update({ pending_clock_in: null, pending_clock_in_reason: null })
    .eq('id', attendanceId);
  if (error) return res.json({ success: false, error: error.message });

  try {
    if (rec) await pushToUser(rec.line_uid, `【出勤申告却下】出勤後申告（${rec.pending_clock_in}）は却下されました。管理者にお問い合わせください。`);
  } catch(e) {}

  return res.json({ success: true });
});

// 退勤後申告を承認
app.post('/api/admin/approveClockOut', adminAuth, async (req, res) => {
  const { attendanceId } = req.body;
  if (!attendanceId) return res.json({ success: false, error: 'attendanceId is required' });

  const { data: rec, error: fetchErr } = await supabase
    .from('attendance')
    .select('*')
    .eq('id', attendanceId)
    .single();
  if (fetchErr || !rec) return res.json({ success: false, error: 'レコードが見つかりません' });

  const inTime = rec.clock_in ? rec.clock_in.substring(0, 5) : null;
  const outTime = rec.pending_clock_out;
  let workFields = { work_minutes: 0 };
  if (inTime && outTime) {
    const role = await getRoleByUid(rec.line_uid);
    workFields = workUpdateFields(calcRecordWork(role, rec.date, inTime, outTime, rec));
  }

  const { error } = await supabase
    .from('attendance')
    .update({
      clock_out: outTime,
      ...workFields,
      pending_clock_out: null,
      pending_clock_out_reason: null,
      pending_reason: null
    })
    .eq('id', attendanceId);
  if (error) return res.json({ success: false, error: error.message });

  // スタッフにLINE通知
  try {
    const { data: user } = await supabase.from('users').select('name').eq('line_uid', rec.line_uid).single();
    const name = user ? user.name : rec.line_uid;
    const workMin = workFields.work_minutes;
    const workH = Math.floor(workMin / 60);
    const workM = workMin % 60;
    const workLine = workFields.tour_count !== undefined
      ? `昼ツアー：${workFields.tour_count}本／ナイト：${workFields.night_tour_count}本\n支給対象：${workH}時間${workM}分`
      : `実労働：${workH}時間${workM}分（休憩1時間自動控除）`;
    await pushToUser(rec.line_uid, `【退勤承認】${name}さん
退勤時刻：${outTime}（管理者承認済）
${workLine}`);
  } catch(e) {}

  return res.json({ success: true, workMin: workFields.work_minutes });
});

// 退勤後申告を却下
app.post('/api/admin/rejectClockOut', adminAuth, async (req, res) => {
  const { attendanceId } = req.body;
  if (!attendanceId) return res.json({ success: false, error: 'attendanceId is required' });

  const { data: rec } = await supabase.from('attendance').select('line_uid, pending_clock_out').eq('id', attendanceId).single();

  const { error } = await supabase
    .from('attendance')
    .update({ pending_clock_out: null, pending_clock_out_reason: null, pending_reason: null })
    .eq('id', attendanceId);
  if (error) return res.json({ success: false, error: error.message });

  // スタッフにLINE通知
  try {
    if (rec) await pushToUser(rec.line_uid, `【退勤申告却下】退勤後申告（${rec.pending_clock_out}）は却下されました。管理者にお問い合わせください。`);
  } catch(e) {}

  return res.json({ success: true });
});

// 過去データの勤務時間を再計算（時給変更後に使用）
app.post('/api/admin/recalculate', adminAuth, async (req, res) => {
  const { ym } = req.body;
  const parsed = parseYm(ym);
  if (!parsed) return res.json({ success: false, error: 'ym is required (format: 2026-06 or 202606)' });
  const { year, month, startDate, endDate } = parsed;

  const { data: attData, error } = await supabase
    .from('attendance')
    .select('*')
    .gte('date', startDate)
    .lte('date', endDate);
  if (error) return res.json({ success: false, error: error.message });

  const { data: roleRows } = await supabase.from('users').select('line_uid, role');
  const roleMap = {};
  (roleRows || []).forEach(u => { roleMap[u.line_uid] = u.role; });

  let updated = 0;
  for (const r of (attData || [])) {
    if (!r.clock_in || !r.clock_out) continue;
    const inTime = r.clock_in.substring(0, 5);
    const outTime = r.clock_out.substring(0, 5);
    const inDate = new Date(`${r.date}T${inTime}:00+09:00`);
    const outDate = new Date(`${r.date}T${outTime}:00+09:00`);
    if (isNaN(inDate) || isNaN(outDate)) continue;
    // 丸め処理を適用（出勤：切り上げ、退勤：切り捨て）
    const roundedIn = roundTime(inDate, true);
    const roundedOut = roundTime(outDate, false);
    const totalMin = Math.round((roundedOut - roundedIn) / 60000);
    const role = roleMap[r.line_uid];
    // ガイドは1ツアー＝4時間。管理者がツアー数を確定した日はそのまま維持する。
    const work = calcWorkForRole({
      role,
      spanMinutes: totalMin,
      inTime: format(toZonedTime(roundedIn, 'Asia/Tokyo'), 'HH:mm'),
      outTime: format(toZonedTime(roundedOut, 'Asia/Tokyo'), 'HH:mm'),
      manual: manualGuideBreakdownFromRecord(r),
      calcWorkMin
    });
    await supabase.from('attendance').update(workUpdateFields(work)).eq('id', r.id);
    updated++;
  }

  return res.json({ success: true, updated });
});

// 勤怠レコードの出退勤時刻を手修正（管理者操作）
app.post('/api/admin/updateAttendance', adminAuth, async (req, res) => {
  const { attendanceId, clockIn, clockOut, transportation, tourCount, nightTourCount, extraMinutes } = req.body;
  if (!attendanceId) return res.json({ success: false, error: 'attendanceId is required' });

  // 現在のレコードを取得
  const { data: rec, error: fetchErr } = await supabase
    .from('attendance')
    .select('*')
    .eq('id', attendanceId)
    .single();
  if (fetchErr || !rec) return res.json({ success: false, error: 'record not found' });

  const updates = {};

  const TZ = 'Asia/Tokyo';

  // 出勤時刻の更新
  if (clockIn) {
    const timeMatch = clockIn.match(/^(\d{1,2}):(\d{2})$/);
    if (!timeMatch) return res.json({ success: false, error: '出勤時刻の形式が正しくありません（例：09:00）' });
    const inDate = new Date(`${rec.date}T${clockIn.padStart(5,'0')}:00+09:00`);
    const roundedIn = roundTime(inDate, true);
    updates.clock_in = format(toZonedTime(roundedIn, TZ), 'HH:mm');
    updates.clock_in_raw = clockIn;
  }

  // 退勤時刻の更新
  if (clockOut) {
    const timeMatch = clockOut.match(/^(\d{1,2}):(\d{2})$/);
    if (!timeMatch) return res.json({ success: false, error: '退勤時刻の形式が正しくありません（例：18:00）' });
    const outDate = new Date(`${rec.date}T${clockOut.padStart(5,'0')}:00+09:00`);
    const roundedOut = roundTime(outDate, false);
    updates.clock_out = format(toZonedTime(roundedOut, TZ), 'HH:mm');
    updates.clock_out_raw = clockOut;
  }

  // リザーブ単独レコードへ勤務時刻を入力した場合は、通常勤務へ戻す。
  // 実際に勤務した日は交通費を通常どおり計上する。
  const userRow = (await supabase.from('users').select('role, transport_fee').eq('line_uid', rec.line_uid).single()).data || {};
  const isGuide = isGuideRoleName(userRow.role);

  if (rec.reserve_only && (clockIn || clockOut)) {
    updates.reserve_only = false;
    updates.transportation = resolveTransportFee(userRow.transport_fee);
  }

  // その日だけ交通費を直す（行き先で実費が変わる日など）
  if (transportation !== undefined && transportation !== null && String(transportation).trim() !== '') {
    const parsedFee = normalizeTransportFeeInput(transportation);
    if (!parsedFee.ok) return res.json({ success: false, error: parsedFee.error });
    updates.transportation = parsedFee.value;
  }

  // ガイドの内訳（昼ツアー・ナイト・ツアー以外の時間）を管理者が確定する。
  // 自動判定より優先し、月次再計算でも維持する。入力が無い項目は今の値を引き継ぐ。
  const provided = (v) => v !== undefined && v !== null && String(v).trim() !== '';
  let manual = manualGuideBreakdownFromRecord(rec);
  if (provided(tourCount) || provided(nightTourCount) || provided(extraMinutes)) {
    if (!isGuide) return res.json({ success: false, error: 'ツアー数・ツアー以外の時間はガイドの勤怠だけに入力できます。' });
    const base = manual || {
      dayTours: Number.isInteger(rec.tour_count) ? rec.tour_count : 0,
      nightTours: Number.isInteger(rec.night_tour_count) ? rec.night_tour_count : 0,
      extraMinutes: Number.isInteger(rec.extra_minutes) ? rec.extra_minutes : 0
    };
    manual = { ...base };
    if (provided(tourCount)) {
      const parsed = normalizeTourCountInput(tourCount);
      if (!parsed.ok) return res.json({ success: false, error: parsed.error });
      manual.dayTours = parsed.value;
    }
    if (provided(nightTourCount)) {
      const parsed = normalizeNightTourCountInput(nightTourCount);
      if (!parsed.ok) return res.json({ success: false, error: parsed.error });
      manual.nightTours = parsed.value;
    }
    if (provided(extraMinutes)) {
      const parsed = normalizeExtraMinutesInput(extraMinutes);
      if (!parsed.ok) return res.json({ success: false, error: parsed.error });
      manual.extraMinutes = parsed.value;
    }
    updates.tour_count = manual.dayTours;
    updates.night_tour_count = manual.nightTours;
    updates.extra_minutes = manual.extraMinutes;
    updates.tour_count_manual = true;
    updates.work_minutes = guideWorkMinutes(manual);
  }

  // work_minutesを再計算
  const inTimeStr = (updates.clock_in || rec.clock_in || '').substring(0, 5);
  const outTimeStr = (updates.clock_out || rec.clock_out || '').substring(0, 5);
  if (inTimeStr && outTimeStr) {
    const inDate = new Date(`${rec.date}T${inTimeStr}:00+09:00`);
    const outDate = new Date(`${rec.date}T${outTimeStr}:00+09:00`);
    if (!isNaN(inDate) && !isNaN(outDate)) {
      const totalMin = Math.round((outDate - inDate) / 60000);
      const work = calcWorkForRole({ role: userRow.role, spanMinutes: totalMin, inTime: inTimeStr, outTime: outTimeStr, manual, calcWorkMin });
      Object.assign(updates, workUpdateFields(work));
    }
  }

  if (Object.keys(updates).length === 0) return res.json({ success: false, error: '変更する項目がありません。' });

  const { error } = await supabase.from('attendance').update(updates).eq('id', attendanceId);
  if (error) return res.json({ success: false, error: error.message });

  return res.json({ success: true, updates });
});

// スタッフのstateをリセット（管理者操作）
app.post('/api/admin/resetState', adminAuth, async (req, res) => {
  const { lineUid } = req.body;
  if (!lineUid) return res.json({ success: false, error: 'lineUid is required' });
  const { error } = await supabase.from('users').update({ state: '' }).eq('line_uid', lineUid);
  if (error) return res.json({ success: false, error: error.message });
  return res.json({ success: true });
});

module.exports = app;
