import { adminDatabaseRef } from '@/lib/firebase-admin';

// 線上金流開關（店主 2026-12-18 定案）：POS 線上管理頁切換，LIFF 讀同一欄位。
// RTDB 路徑：pos/settings/onlinePayment = { linePayEnabled: boolean, updatedAt?, updatedBy? }
// POS 邊寫入時請用這個路徑與欄位名；LIFF 前端不直連此節點，經
// GET /api/linepay/status 取得 enabled（env 總開關 && 憑證 && 本開關）。
// 預設開：節點不存在、欄位缺失或讀取失敗都視為開啟，維持現況；
// 只有明確寫入 false 才關閉。容忍 POS 寫成 { enabled: boolean } 或直接 boolean。
export const ONLINE_PAYMENT_SETTINGS_PATH = 'pos/settings/onlinePayment';

export function parseOnlinePaymentSetting(value: unknown): boolean {
  if (value === false) return false;
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    if (row.linePayEnabled === false || row.enabled === false) return false;
  }
  return true;
}

// 店家開關（POS 控制）。讀不到 fallback 開，不因設定節點異常擋住付款。
export async function isLinePayStoreEnabled(): Promise<boolean> {
  try {
    const snapshot = await adminDatabaseRef(ONLINE_PAYMENT_SETTINGS_PATH).get();
    return parseOnlinePaymentSetting(snapshot.val());
  } catch (error) {
    console.error('[online-payment] 讀取線上金流開關失敗，fallback 開啟', error);
    return true;
  }
}

// env 總開關＋憑證（不含店家開關），與既有判定一致。
export function isLinePayEnvEnabled(): boolean {
  return process.env.LINEPAY_ONLINE_ENABLED === 'true'
    && Boolean(process.env.LINEPAY_CHANNEL_ID)
    && Boolean(process.env.LINEPAY_CHANNEL_SECRET);
}

// 客人實際可用：env 總開關＋憑證＋店家開關全開。
export async function isLinePayOnlineEnabled(): Promise<boolean> {
  if (!isLinePayEnvEnabled()) return false;
  return isLinePayStoreEnabled();
}
