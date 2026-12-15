import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getShopStatus, type BusinessHours } from '@/lib/business-hours';
import { firebaseGet } from '@/lib/firebase-server';
import { adminDatabaseRef } from '@/lib/firebase-admin';
import { getLiffV2Url } from '@/lib/linepay';
import { reverseOrderPoints } from '@/lib/member-points';
import { getPaymentDisplayStatus, isOrderCancelled, isOrderTerminal } from '@/lib/order-status';

// LINE Messaging API webhook：關鍵字自動回覆＋客人關鍵字取消訂單。
// 用 Reply API 回覆（不佔每月推播額度）；非關鍵字訊息不回覆，避免干擾客服對話。
// 需要 env：LINE_CHANNEL_SECRET（Messaging API channel 的 Channel secret，驗簽用）、
// LINE_CHANNEL_ACCESS_TOKEN（既有，Reply API 用）。
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SHOP_ADDRESS = '宜蘭縣羅東鎮大新里和平路 79 號';

type LineEvent = {
  type?: string;
  replyToken?: string;
  source?: { type?: string; userId?: string };
  message?: { type?: string; text?: string };
  postback?: { data?: string };
};

type TodayFlavor = {
  name?: string;
  soldOut?: boolean;
  sortOrder?: number;
};

// 客人可自行取消的狀態：與 LIFF 服務頁「免費取消」/ cancelWaitingOrder 一致，
// 店家接單（accepted 之後）就不能自助取消，要洽客服。
const CANCELLABLE_STATUSES = new Set(['', 'waiting', 'pending', 'waiting_accept', '等待接單', '等待店家接單']);

type OrderRecord = {
  key: string;
  orderNo?: string | number;
  pickupNo?: string | number;
  userId?: string | null;
  status?: string;
  payment?: string;
  paymentStatus?: string;
  total?: number | string;
  items?: Array<{ name?: string; qty?: number; flavorDisplay?: string }>;
  createdAt?: string | number;
  time?: string | number;
  cancelledBy?: string;
  [key: string]: unknown;
};

function verifySignature(rawBody: string, signature: string | null, secret: string) {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  let received: Buffer;
  try {
    received = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function quickReply() {
  const labels = ['今日口味', '營業時間', '點餐', '點數', '地址', '取消訂單'];
  return {
    items: labels.map((label) => ({
      type: 'action',
      action: { type: 'message', label, text: label },
    })),
  };
}

type ReplyMessage = Record<string, unknown>;

async function replyMessages(replyToken: string, messages: ReplyMessage[]) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) {
    console.error('[line-webhook] LINE_CHANNEL_ACCESS_TOKEN 未設定，無法回覆');
    return;
  }
  const response = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ replyToken, messages }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    console.error('[line-webhook] Reply API 失敗', response.status, error?.message || '');
  }
}

async function replyText(replyToken: string, text: string) {
  await replyMessages(replyToken, [{ type: 'text', text, quickReply: quickReply() }]);
}

async function flavorsText() {
  try {
    const data = await firebaseGet<Record<string, TodayFlavor> | null>('todayFlavors');
    const flavors = Object.values(data || {})
      .filter((flavor) => flavor?.name)
      .sort((a, b) => (a.sortOrder ?? 999) - (b.sortOrder ?? 999));
    if (!flavors.length) {
      return '今日口味還沒上架，請稍後再問一次，或直接點餐看看。';
    }
    const lines = flavors.map((flavor) => `・${flavor.name}${flavor.soldOut ? '（售完）' : ''}`);
    return `今日口味：\n${lines.join('\n')}\n\n想吃哪一味？點下方「點餐」就可以線上訂購。`;
  } catch (error) {
    console.error('[line-webhook] 讀取 todayFlavors 失敗', error);
    return '不好意思，現在查不到今日口味，請稍後再試，或直接到店看看。';
  }
}

