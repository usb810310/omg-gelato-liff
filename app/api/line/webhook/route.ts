import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getShopStatus, type BusinessHours } from '@/lib/business-hours';
import { firebaseClaim, firebaseGet, firebasePost } from '@/lib/firebase-server';
import { getLiffV2Url } from '@/lib/linepay';

// LINE Messaging API webhook：關鍵字自動回覆＋取消關鍵字寫入 POS 提醒。
// 店主 2026-12-15 定案：取消申請只在 LIFF 指定訂單卡內，店家在 POS 同意後才取消。
// 客人在 LINE 傳含取消關鍵字（預設「取消訂單」/「取消」）時，只把訊息寫入
// RTDB pos/lineKeywordMessages 供 POS 跳提醒：不直接取消訂單、不推播（不佔額度）、
// 也不自動回覆客人，留給店家人工處理。
// 提醒畫面文字與觸發關鍵字可設定：pos/settings/lineKeywordAlert 的
// title / body / keywords，未設定時用下方預設（取消）。
// 其他關鍵字用 Reply API 回覆（不佔每月推播額度）；非關鍵字訊息不回覆，避免干擾客服對話。
// 需要 env：LINE_CHANNEL_SECRET（Messaging API channel 的 Channel secret，驗簽用）、
// LINE_CHANNEL_ACCESS_TOKEN（既有，Reply API 用）。
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SHOP_ADDRESS = '宜蘭縣羅東鎮大新里和平路 79 號';

type LineEvent = {
  type?: string;
  replyToken?: string;
  webhookEventId?: string;
  timestamp?: number;
  source?: { type?: string; userId?: string };
  message?: { id?: string; type?: string; text?: string };
  postback?: { data?: string };
};

// POS 提醒設定（pos/settings/lineKeywordAlert）：keywords 可為陣列、
// 逗號/頓號/換行分隔字串，或 RTDB 物件（{ "取消": true }）。
// title/body 支援 {keyword}、{text}、{lineUserId} 佔位符。
type LineKeywordAlertSettings = {
  title?: unknown;
  body?: unknown;
  keywords?: unknown;
};

const DEFAULT_ALERT_KEYWORDS = ['取消訂單', '取消'];
const DEFAULT_ALERT_TITLE = '客人傳來取消訊息';
const DEFAULT_ALERT_BODY = '客人於 LINE 傳送「{keyword}」：{text}';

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
  const labels = ['今日口味', '營業時間', '點餐', '點數', '地址'];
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

function parseAlertKeywords(raw: unknown): string[] {
  let values: unknown[] = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === 'string') {
    values = raw.split(/[,，、\s]+/);
  } else if (raw && typeof raw === 'object') {
    // { "0": "取消訂單", "1": "取消" }（RTDB 陣列形）取 value；
    // { "取消": true } 取 key。
    values = Object.entries(raw as Record<string, unknown>)
      .map(([keyword, enabled]) => (
        typeof enabled === 'string' && enabled.trim() ? enabled : enabled === true ? keyword : ''
      ));
  }
  const keywords = [...new Set(
    values
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter(Boolean),
  )];
  // 長關鍵字優先比對：「取消訂單」要先於「取消」命中。
  keywords.sort((a, b) => b.length - a.length);
  return keywords.length ? keywords : [...DEFAULT_ALERT_KEYWORDS];
}

function alertText(template: unknown, fallback: string, vars: Record<string, string>) {
  const text = typeof template === 'string' && template.trim() ? template.trim() : fallback;
  return text.replace(/\{(keyword|text|lineUserId)\}/g, (_, key: string) => vars[key] ?? '');
}

async function loadAlertSettings() {
  try {
    const settings = await firebaseGet<LineKeywordAlertSettings | null>(
      'pos/settings/lineKeywordAlert',
    );
    return {
      title: settings?.title,
      body: settings?.body,
      keywords: parseAlertKeywords(settings?.keywords),
    };
  } catch (error) {
    console.error('[line-webhook] 讀取 pos/settings/lineKeywordAlert 失敗，用預設取消關鍵字', error);
    return { title: undefined, body: undefined, keywords: [...DEFAULT_ALERT_KEYWORDS] };
  }
}

// 含提醒關鍵字就寫入 pos/lineKeywordMessages（未讀），不取消訂單、不推播。
// 回傳是否命中；命中時呼叫端不再走其他關鍵字回覆。
async function recordKeywordMessage(
  event: LineEvent,
  text: string,
  settings: Awaited<ReturnType<typeof loadAlertSettings>>,
): Promise<boolean> {
  const keyword = settings.keywords.find((candidate) => text.includes(candidate));
  if (!keyword) return false;

  const lineUserId = event.source?.userId || '';
  const timestamp = typeof event.timestamp === 'number' && event.timestamp > 0
    ? event.timestamp
    : Date.now();
  const createdAt = new Date(timestamp).toISOString();
  const vars = { keyword, text, lineUserId };
  const record = {
    lineUserId,
    text: text.slice(0, 1000),
    message: text.slice(0, 1000),
    keyword,
    matchedKeyword: keyword,
    title: alertText(settings.title, DEFAULT_ALERT_TITLE, vars),
    body: alertText(settings.body, DEFAULT_ALERT_BODY, vars),
    createdAt,
    timestamp,
    time: createdAt,
    unread: true,
    read: false,
    status: 'unread',
    source: 'line-webhook',
    ...(event.message?.id ? { lineMessageId: event.message.id } : {}),
  };

  try {
    // 用 webhookEventId 當固定鍵並 claim，LINE 重送同一事件不會重複寫入、
    // 也不會把 POS 已讀的提醒洗回未讀；沒有事件 id 才用 push。
    const eventKey = event.webhookEventId?.replace(/[^A-Za-z0-9_-]/g, '_');
    if (eventKey) {
      await firebaseClaim(`pos/lineKeywordMessages/${eventKey}`, record);
    } else {
      await firebasePost('pos/lineKeywordMessages', record);
    }
  } catch (error) {
    // 寫入失敗只記 log 並回 200，避免 LINE 反覆重送整批事件。
    console.error('[line-webhook] 寫入 pos/lineKeywordMessages 失敗', error);
  }
  return true;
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
  // 提醒設定整批只讀一次；沒有文字訊息就不讀。
  const hasTextMessage = events.some(
    (event) => event.type === 'message' && event.message?.type === 'text',
  );
  const alertSettings = hasTextMessage ? await loadAlertSettings() : null;

  for (const event of events) {
    if (event.type !== 'message' || event.message?.type !== 'text') continue;
    const text = (event.message.text || '').trim();
    if (!text) continue;
    // 取消（提醒）關鍵字優先：寫入 POS 提醒後不自動回覆、不推播、不取消訂單。
    // 寫入不需要 replyToken；其他關鍵字回覆才需要。
    if (alertSettings && await recordKeywordMessage(event, text, alertSettings)) continue;
    if (!event.replyToken) continue;
    const reply = await keywordReply(text);
    if (reply) await replyText(event.replyToken, reply);
  }

  return NextResponse.json({ ok: true });
}
