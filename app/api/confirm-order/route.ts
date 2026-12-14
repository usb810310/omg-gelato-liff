import { NextResponse } from 'next/server';
import { buildOrderCard, pushLineMessage } from '@/lib/line-notify';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { userId, orderNo, pickupNo, total, items, status } = body;
    if (!userId) return NextResponse.json({ success: false, error: '缺少 userId' }, { status: 400 });
    const titles: Record<string, string> = {
      accepted: '店家已接單', preparing: '餐點製作中', ready: '餐點完成，請取餐',
      completed: '訂單完成，謝謝光臨', cancelled: '訂單已取消', rejected: '訂單未成立',
    };
    const title = titles[String(status || '')] || '訂單已確認';
    await pushLineMessage(userId, buildOrderCard({
      orderNo, pickupNo, total, items, title,
      subtitle: status === 'ready' ? '請到櫃檯出示取餐號碼' : undefined,
      paymentHint: status === 'cancelled' || status === 'rejected' ? undefined : '到店現場付款，付款完成後集點',
    }));
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('通知客人失敗:', error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : '未知錯誤' }, { status: 500 });
  }
}