async function businessHoursText() {
  try {
    const hours = await firebaseGet<BusinessHours | null>('businessHours');
    const status = getShopStatus(hours);
    return `${status.label}\n${status.detail}\n\n門市：${SHOP_ADDRESS}`;
  } catch (error) {
    console.error('[line-webhook] 讀取 businessHours 失敗', error);
    return '不好意思，現在查不到營業時間，請稍後再試。';
  }
}

async function keywordReply(text: string): Promise<string | null> {
  const normalized = text.trim();
  if (normalized.includes('今日口味') || normalized.includes('口味')) {
    return flavorsText();
  }
  if (normalized.includes('營業時間') || normalized.includes('幾點')) {
    return businessHoursText();
  }
  if (normalized.includes('點餐') || normalized.includes('訂購')) {
    // 沿用訂單小卡的連結組法：Preview 直連 Preview /liff-v2，正式用公開 LIFF 連結。
    return `點這裡線上點餐，現場付款取餐：\n${getLiffV2Url({ tab: 'home' })}`;
  }
  if (normalized.includes('點數') || normalized.includes('集點')) {
    return `點這裡看你的會員點數與兌換：\n${getLiffV2Url({ tab: 'points' })}`;
  }
  if (normalized.includes('地址') || normalized.includes('在哪')) {
    return `OMG! On My Gelato\n${SHOP_ADDRESS}\nhttps://maps.google.com/?q=${encodeURIComponent(SHOP_ADDRESS)}`;
  }
  // 其他訊息不回覆，留給客服人工處理。
  return null;
}

// ---- 客人關鍵字取消訂單 ----
// 只認「取消訂單」（不認單獨「取消」，避免誤觸）；先列出最近一筆可取消的
// 未付款待接單訂單讓客人確認，點「確認取消」postback 後伺服器再重驗本人、
// 未付款、狀態，原子更新為 cancelled。已付款不自助取消（要先退款，洽店家）。

