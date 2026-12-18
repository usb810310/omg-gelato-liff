import { NextResponse } from 'next/server';
import { isLinePayEnvEnabled, isLinePayStoreEnabled } from '@/lib/online-payment';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 前端查詢 LINE Pay 是否可用（只回布林，不回任何憑證資訊）。
 * enabled = env 總開關（LINEPAY_ONLINE_ENABLED＋憑證）&& 店家線上金流開關
 * （RTDB pos/settings/onlinePayment/linePayEnabled，POS 線上管理頁切換，
 * 預設開、讀不到 fallback 開）。結帳選項與補付入口都看 enabled。
 */
export async function GET() {
  const envEnabled = isLinePayEnvEnabled();
  const storeEnabled = envEnabled ? await isLinePayStoreEnabled() : true;
  return NextResponse.json(
    { success: true, enabled: envEnabled && storeEnabled, storeEnabled },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
