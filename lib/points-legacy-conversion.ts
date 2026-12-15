import { adminDatabaseRef } from '@/lib/firebase-admin';

/**
 * 舊點數乘 10 換算（店主 2026-12-14 定案：舊 1 點換新 10 點，
 * 分享盒不回饋、價格已壓低）。
 *
 * 重要：新制（獨享杯回饋 10 點／雙重奏 12 點）已在 Preview 上線，
 * 換算只能補舊制餘額的 9 倍（舊餘額 ×10 = 舊餘額 + 補 9 倍），
 * 不能把目前總餘額直接乘 10，否則新制入點會被放大。
 * 舊制餘額以帳本 entries 在新制啟用時間前的 delta 合計重建；
 * 沒有帳本明細卻有餘額的帳號列入人工確認，不自動換算。
 * 已發兌換券（rewardVouchers）完全不動。
 */
export const LEGACY_POINTS_CONVERSION_ID = 'legacy-points-x10-2026-12-14';
export const LEGACY_POINTS_FACTOR = 10;
// 新制回饋點數上線時間（commit 4d3c5ae，2026-12-14 20:56 Asia/Taipei）。
export const NEW_POINTS_RULE_AT = Date.parse('2026-12-14T12:56:05.000Z');

type Entry = { delta?: unknown; createdAt?: unknown; idempotencyKey?: unknown; type?: unknown };
type Account = {
  balance?: unknown;
  entries?: Record<string, Entry>;
  rewardVouchers?: Record<string, unknown>;
};

function num(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function planAccountConversion(account: Account | null | undefined) {
  const balance = Math.max(0, num(account?.balance));
  const entries = Object.values(account?.entries || {});
  const alreadyConverted = entries.some(
    (e) => String(e?.idempotencyKey || '') === LEGACY_POINTS_CONVERSION_ID,
  );
  const legacyBalance = entries
    .filter((e) => num(e?.createdAt) > 0 && num(e?.createdAt) < NEW_POINTS_RULE_AT)
    .reduce((sum, e) => sum + num(e?.delta), 0);
  const needsReview = balance > 0 && entries.length === 0;
  const delta = alreadyConverted || needsReview ? 0 : Math.max(0, legacyBalance) * (LEGACY_POINTS_FACTOR - 1);
  return {
    balance,
    legacyBalance: Math.max(0, legacyBalance),
    delta,
    afterBalance: balance + delta,
    alreadyConverted,
    needsReview,
    voucherCount: Object.keys(account?.rewardVouchers || {}).length,
  };
}

function maskKey(key: string) {
  return key.length <= 8 ? key : `${key.slice(0, 5)}…${key.slice(-4)}`;
}

export async function previewLegacyPointsConversion() {
  const [pointsSnap, markerSnap] = await Promise.all([
    adminDatabaseRef('memberPoints').get(),
    adminDatabaseRef(`pointsConversions/${LEGACY_POINTS_CONVERSION_ID}`).get(),
  ]);
  const accounts = (pointsSnap.val() || {}) as Record<string, Account>;
  const rows = Object.entries(accounts).map(([key, account]) => ({
    member: maskKey(key),
    ...planAccountConversion(account),
  }));
  const affected = rows.filter((r) => r.delta > 0);
  return {
    conversionId: LEGACY_POINTS_CONVERSION_ID,
    factor: LEGACY_POINTS_FACTOR,
    newRuleAt: new Date(NEW_POINTS_RULE_AT).toISOString(),
    alreadyApplied: Boolean(markerSnap.val()),
    memberCount: rows.length,
    affectedCount: affected.length,
    alreadyConvertedCount: rows.filter((r) => r.alreadyConverted).length,
    needsReviewCount: rows.filter((r) => r.needsReview).length,
    totalBefore: rows.reduce((s, r) => s + r.balance, 0),
    totalDelta: affected.reduce((s, r) => s + r.delta, 0),
    totalAfter: rows.reduce((s, r) => s + r.afterBalance, 0),
    voucherCountUnchanged: rows.reduce((s, r) => s + r.voucherCount, 0),
    // 預覽清單只給遮罩會員識別與點數，不外洩完整 LINE userId。
    list: affected
      .sort((a, b) => b.delta - a.delta)
      .map(({ member, legacyBalance, balance, delta, afterBalance }) => ({
        member, legacyBalance, balance, delta, afterBalance,
      })),
    needsReview: rows.filter((r) => r.needsReview).map(({ member, balance }) => ({ member, balance })),
  };
}

/**
 * 正式執行（預設鎖住）：需環境變數 POINTS_LEGACY_CONVERSION_ENABLED=true
 * 且呼叫端傳入確認字串。防重複三層：
 * 1) 全域 marker pointsConversions/{id} transaction 先佔位；
 * 2) 每位會員帳本 entry idempotencyKey 固定為 conversionId；
 * 3) 每帳號 transaction 內重算，見已換算 entry 直接跳過。
 */
export async function applyLegacyPointsConversion() {
  if (process.env.POINTS_LEGACY_CONVERSION_ENABLED !== 'true') {
    throw new Error('舊點數換算尚未開放執行，請先看預覽清單並由店主確認');
  }
  const markerRef = adminDatabaseRef(`pointsConversions/${LEGACY_POINTS_CONVERSION_ID}`);
  const claim = await markerRef.transaction((current) => {
    if (current) return; // 已執行或執行中，abort 防重複
    return { status: 'running', startedAt: Date.now(), factor: LEGACY_POINTS_FACTOR };
  });
  if (!claim.committed) throw new Error('舊點數換算已執行過，不可重複執行');

  const accounts = ((await adminDatabaseRef('memberPoints').get()).val() || {}) as Record<string, Account>;
  let converted = 0;
  let totalDelta = 0;
  for (const key of Object.keys(accounts)) {
    const ref = adminDatabaseRef(`memberPoints/${encodeURIComponent(key)}`);
    const now = Date.now();
    const result = await ref.transaction((current: Account | null) => {
      if (!current) return current;
      const plan = planAccountConversion(current);
      if (plan.delta <= 0) return current;
      return {
        ...current,
        balance: plan.afterBalance,
        updatedAt: now,
        entries: {
          ...(current.entries || {}),
          [LEGACY_POINTS_CONVERSION_ID]: {
            delta: plan.delta,
            type: 'legacy_points_conversion',
            sourceLabel: '規則調整換算（舊點數乘10）',
            createdAt: now,
            channel: 'member',
            idempotencyKey: LEGACY_POINTS_CONVERSION_ID,
            basePoints: plan.legacyBalance,
            multiplier: LEGACY_POINTS_FACTOR,
          },
        },
      };
    });
    if (result.committed) {
      const after = planAccountConversion(result.snapshot.val() as Account);
      if (after.alreadyConverted) {
        // 以帳本換算 entry 的 delta 為準統計
        const entry = (result.snapshot.val() as Account)?.entries?.[LEGACY_POINTS_CONVERSION_ID];
        const d = num(entry?.delta);
        if (d > 0) { converted += 1; totalDelta += d; }
      }
    }
  }
  await markerRef.update({ status: 'done', finishedAt: Date.now(), converted, totalDelta });
  return { converted, totalDelta };
}
