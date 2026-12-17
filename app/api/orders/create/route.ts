import { NextResponse } from 'next/server';
import { getLineMember } from '@/lib/member-points';
import { firebaseClaim, firebaseDelete, firebaseGet, firebasePost, firebasePut, reservePickupCode } from '@/lib/firebase-server';
import { validatePickupSlot, type Announcement, type BusinessHours } from '@/lib/business-hours';
import { buildOrderCard, pushLineMessage } from '@/lib/line-notify';

export const runtime = 'nodejs';
const PRICE_TABLE: Record<string, number> = { 'OMG獨享杯': 100, 'OMG雙重奏': 120, 'OMG分享盒': 420 };
function text(value: unknown, max = 500) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
function dateKey() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date()).replaceAll('-', ''); }
function safeItems(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 30) throw new Error('訂單品項無效');
  return value.map((raw) => {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const name = text(item.name, 40);
    const price = PRICE_TABLE[name];
    const qty = Number(item.qty ?? item.quantity ?? 0);
    if (!price || !Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error('訂單品項或數量無效');
    return { name, price, qty, flavorDisplay: text(item.flavorDisplay, 240) };
  });
}

function pickupLabel(pickupDate: string, pickupTime: string) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date(Date.now() + 86400000));
  const day = pickupDate === today ? '今天' : pickupDate === tomorrow ? '明天' : pickupDate;
  return pickupTime === 'immediate' ? `${day} 立即取餐` : `${day} ${pickupTime}`;
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const accessToken = text(body?.accessToken, 8192);
    const order = body?.order && typeof body.order === 'object' ? body.order as Record<string, unknown> : {};
    const requestedSource = text(order.source, 30);
    const userId = text(order.userId, 200) || null;
    let member: { userId: string; displayName?: string; pictureUrl?: string } | null = null;
    if (accessToken) {
      member = await getLineMember(accessToken);
      if (userId && userId !== member.userId) return NextResponse.json({ success: false, error: '訂單會員與登入會員不一致' }, { status: 403 });
    } else if (requestedSource === 'LIFF') {
      return NextResponse.json({ success: false, error: 'LINE 登入已失效，請重新開啟點餐頁' }, { status: 401 });
    }
    const pickupDate = text(order.pickupDate, 10);
    const pickupTime = text(order.pickupTime, 20);
    const [businessHours, announcements] = await Promise.all([
      firebaseGet<BusinessHours | null>('businessHours').catch(() => null),
      firebaseGet<Record<string, Announcement> | null>('announcements').catch(() => null),
    ]);
    const pickupValidation = validatePickupSlot(businessHours, pickupDate, pickupTime, new Date(), announcements);
    if (!pickupValidation.ok) {
      return NextResponse.json({ success: false, error: pickupValidation.error }, { status: 409 });
    }
    const items = safeItems(order.items);
    const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    // 冪等：同一購物車重送（連點/網路重試）只建一單，回傳原訂單。
    const idempotencyKey = text(body?.idempotencyKey, 80);
    const idemPath = /^[A-Za-z0-9-]{16,80}$/.test(idempotencyKey) ? `orderIdempotency/${idempotencyKey}` : '';
    if (idemPath) {
      type Idem = { status: string; orderNo?: string; pickupNo?: string; orderId?: string | null };
      const claim = await firebaseClaim<Idem>(idemPath, { status: 'processing' });
      if (!claim.committed) {
        // 已有同一鍵：等首單完成後回原訂單，不重複建單/推播
        for (let i = 0; i < 16; i += 1) {
          const existing = await firebaseGet<Idem | null>(idemPath).catch(() => null);
          if (existing?.status === 'completed' && existing.orderNo) {
            return NextResponse.json({ success: true, duplicate: true, orderNo: existing.orderNo, pickupNo: existing.pickupNo || '', orderId: existing.orderId || null });
          }
          if (!existing) break; // 首單失敗已釋放佔位，往下正常建單
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        const again = await firebaseGet<Idem | null>(idemPath).catch(() => null);
        if (again?.status === 'processing') {
          return NextResponse.json({ success: false, error: '訂單正在送出，請稍候勿重新下單' }, { status: 409 });
        }
        if (again?.status === 'completed' && again.orderNo) {
          return NextResponse.json({ success: true, duplicate: true, orderNo: again.orderNo, pickupNo: again.pickupNo || '', orderId: again.orderId || null });
        }
        const reclaim = await firebaseClaim<Idem>(idemPath, { status: 'processing' });
        if (!reclaim.committed) {
          return NextResponse.json({ success: false, error: '訂單正在送出，請稍候勿重新下單' }, { status: 409 });
        }
      }
    }
    let orderNo = ''; let pickupNo = ''; let result: { name?: string } | null = null;
    try {
    orderNo = `WEB-${Date.now().toString(36).slice(-7).toUpperCase()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    pickupNo = await reservePickupCode(dateKey());
    const orderData = {
      orderNo, channel: 'online', pickupNo, pickupNumber: pickupNo, pickupCode: pickupNo,
      pickupDate, pickupTime,
      userId: member?.userId || null, displayName: member?.displayName || null, pictureUrl: member?.pictureUrl || null,
      time: new Date().toISOString(), date: new Date().toISOString().slice(0, 10), items, subtotal: total, total,
      // 店主決定移除 LINE Pay：舊版前端送來的付款方式一律改現場付款
      payment: '現場付款', paymentStatus: 'unpaid',
      paymentMethod: 'ONSITE_CASH',
      paymentNote: '現場付款', remark: text(order.remark, 240), pickupRemark: text(order.pickupRemark, 240),
      customerNote: text(order.customerNote, 120), idempotencyKey: idemPath ? idempotencyKey : null, source: member ? 'LIFF' : 'WEB_GUEST', status: 'waiting_accept', voided: false,
      memberNo: text(order.memberNo, 40) || null, memberKey: text(order.memberKey, 120) || null, phone: text(order.phone, 30) || null,
      memberType: member ? 'line' : 'guest', pointsAwardStatus: member ? 'pending' : 'disabled', createdAt: new Date().toISOString(),
    };
    result = await firebasePost<{ name?: string }>('orders', orderData);
    if (idemPath) await firebasePut(idemPath, { status: 'completed', orderNo, pickupNo, orderId: result?.name || null, completedAt: new Date().toISOString() }).catch(() => null);
    } catch (createError) {
      if (idemPath) await firebaseDelete(idemPath).catch(() => null); // 建單失敗釋放冪等鍵，客人可重試
      throw createError;
    }
    if (member?.userId) {
      // 全系統唯一一則付費推播：下單完成小卡（一單一則）。接單/可取餐/取消等狀態不推播，客人看 LIFF 或傳關鍵字（免費 Reply）。失敗不擋訂單
      try {
        await pushLineMessage(member.userId, buildOrderCard({
          orderNo, pickupNo, total, items,
          title: '成功送出訂單',
          subtitle: pickupTime ? `${pickupLabel(pickupDate, pickupTime)} 取餐` : undefined,
          paymentHint: '到店現場付款，付款完成後集點',
        }));
      } catch (e) { console.error('LINE 小卡推播失敗', e); }
    }
    return NextResponse.json({ success: true, orderNo, pickupNo, orderId: result?.name || null });
  } catch (error) {
    const message = error instanceof Error ? error.message : '建立訂單失敗';
    return NextResponse.json({ success: false, error: message }, { status: /Token|登入|會員/.test(message) ? 401 : 400 });
  }
}
