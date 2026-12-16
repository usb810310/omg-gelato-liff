import { NextResponse } from 'next/server';

// 店主 2026-12-16 決定：推播只留下單完成小卡一則（一則費用就夠）。
// 接單/製作/可取餐/完成/取消等狀態不再發 LINE Push、不扣額度；
// 客人看狀態改走 LIFF 服務分頁（即時更新）與關鍵字 Reply（免費）。
// 此端點保留相容舊呼叫端：一律回成功但不推播，避免舊版 POS/頁面報錯或重試。
export async function POST() {
  return NextResponse.json({ success: true, notified: false, reason: 'status-push-disabled' });
}
