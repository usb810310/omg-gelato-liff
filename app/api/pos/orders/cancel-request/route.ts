import { NextResponse } from 'next/server';
import { approveCancelRequestByStaff, cancelOrderByStaff, OrderCancellationError } from '@/lib/linepay';
import { requirePosStaff } from '@/lib/pos-auth';

export const runtime = 'nodejs';

/**
 * POS 同意取消申請／直接取消已付款訂單：LIFF 後端先 LINE Pay 自動退款，
 * 成功才取消＋回收點數；失敗回真實錯誤，申請維持 pending。
 * 商家登入 token 驗證（posStaff claim 或 STAFF_ALLOWED_EMAILS）。
 */
function corsHeaders(request: Request) {
  const origin = request.headers.get('origin') || '';
  const allowed = /^https:\/\/(omg-pos-v2(-[a-z0-9-]+)?\.vercel\.app|omg-pos-systems\.pages\.dev|main\.omg-pos-systems\.pages\.dev)$/.test(origin)
    ? origin : 'https://omg-pos-v2.vercel.app';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  };
}
export function OPTIONS(request: Request) { return new Response(null, { status: 204, headers: corsHeaders(request) }); }
export async function POST(request: Request) {
  const headers = corsHeaders(request);
  try {
    const staff = await requirePosStaff(request);
    const body = await request.json().catch(() => ({}));
    const operator = staff.email || staff.uid;
    if (body?.action === 'direct-cancel') {
      const orderNo = body?.orderNo != null ? String(body.orderNo).trim() : '';
      const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : '';
      const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 300) : '門市取消';
      if (!orderNo) return NextResponse.json({ success: false, error: '缺少有效的訂單編號' }, { status: 400, headers });
      const result = await cancelOrderByStaff(orderNo, orderId || undefined, operator, reason);
      return NextResponse.json({ success: true, ...result }, { headers });
    }
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : '';
    if (!requestId) return NextResponse.json({ success: false, error: '缺少取消申請編號' }, { status: 400, headers });
    const result = await approveCancelRequestByStaff(requestId, operator);
    return NextResponse.json({ success: true, ...result }, { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : '同意取消處理失敗';
    const status = error instanceof OrderCancellationError ? error.statusCode
      : /登入|權限|Token/.test(message) ? 401 : 500;
    return NextResponse.json({ success: false, refunded: false, error: message }, { status, headers });
  }
}
