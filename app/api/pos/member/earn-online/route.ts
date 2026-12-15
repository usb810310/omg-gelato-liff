import { NextResponse } from 'next/server';
import { earnOnlineOrderPointsByUserId, findOrderByNo } from '@/lib/member-points';
import { requirePosStaff } from '@/lib/pos-auth';

export const runtime = 'nodejs';

/**
 * 線上訂單入點（正式放開）：POS 接單後，現場付款收款並完成取餐
 * （訂單 status=completed）時由 POS server 呼叫；LINE Pay 已付款訂單
 * 也可經此補入。入點規則、倍率、冪等帳本與取消回收都在
 * earnOnlineOrderPointsByUserId：獨享杯回饋 10 點、雙重奏回饋 12 點、分享盒 0 點，
 * 同一訂單重複呼叫 alreadyProcessed=true，不重複入點；
 * 未付款（現場付款未完成）會被 orderIsSettled 擋下，防取消刷點。
 */
function corsHeaders(request: Request) {
  const origin = request.headers.get('origin') || '';
  const allowed = [
    'https://omg-pos-systems.pages.dev',
    'https://main.omg-pos-systems.pages.dev',
    'https://omg-pos-v2.vercel.app',
    'https://omg-pos-v2-git-feat-pos-line-login-omg-liff.vercel.app',
  ].includes(origin) ? origin : 'https://omg-pos-systems.pages.dev';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
}

export function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

export async function POST(request: Request) {
  const headers = corsHeaders(request);
  try {
    await requirePosStaff(request);
    const body = await request.json().catch(() => ({}));
    const orderNo = typeof body?.orderNo === 'string' || typeof body?.orderNo === 'number'
      ? String(body.orderNo).trim() : '';
    const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : '';
    if (!orderNo || !orderId || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
      return NextResponse.json({ success: false, error: '缺少訂單編號或雲端訂單識別碼' }, { status: 400, headers });
    }
    const order = await findOrderByNo(orderNo, orderId);
    if (!order) {
      return NextResponse.json({ success: false, error: '找不到相符的線上訂單' }, { status: 404, headers });
    }
    if (!order.userId) {
      return NextResponse.json({ success: true, points: 0, skipped: 'guest', alreadyProcessed: false }, { headers });
    }
    const result = await earnOnlineOrderPointsByUserId({ userId: order.userId, orderNo, orderId: order.key });
    return NextResponse.json({
      success: true,
      points: result.points,
      basePoints: result.basePoints,
      multiplier: result.multiplier,
      balance: result.balance,
      alreadyProcessed: result.alreadyProcessed,
    }, { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : '線上點數發送失敗';
    const status = /登入|權限|Token/.test(message) ? 401
      : /找不到|綁定|付款|取消|退款|測試|線上|啟用前|不一致|唯一/.test(message) ? 409 : 500;
    return NextResponse.json({ success: false, error: message }, { status, headers });
  }
}
