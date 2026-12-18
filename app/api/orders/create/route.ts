import { NextResponse } from 'next/server';
import { getLineMember } from '@/lib/member-points';
import { firebaseClaim, firebaseDelete, firebaseGet, firebasePost, firebasePut, firebaseRateLimit, reservePickupCode } from '@/lib/firebase-server';
import { validatePickupSlot, type Announcement, type BusinessHours } from '@/lib/business-hours';
import { buildOrderCard, pushLineMessage } from '@/lib/line-notify';

export const runtime = 'nodejs';
const PRICE_TABLE: Record<string, number> = { 'OMG獨享杯': 100, 'OMG雙重奏': 120, 'OMG分享盒': 420 };
const FLAVOR_COUNT: Record<string, number> = { 'OMG獨享杯': 1, 'OMG雙重奏': 2, 'OMG分享盒': 3 };
// 單筆總數量上限：正常客人（含多盒分享盒）遠低於此，擋的是腳本灌單。
const MAX_TOTAL_QTY = 30;
function text(value: unknown, max = 500) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
function dateKey() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date()).replaceAll('-', ''); }
function safeItems(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 30) throw new Error('訂單品項無效');
  const items = value.map((raw) => {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const name = text(item.name, 40);
    const price = PRICE_TABLE[name];
    const qty = Number(item.qty ?? item.quantity ?? 0);
    if (!price || !Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error('訂單品項或數量無效');
    return { name, price, qty, flavorDisplay: text(item.flavorDisplay, 240) };
  });
  const totalQty = items.reduce((sum, item) => sum + item.qty, 0);
  if (totalQty > MAX_TOTAL_QTY) throw new Error(`單筆訂單最多 ${MAX_TOTAL_QTY} 份，大量訂購請直接聯絡門市`);
  return items;
}