function orderTime(order: OrderRecord) {
  const raw = order.createdAt ?? order.time;
  const parsed = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function isCancellableUnpaid(order: OrderRecord) {
  const status = String(order.status || '').trim();
  if (isOrderTerminal(order) || !CANCELLABLE_STATUSES.has(status)) return false;
  const payment = getPaymentDisplayStatus(order);
  return payment !== '已付款' && payment !== '付款處理中';
}

async function findOwnOrders(userId: string): Promise<OrderRecord[]> {
  const snapshot = await adminDatabaseRef('orders').orderByChild('userId').equalTo(userId).get();
  const orders: OrderRecord[] = [];
  snapshot.forEach((child) => {
    const value = child.val() as Omit<OrderRecord, 'key'> | null;
    if (value && child.key) orders.push({ ...value, key: child.key });
    return false;
  });
  return orders.sort((a, b) => orderTime(b) - orderTime(a));
}

function orderSummaryText(order: OrderRecord) {
  const items = (order.items || [])
    .map((item) => `・${item.name || '商品'}${item.flavorDisplay ? `（${item.flavorDisplay}）` : ''} ×${item.qty || 1}`)
    .join('\n');
  return [
    `取餐號 ${order.pickupNo || order.orderNo}（訂單編號 ${order.orderNo}）`,
    items,
    `金額 $${order.total ?? ''}，現場付款尚未付款`,
  ].filter(Boolean).join('\n');
}

async function cancelKeywordReply(userId: string): Promise<ReplyMessage[]> {
  let orders: OrderRecord[];
  try {
    orders = await findOwnOrders(userId);
  } catch (error) {
    console.error('[line-webhook] 查詢客人訂單失敗', error);
    return [{ type: 'text', text: '不好意思，現在查不到你的訂單，請稍後再傳一次「取消訂單」，或直接聯絡店家。', quickReply: quickReply() }];
  }

  const target = orders.find(isCancellableUnpaid);
  if (!target) {
    const active = orders.find((order) => !isOrderTerminal(order) && String(order.status || '').trim() !== 'completed');
    let text: string;
    if (active && getPaymentDisplayStatus(active) === '已付款') {
      text = `你最近一筆訂單（取餐號 ${active.pickupNo || active.orderNo}）已經付款，無法直接取消。\n需要取消請聯絡店家協助退款處理。`;
    } else if (active) {
      text = `你最近一筆訂單（取餐號 ${active.pickupNo || active.orderNo}）店家已經接單製作中，無法自助取消。\n需要取消請直接聯絡店家。`;
    } else {
      text = '找不到可以取消的訂單。\n只有尚未付款、店家還沒接單的訂單可以自助取消；如果剛下單，請稍等幾秒再傳一次「取消訂單」。';
    }
    return [{ type: 'text', text, quickReply: quickReply() }];
  }

  const data = `action=cancel_order&orderId=${encodeURIComponent(target.key)}&orderNo=${encodeURIComponent(String(target.orderNo))}`;
  const keepData = `action=keep_order&orderId=${encodeURIComponent(target.key)}&orderNo=${encodeURIComponent(String(target.orderNo))}`;
  return [{
    type: 'text',
    text: `要取消這筆訂單嗎？\n\n${orderSummaryText(target)}\n\n取消後無法復原，需要的話請重新下單。`,
    quickReply: {
      items: [
        { type: 'action', action: { type: 'postback', label: '確認取消', data, displayText: '確認取消這筆訂單' } },
        { type: 'action', action: { type: 'postback', label: '保留訂單', data: keepData, displayText: '保留訂單' } },
      ],
    },
  }];
}

type CancelOutcome = 'cancelled' | 'already_cancelled' | 'paid' | 'processing' | 'accepted' | 'not_found';

async function cancelOrderByKeyword(userId: string, orderId: string, orderNo: string): Promise<{ outcome: CancelOutcome; order: OrderRecord | null }> {
  const orderRef = adminDatabaseRef(`orders/${orderId}`);
  const state: { outcome: CancelOutcome; seen: OrderRecord | null } = { outcome: 'not_found', seen: null };
  // 原子交易內重驗：本人、未付款、待接單狀態，全部通過才寫入 cancelled。
  // 欄位寫法與 cancelWaitingOrder（LIFF 免費取消）一致，POS 端看到的狀態相同。
  const result = await orderRef.transaction((current) => {
    state.outcome = 'not_found';
    state.seen = null;
    const latest = current as Omit<OrderRecord, 'key'> | null;
    if (!latest || latest.userId !== userId || String(latest.orderNo) !== orderNo) return;
    const order = { ...latest, key: orderId } as OrderRecord;
    state.seen = order;
    if (isOrderCancelled(order)) {
      // 重複點確認：已取消就冪等回覆，不重複寫入。
      state.outcome = 'already_cancelled';
      return;
    }
    if (isOrderTerminal(order)) {
      state.outcome = 'accepted';
      return;
    }
    const status = String(order.status || '').trim();
    if (!CANCELLABLE_STATUSES.has(status)) {
      state.outcome = 'accepted';
      return;
    }
    const payment = getPaymentDisplayStatus(order);
    if (payment === '已付款') {
      state.outcome = 'paid';
      return;
    }
    if (payment === '付款處理中') {
      state.outcome = 'processing';
      return;
    }
    state.outcome = 'cancelled';
    return {
      ...latest,
      status: 'cancelled',
      voided: true,
      cancelledBy: 'customer',
      cancelledVia: 'line-keyword',
      cancelledAt: new Date().toISOString(),
      paymentStatus: 'cancelled',
      refundStatus: null,
      pointsReversalStatus: 'pending',
      pointsReversalError: null,
    };
  });

  if (result.committed && state.outcome === 'cancelled') {
    // 與 LIFF 取消相同：撤銷該單點數（未付款待接單通常還沒入點，失敗不擋取消）。
    try {
      await reverseOrderPoints(orderNo, orderId);
    } catch (error) {
      console.error('[line-webhook] 關鍵字取消後撤銷點數失敗', error);
    }
  }
  return { outcome: state.outcome, order: state.seen };
}

async function postbackReply(userId: string, data: string): Promise<ReplyMessage[] | null> {
  const params = new URLSearchParams(data);
  const action = params.get('action');
  const orderId = params.get('orderId') || '';
  const orderNo = params.get('orderNo') || '';
  if (action === 'keep_order') {
    return [{ type: 'text', text: '好的，這筆訂單保留，店家接單後會通知你取餐。', quickReply: quickReply() }];
  }
  if (action !== 'cancel_order') return null;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId) || !orderNo) {
    return [{ type: 'text', text: '找不到這筆訂單，請重新傳一次「取消訂單」確認。', quickReply: quickReply() }];
  }

  try {
    const { outcome, order } = await cancelOrderByKeyword(userId, orderId, orderNo);
    const pickup = order ? `取餐號 ${order.pickupNo || order.orderNo}` : `訂單編號 ${orderNo}`;
    const text = {
      cancelled: `已取消你的訂單（${pickup}），不用到店取餐。\n想吃的時候隨時再點餐！`,
      already_cancelled: `這筆訂單（${pickup}）已經取消了，不用再處理。`,
      paid: `這筆訂單（${pickup}）已經付款，無法直接取消。\n需要取消請聯絡店家協助退款處理。`,
      processing: `這筆訂單（${pickup}）付款處理中，暫時無法取消，請稍後再試或聯絡店家。`,
      accepted: `這筆訂單（${pickup}）店家已經接單或已完成，無法自助取消。\n需要取消請直接聯絡店家。`,
      not_found: '找不到這筆訂單，可能已經處理完畢。請重新傳一次「取消訂單」確認，或聯絡店家。',
    }[outcome];
    return [{ type: 'text', text, quickReply: quickReply() }];
  } catch (error) {
    console.error('[line-webhook] 關鍵字取消訂單失敗', error);
    return [{ type: 'text', text: '不好意思，取消沒有成功，請稍後再傳一次「取消訂單」，或直接聯絡店家。', quickReply: quickReply() }];
  }
}

