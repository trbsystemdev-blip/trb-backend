const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const api = fs.readFileSync(path.join(__dirname, '../api/index.js'), 'utf8');

test('STAFF専用Webhookは専用のアクセストークンとチャネルシークレットを利用する', () => {
  assert.match(api, /TRB_STAFF_LINE_CHANNEL_ACCESS_TOKEN/);
  assert.match(api, /TRB_STAFF_LINE_CHANNEL_SECRET/);
  assert.match(api, /async function replyToStaffSnsUser/);
  assert.match(api, /replyWithAccessToken\(replyToken, message, TRB_STAFF_LINE_CHANNEL_ACCESS_TOKEN/);
});

test('STAFF専用Webhookは生リクエストのLINE署名を検証し、不一致イベントを処理しない', () => {
  assert.match(api, /express\.json\(\{[\s\S]*?req\.rawBody = Buffer\.from\(buffer\)/);
  assert.match(api, /function verifyLineWebhookSignature/);
  assert.match(api, /crypto\.createHmac\('sha256', channelSecret\)/);
  assert.match(api, /crypto\.timingSafeEqual/);
  assert.match(api, /app\.post\('\/webhook\/sns-video-staff'/);
  assert.match(api, /return res\.status\(401\)\.send\('Invalid signature'\)/);
});

test('STAFFアカウントはSNS動画施策の案内だけを処理し、既存勤怠Webhookは維持する', () => {
  assert.match(api, /async function handleStaffSnsTextMessage/);
  assert.match(api, /'参加同意内容'/);
  assert.match(api, /'口座情報登録'/);
  assert.match(api, /勤怠・経費・シフト・日報は、これまで使用している公式LINEから操作してください。/);
  assert.match(api, /app\.post\('\/webhook', async \(req, res\) =>/);
  assert.match(api, /await handleTextMessage\(uid, event\.message\.text\.trim\(\), replyToken, event\.message\.id \|\| null\)/);
});

test('STAFF向けの参加同意・口座登録案内は既存LIFF URLを安全に利用する', () => {
  assert.match(api, /async function sendStaffSnsConsentGuide/);
  assert.match(api, /SNS_VIDEO_CONSENT_LIFF_URL/);
  assert.match(api, /async function sendStaffSnsBankGuide/);
  assert.match(api, /SNS_VIDEO_LIFF_URL/);
  assert.match(api, /async function sendStaffSnsBankGuide[\s\S]*?replyToStaffSnsUser[\s\S]*?SNS_VIDEO_LIFF_URL/);
});

test('STAFFで同意しますを受信した場合、同じ返信トークンでLIFF案内を一度だけ返信する', () => {
  const handlerStart = api.indexOf('async function handleStaffSnsTextMessage');
  const handlerEnd = api.indexOf('\n}\n\n// --- エンドポイント ---', handlerStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'STAFF専用メッセージハンドラーの範囲を取得できること');
  const staffHandler = api.slice(handlerStart, handlerEnd + 2);
  const consentBranch = staffHandler.match(/if \(\/\^同意します[\s\S]*?\n  if \(text === '口座登録'/);
  assert.ok(consentBranch, '同意しますのSTAFF専用分岐が存在すること');
  assert.match(consentBranch[0], /await sendStaffSnsConsentGuide\(replyToken, 'ありがとうございます。本人確認を伴う記録のため/);
  assert.doesNotMatch(consentBranch[0], /await replyToStaffSnsUser\(/);
});