// 口味後端驗證：每個品項選的口味必須是今日口味、未售完，數量符合品項（獨享1/雙重2/分享3，可重複）。
// 口味當天現做當天公布，不在今日清單的（含門市限定臨時口味）一律擋下。
function validateFlavors(items: ReturnType<typeof safeItems>, todayFlavors: unknown) {
  const rows = Array.isArray(todayFlavors) ? todayFlavors : todayFlavors && typeof todayFlavors === 'object' ? Object.values(todayFlavors) : [];
  const available = new Map<string, boolean>(); // name -> soldOut
  for (const raw of rows) {
    if (typeof raw === 'string') { if (raw.trim()) available.set(raw.trim(), false); continue; }
    const row = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const name = text(row.name || row.flavor || row.title, 80);
    if (!name) continue;
    const soldOut = row.soldOut === true || row.isSoldOut === true || row.soldout === true || row.status === 'soldOut';
    available.set(name, soldOut);
  }
  if (!available.size) throw new Error('今日口味尚未公布，請稍後再訂購');
  for (const item of items) {
    const picked = item.flavorDisplay.split('+').map((f) => f.trim()).filter(Boolean);
    if (picked.length !== FLAVOR_COUNT[item.name]) {
      throw new Error(`${item.name} 需要選 ${FLAVOR_COUNT[item.name]} 種口味，請重新選擇`);
    }
    for (const flavor of picked) {
      if (!available.has(flavor)) throw new Error(`「${flavor}」不是今日口味，口味當天現做當天公布，請重新選擇`);
      if (available.get(flavor)) throw new Error(`「${flavor}」已售完，請改選其他口味`);
    }
  }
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
    const paymentMethod = text(order.paymentMethod, 30) === 'LINE_PAY' ? 'LINE_PAY' : 'ONSITE_CASH';
    if (paymentMethod === 'LINE_PAY') {
      if (!member) return NextResponse.json({ success: false, error: 'LINE Pay 需登入 LINE 後使用，或改現場付款' }, { status: 401 });
      if (process.env.LINEPAY_ONLINE_ENABLED !== 'true' || !process.env.LINEPAY_CHANNEL_ID || !process.env.LINEPAY_CHANNEL_SECRET) {
        return NextResponse.json({ success: false, error: 'LINE Pay 暫停使用，請改現場付款' }, { status: 503 });
      }
    }
    const pickupDate = text(order.pickupDate, 10);
    const pickupTime = text(order.pickupTime, 20);
    const [businessHours, announcements, todayFlavors] = await Promise.all([
      firebaseGet<BusinessHours | null>('businessHours').catch(() => null),
      firebaseGet<Record<string, Announcement> | null>('announcements').catch(() => null),
      firebaseGet<unknown>('todayFlavors').catch(() => null),
    ]);
    const pickupValidation = validatePickupSlot(businessHours, pickupDate, pickupTime, new Date(), announcements);
    if (!pickupValidation.ok) {
      return NextResponse.json({ success: false, error: pickupValidation.error }, { status: 409 });
    }
    const items = safeItems(order.items);
    validateFlavors(items, todayFlavors);
    // 訪客限流：未登入同一來源 10 分鐘最多 5 單，擋腳本灌假單；LINE 會員不受此限。
    if (!member) {
      const forwarded = request.headers.get('x-forwarded-for') || '';
      const clientKey = forwarded.split(',')[0].trim() || request.headers.get('x-real-ip') || 'unknown';
      const allowed = await firebaseRateLimit(`guest-order:${clientKey}`, 5, 10 * 60 * 1000).catch(() => true);
      if (!allowed) return NextResponse.json({ success: false, error: '下單太頻繁，請稍後再試，或用 LINE 登入訂購' }, { status: 429 });
    }
    const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    // 冪等：同一購物車重送（連點/網路重試）只建一單，回傳原訂單。
    const idempotencyKey = text(body?.idempotencyKey, 80);
    const idemPath = /^[A-Za-z0-9-]{16,80}$/.test(idempotencyKey) ? `orderIdempotency/${idempotencyKey}` : '';
    if (idemPath) {
      type Idem = { status: string; orderNo?: string; pickupNo?: string; orderId?: string | null; paymentMethod?: string };
      const claim = await firebaseClaim<Idem>(idemPath, { status: 'processing' });
      if (!claim.committed) {
        // 已有同一鍵：等首單完成後回原訂單，不重複建單/推播
        for (let i = 0; i < 16; i += 1) {
          const existing = await firebaseGet<Idem | null>(idemPath).catch(() => null);
          if (existing?.status === 'completed' && existing.orderNo) {
            return NextResponse.json({ success: true, duplicate: true, orderNo: existing.orderNo, pickupNo: existing.pickupNo || '', orderId: existing.orderId || null, paymentMethod: existing.paymentMethod || paymentMethod });
          }
          if (!existing) break; // 首單失敗已釋放佔位，往下正常建單
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        const again = await firebaseGet<Idem | null>(idemPath).catch(() => null);
        if (again?.status === 'processing') {
          return NextResponse.json({ success: false, error: '訂單正在送出，請稍候勿重新下單' }, { status: 409 });
        }
        if (again?.status === 'completed' && again.orderNo) {
          return NextResponse.json({ success: true, duplicate: true, orderNo: again.orderNo, pickupNo: again.pickupNo || '', orderId: again.orderId || null, paymentMethod: again.paymentMethod || paymentMethod });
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
      // 付款方式依客人結帳選擇寫入（後端驗證 LINE Pay 需會員＋已啟用）
      payment: paymentMethod === 'LINE_PAY' ? '未付款' : '現場付款', paymentStatus: 'unpaid',
      paymentMethod,
      ...(paymentMethod === 'LINE_PAY' ? { paymentProvider: 'LINE_PAY' } : {}),
      paymentNote: paymentMethod === 'LINE_PAY' ? 'LINE Pay' : '現場付款', remark: text(order.remark, 240), pickupRemark: text(order.pickupRemark, 240),
      customerNote: text(order.customerNote, 120), idempotencyKey: idemPath ? idempotencyKey : null, source: member ? 'LIFF' : 'WEB_GUEST', status: 'waiting_accept', voided: false,
      // 會員身分以後端驗證的 LINE 帳號為準，不信前端傳入的 memberNo/memberKey/phone。
      memberNo: null, memberKey: member ? `line_${member.userId}` : null, phone: null,
      memberType: member ? 'line' : 'guest', pointsAwardStatus: member ? 'pending' : 'disabled', createdAt: new Date().toISOString(),
    };
    result = await firebasePost<{ name?: string }>('orders', orderData);
    if (idemPath) await firebasePut(idemPath, { status: 'completed', orderNo, pickupNo, orderId: result?.name || null, paymentMethod, completedAt: new Date().toISOString() }).catch(() => null);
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
          paymentHint: paymentMethod === 'LINE_PAY' ? 'LINE Pay 付款完成後集點' : '到店現場付款，付款完成後集點',
        }));
      } catch (e) { console.error('LINE 小卡推播失敗', e); }
    }
    return NextResponse.json({ success: true, orderNo, pickupNo, orderId: result?.name || null, paymentMethod });
  } catch (error) {
    const message = error instanceof Error ? error.message : '建立訂單失敗';
    return NextResponse.json({ success: false, error: message }, { status: /Token|登入|會員/.test(message) ? 401 : 400 });
  }
}