export async function POST(request: Request) {
  const secret = process.env.LINE_CHANNEL_SECRET?.trim();
  if (!secret) {
    console.error('[line-webhook] LINE_CHANNEL_SECRET 未設定，拒絕處理 webhook');
    return NextResponse.json({ error: 'webhook not configured' }, { status: 503 });
  }

  const rawBody = await request.text();
  if (!verifySignature(rawBody, request.headers.get('x-line-signature'), secret)) {
    console.error('[line-webhook] x-line-signature 驗證失敗');
    return NextResponse.json({ error: 'invalid signature' }, { status: 401 });
  }

  let events: LineEvent[] = [];
  try {
    events = (JSON.parse(rawBody)?.events || []) as LineEvent[];
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 });
  }

  // LINE Developers 後台按 Verify 時會送空 events，驗簽通過就回 200。
  for (const event of events) {
    if (!event.replyToken) continue;
    // 取消訂單只處理一對一聊天，確保 source.userId 是訂單本人。
    const userId = event.source?.type === 'user' ? event.source.userId : undefined;

    if (event.type === 'postback' && event.postback?.data) {
      if (!userId) continue;
      const messages = await postbackReply(userId, event.postback.data);
      if (messages) await replyMessages(event.replyToken, messages);
      continue;
    }

    if (event.type !== 'message' || event.message?.type !== 'text') continue;
    const text = event.message.text || '';
    // 只認「取消訂單」，單獨傳「取消」不觸發，避免誤觸。
    if (text.includes('取消訂單')) {
      if (!userId) {
        await replyText(event.replyToken, '取消訂單請私訊官方帳號傳「取消訂單」，我再幫你確認是哪一筆。');
        continue;
      }
      await replyMessages(event.replyToken, await cancelKeywordReply(userId));
      continue;
    }
    const reply = await keywordReply(text);
    if (reply) await replyText(event.replyToken, reply);
  }

  return NextResponse.json({ ok: true });
}
