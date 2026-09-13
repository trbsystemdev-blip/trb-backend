'use strict';

const crypto = require('crypto');
const ALLOWED_BANK_ACCOUNT_VIEWERS = Object.freeze(['開発担当', '渡部大輔']);
const MIN_PASSWORD_LENGTH = 16;

function normalizeDisclosureRequest(input = {}) {
  const lineUid = String(input.lineUid || '').trim();
  const viewerName = String(input.viewerName || '').trim();
  const purpose = String(input.purpose || '').trim().replace(/\s+/g, ' ');
  const disclosurePassword = String(input.disclosurePassword || '');

  if (!lineUid || lineUid.length > 128) {
    return { ok: false, message: '確認するスタッフを選択してください。' };
  }
  if (!ALLOWED_BANK_ACCOUNT_VIEWERS.includes(viewerName)) {
    return { ok: false, message: '閲覧者を選択してください。' };
  }
  if (purpose.length < 10 || purpose.length > 300) {
    return { ok: false, message: '閲覧理由は10〜300文字で入力してください。' };
  }
  if (!disclosurePassword || disclosurePassword.length > 512) {
    return { ok: false, message: '管理者パスワードを再入力してください。' };
  }
  return { ok: true, value: { lineUid, viewerName, purpose, disclosurePassword } };
}

function passwordMatches(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string') return false;
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (suppliedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function normalizePasswordSetupRequest(input = {}) {
  const operatorName = String(input.operatorName || '').trim();
  const purpose = String(input.purpose || '').trim().replace(/\s+/g, ' ');
  const currentAdminPassword = String(input.currentAdminPassword || '');
  const currentDisclosurePassword = String(input.currentDisclosurePassword || '');
  const newDisclosurePassword = String(input.newDisclosurePassword || '');
  const newDisclosurePasswordConfirmation = String(input.newDisclosurePasswordConfirmation || '');
  if (!ALLOWED_BANK_ACCOUNT_VIEWERS.includes(operatorName)) return { ok: false, message: '変更担当者を選択してください。' };
  if (purpose.length < 10 || purpose.length > 300) return { ok: false, message: '変更理由は10〜300文字で入力してください。' };
  if (!currentAdminPassword) return { ok: false, message: '現在の管理者パスワードを再入力してください。' };
  if (newDisclosurePassword.length < MIN_PASSWORD_LENGTH || newDisclosurePassword.length > 512) {
    return { ok: false, message: `原本確認用パスワードは${MIN_PASSWORD_LENGTH}〜512文字で設定してください。` };
  }
  if (newDisclosurePassword !== newDisclosurePasswordConfirmation) return { ok: false, message: '新しい原本確認用パスワードが一致しません。' };
  return { ok: true, value: { operatorName, purpose, currentAdminPassword, currentDisclosurePassword, newDisclosurePassword } };
}

function hashDisclosurePassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const digest = crypto.scryptSync(password, salt, 64).toString('base64url');
  return `scrypt$${salt}$${digest}`;
}

function verifyDisclosurePassword(password, encodedHash) {
  if (typeof password !== 'string' || typeof encodedHash !== 'string') return false;
  const [algorithm, salt, digest] = encodedHash.split('$');
  if (algorithm !== 'scrypt' || !salt || !digest) return false;
  try {
    const supplied = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(digest, 'base64url');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  } catch (_) {
    return false;
  }
}

function getRequestAuditContext(req) {
  const forwardedFor = String((req && req.headers && req.headers['x-forwarded-for']) || '');
  const ipAddress = (forwardedFor.split(',')[0].trim() || (req && req.socket && req.socket.remoteAddress) || '').slice(0, 100);
  const userAgent = String((req && req.headers && req.headers['user-agent']) || '').slice(0, 500);
  return { ipAddress, userAgent };
}

module.exports = {
  ALLOWED_BANK_ACCOUNT_VIEWERS,
  MIN_PASSWORD_LENGTH,
  normalizeDisclosureRequest,
  normalizePasswordSetupRequest,
  passwordMatches,
  hashDisclosurePassword,
  verifyDisclosurePassword,
  getRequestAuditContext
};
