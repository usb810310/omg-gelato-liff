import { NextResponse } from 'next/server';
import { buildOrderCard } from '@/lib/line-notify';

const allowedOrigins = new Set([
  'https://my-liff-app-xi.vercel.app',
  'https://omg-gelato-omg-liff.vercel.app',
  'https://omg-gelato-git-main-omg-liff.vercel.app',
  'https://omg-gelato79.pages.dev',
]);

function getCorsHeaders(request: Request) {
  const origin = request.headers.get('origin');
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  });
  if (origin && allowedOrigins.has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }
  return headers;
}

export function OPTIONS(request: Request) {
  const headers = getCorsHeaders(request);
  const origin = request.headers.get('origin');
  const status = origin && !allowedOrigins.has(origin) ? 403 : 204;
  return new NextResponse(null, { status, headers });
}

type IncomingItem = {
  name?: string;
  qty?: number;
  price?: number;
  flavorDisplay?: string;
};

function buildPickupLabel(pickupDay?: string, pickupTime?: string) {
  if (pickupDay && pickupTime) {
    return `${pickupDay === 'tomorrow' ? '明天' : '今天'} ${pickupTime}`;
  }
  return '';
}

export async function POST(request: Request) {
  const corsHeaders = getCorsHeaders(request);
  const origin = request.headers.get('origin');
  if (origin && !allowedOrigins.has(origin)) {
    return NextResponse.json(
      { success: false, error: '不允許的網站來源' },
      { status: 403, headers: corsHeaders },
    );
  }
  try {
    const body = await request.json();
    const {
      orderText,
      orderNo,
      pickupNo,
      pickupNumber,
      userId,
      items = [],
      total,
      pickupDay,
      pickupTime,
      payMethod,
      customerNote,
    } = body;
    const recipientUserId = typeof userId === 'string' ? userId.trim() : '';
    const isLinePayPending = payMethod === 'onsite_linepay';

    void orderText; void customerNote;
    const customerPickupNumber = pickupNumber || pickupNo || '待分配';
    const pickupLabel = buildPickupLabel(pickupDay, pickupTime);

    const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;

    if (!CHANNEL_ACCESS_TOKEN) {
      return NextResponse.json(
        { success: false, error: 'LINE 環境變數未設定' },
        { status: 500, headers: corsHeaders },
      );
    }

    const customerCard = buildOrderCard({
      orderNo: String(orderNo || '—'),
      pickupNo: String(customerPickupNumber),
      total: total != null ? Number(total) : 0,
      items: Array.isArray(items) ? (items as IncomingItem[]) : [],
      title: isLinePayPending ? '訂單已建立，請完成付款' : '成功送出訂單',
      subtitle: pickupLabel ? `${pickupLabel} 取餐` : undefined,
      paymentHint: isLinePayPending ? '請依照頁面完成 LINE Pay 付款' : '到店現場付款，付款完成後集點',
    });

    let customerError: string | null = null;

    if (!recipientUserId) {
      return NextResponse.json(
        { success: true, notified: false, warning: '找不到 LINE userId，無法傳送聊天室小卡；請從 LINE 重新開啟訂購頁。' },
        { headers: corsHeaders },
      );
    }

    if (recipientUserId) {
      const res = await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${CHANNEL_ACCESS_TOKEN}`,
        },
        body: JSON.stringify({ to: recipientUserId, messages: [customerCard] }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        console.error('❌ 通知客人失敗:', JSON.stringify(err));
        customerError = err.message || `通知客人失敗（HTTP ${res.status}）`;
      }
    }

    return NextResponse.json({ success: !customerError, notified: !customerError, warning: customerError }, { headers: corsHeaders, status: customerError ? 502 : 200 });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : '未知錯誤';
    return NextResponse.json(
      { success: false, error: errorMessage },
      { status: 500, headers: corsHeaders },
    );
  }
}
