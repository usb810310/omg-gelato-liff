import { NextResponse } from 'next/server';
import { appendChatMessage, createCancelRequest } from '@/lib/cancel-requests';

export const runtime = 'nodejs';

const corsHeaders = {
  'Access-Control-Allow-Origin': 'https://omg-gelato79.pages.dev',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

type LineIdToken = {
  userId?: string;
  displayName?: string;
};

async function verifyLineAccessToken(accessToken: string) {
  const response = await fetch('https://api.line.me/v2/profile', {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  return (await response.json()) as LineIdToken;
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function POST(request: Request) {
  try {
    const payload: unknown = await request.json().catch(() => null);
    const body = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const orderNo = typeof body?.orderNo === 'string' || typeof body?.orderNo === 'number'
      ? String(body.orderNo).trim()
      : '';
    const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : '';
    const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
    if (!orderNo || (orderId && !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) || !accessToken || accessToken.length > 8192) {
      return NextResponse.json({ success: false, error: '缺少有效的訂單或登入資訊' }, { status: 400, headers: corsHeaders });
    }

    const lineUser = await verifyLineAccessToken(accessToken);
    if (!lineUser?.userId) {
      return NextResponse.json({ success: false, error: '登入驗證已失效，請重新開啟 LINE 頁面' }, { status: 401, headers: corsHeaders });
    }

    // 店主 2026-12-15 定案：客人不能直接取消。此端點（舊 LIFF／公開菜單頁
    // 仍會呼叫）改為建立取消申請等店家在 POS 同意，不直接取消、不發 Push，
    // 避免舊入口繞過店家確認。新版 LIFF 改走 /api/member/chat 聊天窗口。
    const result = await createCancelRequest({
      userId: lineUser.userId,
      displayName: lineUser.displayName || '',
      message: '取消訂單',
      source: 'cancel-order-api',
      orderId: orderId || undefined,
      orderNo,
    });
    try {
      const orderFields = result.order
        ? {
            orderId: result.order.key,
            orderNo: String(result.order.orderNo ?? ''),
            pickupNo: String(result.order.pickupNo || result.order.orderNo || ''),
          }
        : {};
      await appendChatMessage({
        userId: lineUser.userId,
        displayName: lineUser.displayName || '',
        sender: 'customer',
        text: '取消訂單',
        source: 'cancel-order-api',
        ...orderFields,
        ...(result.request ? { cancelRequestId: result.request.id } : {}),
      });
      await appendChatMessage({
        userId: lineUser.userId,
        displayName: lineUser.displayName || '',
        sender: 'system',
        text: result.replyText,
        source: 'cancel-order-api',
        ...orderFields,
        ...(result.request ? { cancelRequestId: result.request.id } : {}),
      });
    } catch (chatError) {
      console.error('寫入聊天紀錄失敗:', chatError);
    }
    const accepted = result.outcome === 'created' || result.outcome === 'duplicate';
    return NextResponse.json({
      success: accepted,
      cancelled: false,
      cancelRequestStatus: result.request?.status || null,
      outcome: result.outcome,
      message: result.replyText,
      ...(accepted ? {} : { error: result.replyText }),
    }, { status: accepted ? 200 : 409, headers: corsHeaders });
  } catch (error) {
    console.error('顧客取消申請失敗:', error);
    const message = error instanceof Error ? error.message : '取消申請失敗，請稍後再試';
    return NextResponse.json({ success: false, error: message }, { status: 500, headers: corsHeaders });
  }
}
