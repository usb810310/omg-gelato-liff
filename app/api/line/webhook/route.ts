import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getShopStatus, type BusinessHours } from '@/lib/business-hours';
import { firebaseClaim, firebaseGet, firebasePost } from '@/lib/firebase-server';
import { getLiffV2Url } from '@/lib/linepay';
import { createCancelRequest, listOwnCancelRequests } from '@/lib/cancel-requests';

// LINE Messaging API webhook：關鍵字自動回覆＋取消自動申請。
// 店主 2026-12-15 定案：客人不能直接取消。客人在 LINE 傳「取消訂單」/「取消」
// 時，系統依 lineUserId 自動找最近一筆未付款、還沒可取餐的訂單（含自動接單
// accepted/preparing，ready 後不可），建立 pos/cancelRequests 申請（防重複），
// POS 跳提醒由店家同意/拒絕；Reply 回覆已通知店家，請傳「取消結果」查詢。
// 傳「取消結果」→ Reply 最新一筆申請狀態（待店家確認/已同意取消/已拒絕）。
// 全程 Reply API，不發 Push、不佔每月推播額度；取消不再另外寫
// pos/lineKeywordMessages，避免 POS 同一件事跳兩次提醒。
// 取消以外的自訂提醒關鍵字仍寫入 pos/lineKeywordMessages 供 POS 提醒：
// pos/settings/lineKeywordAlert 的 title / body / keywords，未設定時用預設。
// 其他關鍵字用 Reply API 回覆；非關鍵字訊息不回覆，避免干擾客服對話。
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
  const labels = ['今日口味', '營業時間', '點餐', '點數', '地址', '取消結果'];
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

// 取消以外的自訂提醒關鍵字：寫入 pos/lineKeywordMessages（未讀），不推播。
// 「取消訂單」/「取消」/「取消結果」在呼叫端優先處理，不會走到這裡。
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

function pickupSuffix(pickupNo: unknown, orderNo: unknown) {
  const label = String(pickupNo || orderNo || '').trim();
  return label ? `（取餐號 ${label}）` : '';
}

// LINE 傳「取消訂單」/「取消」：自動找最近一筆未付款、未可取餐訂單建申請，
// POS 跳提醒等店家同意/拒絕；Reply 回覆客人，不推播。防重複在
// createCancelRequest 內（同一訂單已有 pending 申請就回 duplicate）。
async function cancelKeywordReply(lineUserId: string, text: string): Promise<string> {
  if (!lineUserId) {
    return '找不到可以申請取消的訂單。\n只有尚未付款、還沒可取餐的訂單可以申請取消；需要協助請直接聯絡店家。';
  }
  try {
    const result = await createCancelRequest({
      userId: lineUserId,
      message: text.slice(0, 500),
      source: 'line-keyword',
    });
    const suffix = pickupSuffix(
      result.request?.pickupNo || result.order?.pickupNo,
      result.request?.orderNo || result.order?.orderNo,
    );
    if (result.outcome === 'created') {
      return `已收到你的取消申請${suffix}，已通知店家，請等店家確認。\n店家確認前訂單還沒有取消；稍後傳「取消結果」就可以查詢結果。`;
    }
    if (result.outcome === 'duplicate') {
      return `這筆訂單${suffix}已經送出取消申請，正在等店家確認，不用重複申請。\n稍後傳「取消結果」就可以查詢結果。`;
    }
    if (result.outcome === 'not_found') {
      return '找不到可以申請取消的訂單。\n只有尚未付款、還沒可取餐的訂單可以申請取消；如果已經可取餐或已付款，請直接聯絡店家。';
    }
    // 已付款／付款處理中／已可取餐／已取消：沿用申請邏輯的說明文字。
    return result.replyText;
  } catch (error) {
    console.error('[line-webhook] 建立取消申請失敗', error);
    return '不好意思，取消申請暫時送不出去，請稍後再傳一次「取消訂單」，或直接聯絡店家。';
  }
}

// LINE 傳「取消結果」：Reply 最新一筆取消申請狀態，不推播。
async function cancelResultReply(lineUserId: string): Promise<string> {
  if (!lineUserId) {
    return '目前沒有取消申請紀錄。\n需要取消訂單，請傳「取消訂單」，系統會幫你通知店家。';
  }
  try {
    const [latest] = await listOwnCancelRequests(lineUserId, 1);
    if (!latest) {
      return '目前沒有取消申請紀錄。\n需要取消訂單，請傳「取消訂單」，系統會幫你通知店家。';
    }
    const suffix = pickupSuffix(latest.pickupNo, latest.orderNo);
    const note = latest.decisionNote ? `\n店家備註：${latest.decisionNote}` : '';
    if (latest.status === 'approved') {
      return `取消申請結果${suffix}：已同意取消，訂單已取消。${note}`;
    }
    if (latest.status === 'rejected') {
      return `取消申請結果${suffix}：店家已拒絕取消，訂單保留。\n需要協助請直接聯絡店家。${note}`;
    }
    return `取消申請結果${suffix}：待店家確認，訂單還沒有取消。\n稍後再傳「取消結果」查詢。`;
  } catch (error) {
    console.error('[line-webhook] 查詢取消申請結果失敗', error);
    return '不好意思，現在查不到取消申請結果，請稍後再傳一次「取消結果」。';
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
    const lineUserId = event.source?.userId || '';
    // 「取消結果」要先於「取消」判斷（前者含後者）：Reply 最新申請狀態。
    if (text.includes('取消結果')) {
      if (event.replyToken) await replyText(event.replyToken, await cancelResultReply(lineUserId));
      continue;
    }
    // 「取消訂單」/「取消」：自動建取消申請等 POS 同意/拒絕，Reply 告知客人。
    // 沒有 replyToken 也先建申請（POS 仍會跳提醒），有 token 才回覆。
    if (text.includes('取消訂單') || text.includes('取消')) {
      const reply = await cancelKeywordReply(lineUserId, text);
      if (event.replyToken) await replyText(event.replyToken, reply);
      continue;
    }
    // 取消以外的自訂提醒關鍵字：寫入 POS 提醒後不自動回覆、不推播。
    if (alertSettings && await recordKeywordMessage(event, text, alertSettings)) continue;
    if (!event.replyToken) continue;
    const reply = await keywordReply(text);
    if (reply) await replyText(event.replyToken, reply);
  }

  return NextResponse.json({ ok: true });
}
