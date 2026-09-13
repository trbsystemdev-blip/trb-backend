'use strict';

const ALLOWED_STAFF_OPERATORS = Object.freeze(['開発担当', '渡部大輔']);
const STAFF_ROLES = Object.freeze(['メインドライバー', 'サブドライバー', 'ガイド']);

function normalizeStaffActionRequest(input = {}, actionLabel) {
  const lineUid = String(input.lineUid || '').trim();
  const operatorName = String(input.operatorName || '').trim();
  const reason = String(input.reason || '').trim().replace(/\s+/g, ' ');
  const currentAdminPassword = String(input.currentAdminPassword || '');
  const confirmation = String(input.confirmation || '').trim();
  if (!lineUid || lineUid.length > 128) return { ok: false, message: '対象スタッフを選択してください。' };
  if (!ALLOWED_STAFF_OPERATORS.includes(operatorName)) return { ok: false, message: '実施者を選択してください。' };
  if (reason.length < 10 || reason.length > 300) return { ok: false, message: '理由は10〜300文字で入力してください。' };
  if (!currentAdminPassword) return { ok: false, message: '現在の管理者パスワードを再入力してください。' };
  if (confirmation !== actionLabel) return { ok: false, message: `確認欄に「${actionLabel}」と入力してください。` };
  return { ok: true, value: { lineUid, operatorName, reason, currentAdminPassword } };
}

function normalizeRoleChangeRequest(input = {}) {
  const base = normalizeStaffActionRequest(input, '役職変更');
  if (!base.ok) return base;
  const newRole = String(input.newRole || '').trim();
  if (!STAFF_ROLES.includes(newRole)) return { ok: false, message: '役職はメインドライバー、サブドライバー、ガイドから選択してください。' };
  return { ok: true, value: { ...base.value, newRole } };
}

module.exports = { ALLOWED_STAFF_OPERATORS, STAFF_ROLES, normalizeStaffActionRequest, normalizeRoleChangeRequest };
