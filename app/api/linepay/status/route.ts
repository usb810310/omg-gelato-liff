import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

/**
 * 前端查詢 LINE Pay 是否已啟用（只回布林，不回任何憑證資訊）。
 * 啟用條件與 /api/linepay/request 一致：LINEPAY_ONLINE_ENABLED=true
 * 且 LINEPAY_CHANNEL_ID / LINEPAY_CHANNEL_SECRET 已設定。
 */
export async function GET() {
  const enabled = process.env.LINEPAY_ONLINE_ENABLED === 'true'
    && Boolean(process.env.LINEPAY_CHANNEL_ID)
    && Boolean(process.env.LINEPAY_CHANNEL_SECRET);
  return NextResponse.json({ success: true, enabled });
}
