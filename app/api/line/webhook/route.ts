import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getShopStatus, type BusinessHours } from '@/lib/business-hours';
import { firebaseGet } from '@/lib/firebase-server';
import { getLiffV2Url } from '@/lib/linepay';
import { appendChatMessage, createCancelRequest } from '@/lib/cancel-requests';

// LINE Messaging API webhook：關鍵字自動回覆＋客人關鍵字取消申請。
// 店主 2026-12-15 定案：客人不能直接取消，傳「取消訂單」只建立取消申請，
// 店家在 POS 同意後才取消；正式入口是 LIFF 內聊天窗口，這裡是同規則的備援。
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

// ---- 客人關鍵字取消申請 ----
// 只認「取消訂單」（不認單獨「取消」，避免誤觸）；建立取消申請等店家在 POS
// 同意，不直接取消（舊版直接取消已停用，避免繞過店家同意）。可申請範圍、
// 防重複、已付款擋下等規則與 LIFF 聊天共用 lib/cancel-requests。
// Reply API 回覆不扣推播額度；申請與訊息同步寫入 pos/cancelRequests、
// pos/chatMessages，POS 端與 LIFF 服務頁都看得到。

async function cancelKeywordReply(userId: string, text: string): Promise<ReplyMessage[]> {
  try {
    const result = await createCancelRequest({
      userId,
      message: text,
      source: 'line-keyword',
    });
    const orderFields = result.order
      ? {
          orderId: result.order.key,
          orderNo: String(result.order.orderNo ?? ''),
          pickupNo: String(result.order.pickupNo || result.order.orderNo || ''),
        }
      : {};
    // 寫入聊天紀錄讓 POS／LIFF 服務頁看得到（失敗不擋 Reply 回覆）。
    try {
      await appendChatMessage({
        userId, sender: 'customer', text, source: 'line-keyword',
        ...orderFields,
        ...(result.request ? { cancelRequestId: result.request.id } : {}),
      });
      await appendChatMessage({
        userId, sender: 'system', text: result.replyText, source: 'line-keyword',
        ...orderFields,
        ...(result.request ? { cancelRequestId: result.request.id } : {}),
      });
    } catch (error) {
      console.error('[line-webhook] 寫入聊天紀錄失敗', error);
    }
    const suffix = result.outcome === 'created' || result.outcome === 'duplicate'
      ? `\n\n查看申請狀態：${getLiffV2Url({ tab: 'service' })}`
      : '';
    return [{ type: 'text', text: `${result.replyText}${suffix}`, quickReply: quickReply() }];
  } catch (error) {
    console.error('[line-webhook] 關鍵字取消申請失敗', error);
    return [{ type: 'text', text: '不好意思，現在查不到你的訂單，請稍後再傳一次「取消訂單」，或直接聯絡店家。', quickReply: quickReply() }];
  }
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
  // 舊版「確認取消」postback（舊小卡／舊訊息）不再直接取消，
  // 改為建立取消申請等店家同意，避免繞過店家確認。
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId) || !orderNo) {
    return [{ type: 'text', text: '找不到這筆訂單，請重新傳一次「取消訂單」確認。', quickReply: quickReply() }];
  }
  try {
    const result = await createCancelRequest({
      userId,
      message: '取消訂單',
      source: 'line-keyword',
      orderId,
      orderNo,
    });
    const suffix = result.outcome === 'created' || result.outcome === 'duplicate'
      ? `\n\n查看申請狀態：${getLiffV2Url({ tab: 'service' })}`
      : '';
    return [{ type: 'text', text: `${result.replyText}${suffix}`, quickReply: quickReply() }];
  } catch (error) {
    console.error('[line-webhook] 舊版確認取消改申請失敗', error);
    return [{ type: 'text', text: '不好意思，取消申請沒有送出，請稍後再傳一次「取消訂單」，或直接聯絡店家。', quickReply: quickReply() }];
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
      await replyMessages(event.replyToken, await cancelKeywordReply(userId, text));
      continue;
    }
    const reply = await keywordReply(text);
    if (reply) await replyText(event.replyToken, reply);
  }

  return NextResponse.json({ ok: true });
}
