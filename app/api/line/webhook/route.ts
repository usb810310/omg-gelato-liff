import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getShopStatus, TOMORROW_FRESH_NOTE, type Announcement, type BusinessHours } from '@/lib/business-hours';
import { firebaseClaim, firebaseGet, firebasePost } from '@/lib/firebase-server';
import { getLiffV2Url } from '@/lib/linepay';
import { createCancelRequest, findOwnOrders, listOwnCancelRequests } from '@/lib/cancel-requests';
import { getPaymentDisplayStatus } from '@/lib/order-status';

// LINE Messaging API webhook：關鍵字自動回覆＋取消自動申請。
// 店主 2026-12-15 定案：客人不能直接取消。客人在 LINE 傳「取消訂單」/「取消」
// 時，系統依 lineUserId 自動找最近一筆未付款、還沒可取餐的訂單（含自動接單
// accepted/preparing，ready 後不可），建立 pos/cancelRequests 申請（防重複），
// POS 跳提醒由店家同意/拒絕；Reply 回覆已通知店家，請傳「取消結果」查詢。
// 傳「取消結果」→ Reply Flex 卡片顯示最新一筆申請狀態。取消相關回覆
// 2026-12-16 改專業 Flex 卡片（品牌色、狀態步驟、查詢按鈕），仍走 Reply。
// 全程 Reply API，不發 Push、不佔每月推播額度；取消不再另外寫
// pos/lineKeywordMessages，避免 POS 同一件事跳兩次提醒。
// 取消以外的自訂提醒關鍵字仍寫入 pos/lineKeywordMessages 供 POS 提醒：
// pos/settings/lineKeywordAlert 的 title / body / keywords，未設定時用預設。
// 其他關鍵字用 Reply API 回覆；非關鍵字訊息不回覆，避免干擾客服對話。
// 加入好友（follow 事件）歡迎 Flex 卡（店主 2026-12-19 文案）：Reply API
// 回覆，不扣推播額度。上正式前須關閉 LINE 官方帳號內建「加入好友的
// 歡迎訊息」，否則客人會收到兩次歡迎。
// 自訂關鍵字回覆（pos/settings/keywordReplies，POS 端維護）：內建功能
// 關鍵字全部沒命中才讀、才比對，所以與內建重複（或包含內建字串）的
// 自訂條目永遠不會觸發，內建優先。命中一樣走免費 Reply API。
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
  const labels = ['訂單狀態', '取消結果', '營業時間', '點餐', '點數', '地址'];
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

// 加入好友歡迎卡代入好友顯示名稱（{Nickname}）。查不到就用不帶名字的
// 招呼，絕不因查 profile 失敗而不回歡迎卡。
async function fetchDisplayName(lineUserId: string): Promise<string> {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token || !lineUserId) return '';
  try {
    const response = await fetch(
      `https://api.line.me/v2/bot/profile/${encodeURIComponent(lineUserId)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!response.ok) return '';
    const profile = await response.json().catch(() => ({}));
    return typeof profile?.displayName === 'string'
      ? profile.displayName.trim().slice(0, 50)
      : '';
  } catch {
    return '';
  }
}

async function flavorsText() {
  try {
    const [data, hours, announcements] = await Promise.all([
      firebaseGet<Record<string, TodayFlavor> | null>('todayFlavors'),
      firebaseGet<BusinessHours | null>('businessHours').catch(() => null),
      firebaseGet<Record<string, Announcement> | null>('announcements').catch(() => null),
    ]);
    const status = getShopStatus(hours, new Date(), announcements);
    const flavors = Object.values(data || {})
      .filter((flavor) => flavor?.name)
      .sort((a, b) => (a.sortOrder ?? 999) - (b.sortOrder ?? 999));
    if (!flavors.length) {
      return status.canOrder
        ? '今日口味還沒上架，請稍後再問一次，或直接點餐看看。'
        : `今日口味還沒上架。\n${status.label}，目前無法線上訂購。`;
    }
    const lines = flavors.map((flavor) => `・${flavor.name}${flavor.soldOut ? '（售完）' : ''}`);
    // 店休/公休/暫停/打烊時不寫「就可以線上訂購」，改照狀態說明；
    // 預訂邏輯見 lib/business-hours.ts。
    const ending = status.canOrderToday
      ? '想吃哪一味？點下方「點餐」就可以線上訂購今日取餐。'
      : status.canOrderTomorrow
        ? '今日已打烊，可點下方「點餐」預訂明日取餐。'
        : status.kind === 'before-open'
          ? `${status.label}。今日口味製作中，開店後開放訂購。`
          : status.kind === 'after-close' || status.kind === 'special-closed' || status.kind === 'regular-closed'
            ? `${status.label}。${TOMORROW_FRESH_NOTE}。`
            : `${status.label}，目前無法線上訂購。`;
    return `今日口味：\n${lines.join('\n')}\n\n${ending}`;
  } catch (error) {
    console.error('[line-webhook] 讀取 todayFlavors 失敗', error);
    return '不好意思，現在查不到今日口味，請稍後再試，或直接到店看看。';
  }
}

// 「營業時間／幾點」回覆照統一文案表（2026-12-17）：標題＋說明一行＋
// 主按鈕語意。文案由 lib/business-hours.ts getShopStatus 的
// label/detail/ctaLabel 決定（與 LIFF 同一張表），這裡只組字：
// 可點餐的狀態把主按鈕翻成「點下方「點餐」…」一句（quick reply 既有
// 機制不動）；「查看營業時間／查看下次營業時間」在文字回覆裡已由說明行
// 本身達成，不再加一句會自我循環的按鈕句。時間與店休事由各只出現一次。
// 注意：webhook 走正式站，這支改完要合併到正式站才生效，Preview 不生效。
function businessHoursCtaLine(ctaLabel: string) {
  if (ctaLabel === '去點餐') return '點下方「點餐」開始點餐。';
  if (ctaLabel === '預訂今日取餐') return '點下方「點餐」預訂今日取餐。';
  if (ctaLabel === '預訂明日取餐') return '點下方「點餐」預訂明日取餐。';
  return '';
}

async function businessHoursText() {
  try {
    const [hours, announcements] = await Promise.all([
      firebaseGet<BusinessHours | null>('businessHours'),
      firebaseGet<Record<string, Announcement> | null>('announcements').catch(() => null),
    ]);
    const status = getShopStatus(hours, new Date(), announcements);
    const ctaLine = businessHoursCtaLine(status.ctaLabel);
    return `${status.label}\n${status.detail}\n\n${ctaLine ? `${ctaLine}\n` : ''}門市：${SHOP_ADDRESS}`;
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

// ── 取消訂單 Flex 卡片（店主 2026-12-16：要專業設計感）────────────
// 與 LIFF 五分頁同一套品牌色：深綠 #173F35、紙色 #FAF6EF、陶土橘 #B36A3C。
// 卡片是發出當下的快照、不會自動更新，所以卡上明寫提醒，客人點
// 取消結果卡為瘦身版（無訂單內容、無按鈕），傳「取消結果」拿最新狀態。
// 全程 Reply API，不佔推播額度；申請邏輯不變，店家在 POS 同意才取消。
type CancelCardInput = {
  eyebrow: string;
  title: string;
  statusLabel: string;
  statusTone: 'pending' | 'approved' | 'rejected' | 'neutral';
  description: string;
  pickupNo?: string;
  orderNo?: string;
  items?: Array<{ name?: string; qty?: number; flavorDisplay?: string }>;
  total?: number | string;
  step?: 1 | 2 | 3;
  note?: string;
  // 瘦身版（店主 2026-12-18）：不顯示訂單內容區塊、沒有 footer 按鈕，
  // 只留深綠頭、狀態膠囊、取餐號、說明、進度條、訂單編號。
  slim?: boolean;
  primary?: { label: string; action: Record<string, unknown> };
  secondary?: { label: string; action: Record<string, unknown> };
};

const STATUS_TONES = {
  pending: { bg: '#F7ECDF', fg: '#8F4F27' },
  approved: { bg: '#E3EFE7', fg: '#1E5B43' },
  rejected: { bg: '#F6E3DC', fg: '#9A3B26' },
  neutral: { bg: '#EFE9E1', fg: '#6B5D4F' },
} as const;

function messageAction(label: string, text: string) {
  return { type: 'message', label, text };
}

function stepRow(step: 1 | 2 | 3) {
  const labels = ['申請送出', '店家確認', '結果查詢'];
  const contents: Record<string, unknown>[] = [];
  labels.forEach((label, index) => {
    const done = index + 1 < step;
    const current = index + 1 === step;
    if (index > 0) {
      contents.push({
        type: 'box', layout: 'vertical', flex: 1, justifyContent: 'center',
        contents: [{ type: 'separator', color: done || current ? '#B36A3C' : '#E3D9CC' }],
      });
    }
    contents.push({
      type: 'box', layout: 'vertical', flex: 0, alignItems: 'center', spacing: 'xs',
      contents: [
        {
          type: 'box', layout: 'vertical', width: '26px', height: '26px',
          cornerRadius: '13px', justifyContent: 'center', alignItems: 'center',
          backgroundColor: done || current ? '#173F35' : '#EFE9E1',
          contents: [{
            type: 'text', text: done ? '✓' : String(index + 1), size: 'xs',
            weight: 'bold', align: 'center',
            color: done || current ? '#FFFFFF' : '#8A7F73',
          }],
        },
        {
          type: 'text', text: label, size: 'xxs', align: 'center', wrap: false,
          weight: current ? 'bold' : 'regular',
          color: current ? '#173F35' : '#8A7F73',
        },
      ],
    });
  });
  return { type: 'box', layout: 'horizontal', margin: 'lg', contents };
}

function cancelFlexCard(input: CancelCardInput): ReplyMessage {
  const tone = STATUS_TONES[input.statusTone];
  const itemRows: Record<string, unknown>[] = [];
  (input.items || []).slice(0, 4).forEach((item) => {
    const qty = Number(item.qty || 1);
    itemRows.push({
      type: 'box', layout: 'horizontal', margin: 'sm', contents: [
        { type: 'text', text: `${item.name || '商品'}${qty > 1 ? ` × ${qty}` : ''}`, size: 'sm', color: '#181512', wrap: true, flex: 5 },
        ...(item.flavorDisplay
          ? [{ type: 'text', text: String(item.flavorDisplay).split(/\s*\+\s*/).join('＋'), size: 'xs', color: '#8A7F73', align: 'end', wrap: true, flex: 4 }]
          : []),
      ],
    });
  });
  const total = Number(input.total);
  const hasTotal = Number.isFinite(total) && total > 0;
  return {
    type: 'flex',
    altText: `${input.title}｜${input.statusLabel}${input.pickupNo ? `，取餐號 ${input.pickupNo}` : ''}`,
    quickReply: quickReply(),
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '0px', spacing: 'none',
        backgroundColor: '#FAF6EF',
        contents: [
          {
            type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'none',
            backgroundColor: '#173F35',
            contents: [
              { type: 'text', text: 'OMG! ON MY GELATO', size: 'xxs', weight: 'bold', color: '#C9A227', wrap: false },
              { type: 'text', text: input.eyebrow, size: 'xs', color: '#BFD3C9', margin: 'md', wrap: false },
              { type: 'text', text: input.title, size: 'xl', weight: 'bold', color: '#FFFFFF', wrap: true, margin: 'xs' },
            ],
          },
          {
            type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'none',
            contents: [
              {
                type: 'box', layout: 'horizontal', alignItems: 'center', contents: [
                  {
                    type: 'box', layout: 'vertical', flex: 0, paddingAll: '6px',
                    backgroundColor: tone.bg, cornerRadius: '999px',
                    contents: [{ type: 'text', text: `● ${input.statusLabel}`, size: 'xs', weight: 'bold', color: tone.fg, wrap: false }],
                  },
                  ...(input.pickupNo
                    ? [{
                        type: 'box', layout: 'vertical', flex: 1, contents: [
                          { type: 'text', text: '取餐號', size: 'xxs', color: '#8A7F73', align: 'end', wrap: false },
                          { type: 'text', text: input.pickupNo, size: 'xl', weight: 'bold', color: '#B36A3C', align: 'end', wrap: false },
                        ],
                      }]
                    : []),
                ],
              },
              { type: 'text', text: input.description, size: 'sm', color: '#4A4238', wrap: true, margin: 'md', lineSpacing: '4px' },
              ...(!input.slim && (itemRows.length || hasTotal)
                ? [{
                    type: 'box', layout: 'vertical', margin: 'lg', paddingAll: '12px',
                    backgroundColor: '#FFFFFF', cornerRadius: '12px',
                    contents: [
                      { type: 'text', text: '訂單內容', size: 'xxs', weight: 'bold', color: '#8A7F73', wrap: false },
                      ...itemRows,
                      ...(hasTotal
                        ? [
                            { type: 'separator', margin: 'md', color: '#ECE5DC' },
                            {
                              type: 'box', layout: 'horizontal', margin: 'md', contents: [
                                { type: 'text', text: '合計', size: 'sm', color: '#8A7F73', flex: 1 },
                                { type: 'text', text: `$${total.toFixed(0)}`, size: 'md', weight: 'bold', color: '#181512', align: 'end', flex: 1 },
                              ],
                            },
                          ]
                        : []),
                    ],
                  }]
                : []),
              ...(input.step ? [stepRow(input.step)] : []),
              ...(input.orderNo
                ? [{ type: 'text', text: `訂單編號 ${input.orderNo}`, size: 'xxs', color: '#A79B8C', margin: 'lg', wrap: false }]
                : []),
              {
                type: 'text',
                text: input.note || (input.slim
                  ? '這張卡片是發出當下的狀態，不會自動更新。'
                  : '這張卡片是發出當下的狀態，不會自動更新；點下方按鈕查詢最新結果。'),
                size: 'xxs', color: '#A79B8C', wrap: true, margin: 'sm', lineSpacing: '3px',
              },
            ],
          },
        ],
      },
      ...(input.slim || !input.primary
        ? {}
        : {
            footer: {
              type: 'box', layout: 'vertical', paddingAll: '12px', spacing: 'sm',
              backgroundColor: '#FAF6EF',
              contents: [
                { type: 'button', style: 'primary', height: 'md', color: '#173F35', action: input.primary.action },
                ...(input.secondary
                  ? [{ type: 'button', style: 'secondary', height: 'md', action: input.secondary.action }]
                  : []),
              ],
            },
          }),
    },
  };
}

// 卡片按鈕一律關鍵字（message action）：點了送出關鍵字、走免費 Reply，
// 不用 uri 開頁（店主 2026-12-18 定案）。「訂單狀態」由下方關鍵字處理回卡。
function viewOrderButton() {
  return { label: '查詢訂單狀態', action: messageAction('查詢訂單狀態', '訂單狀態') };
}
function orderButton() {
  return { label: '線上點餐', action: messageAction('線上點餐', '點餐') };
}
function pointsButton() {
  return { label: '會員點數', action: messageAction('會員點數', '點數') };
}
function resultButton() {
  return { label: '查詢取消結果', action: messageAction('查詢取消結果', '取消結果') };
}

// 加入好友歡迎 Flex 卡：深綠標頭＋奶油底（與取消/訂單卡同套），文案照
// 店主 2026-12-19 原稿，{Nickname} 代入好友顯示名稱。按鈕排版照店主
// 2026-12-19 指示：「會員使用說明」獨立一列，下方「查看口味」「線上預訂」
// 兩顆並排；後兩顆是關鍵字（message action），點了走免費 Reply；
// 「會員使用說明」是店主提議的例外，用 uri action 開 LIFF 說明頁深連結
// （getLiffV2Url 既有寫法：正式站走公開 LIFF 連結、endpoint /liff-v2，
// Preview 直連 Preview /liff-v2），不送訊息、不扣推播額度。
function welcomeFlexCard(nickname: string): ReplyMessage {
  const greeting = nickname ? `Hello, ${nickname} 🤩` : 'Hello 🤩';
  const paragraph = (text: string, margin: string) => ({
    type: 'text', text, size: 'sm', color: '#4A4238', wrap: true, margin, lineSpacing: '4px',
  });
  return {
    type: 'flex',
    altText: `${greeting} 感謝您加入好友，現在支援線上預訂自取囉！`,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '0px', spacing: 'none',
        backgroundColor: '#FAF6EF',
        contents: [
          {
            type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'none',
            backgroundColor: '#173F35',
            contents: [
              { type: 'text', text: 'OMG! ON MY GELATO', size: 'xxs', weight: 'bold', color: '#C9A227', wrap: false },
              { type: 'text', text: greeting, size: 'xl', weight: 'bold', color: '#FFFFFF', wrap: true, margin: 'md' },
              { type: 'text', text: '感謝您加入好友 ❤️', size: 'md', weight: 'bold', color: '#BFD3C9', wrap: true, margin: 'sm' },
            ],
          },
          {
            type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'none',
            contents: [
              paragraph('現在支援線上預訂自取囉！', 'none'),
              paragraph('直接點選畫面最下方選單，就能查看今日口味並完成下單，時間到再來店取餐即可 🍨', 'md'),
              paragraph('若有其他需求，歡迎點選左下角鍵盤圖示傳訊與我們聯絡：', 'lg'),
              paragraph('・以服務現場顧客為主，有空檔時會儘快回覆您，造成不便敬請見諒 🙏', 'sm'),
            ],
          },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '12px', spacing: 'sm',
        backgroundColor: '#FAF6EF',
        contents: [
          { type: 'button', style: 'secondary', height: 'md', action: { type: 'uri', label: '會員使用說明', uri: getLiffV2Url({ tab: 'member', notice: '1' }) } },
          {
            type: 'box', layout: 'horizontal', spacing: 'sm',
            contents: [
              { type: 'button', style: 'primary', height: 'md', flex: 1, color: '#173F35', action: messageAction('查看口味', '今日口味') },
              { type: 'button', style: 'primary', height: 'md', flex: 1, color: '#D96F3D', action: messageAction('線上預訂', '點餐') },
            ],
          },
        ],
      },
    },
  };
}

// LINE 傳「取消訂單」/「取消」：自動找最近一筆未付款、未可取餐訂單建申請，
// POS 跳提醒等店家同意/拒絕；Reply Flex 卡片告知客人，不推播。防重複在
// createCancelRequest 內（同一訂單已有 pending 申請就回 duplicate）。
async function cancelKeywordCard(lineUserId: string, text: string): Promise<ReplyMessage> {
  const notFound = () => cancelFlexCard({
    eyebrow: '取消訂單申請',
    title: '找不到可取消的訂單',
    statusLabel: '無可申請訂單',
    statusTone: 'neutral',
    description: '關鍵字只配對今天尚未付款、還沒可取餐的訂單。剛下單的話請稍等幾秒再試；已付款請到 LIFF「服務」頁點該筆訂單卡申請取消，店家同意後會退款；已可取餐請直接聯絡店家。',
    step: 1,
    primary: viewOrderButton(),
    secondary: orderButton(),
  });
  if (!lineUserId) return notFound();
  try {
    const result = await createCancelRequest({
      userId: lineUserId,
      message: text.slice(0, 500),
      source: 'line-keyword',
    });
    const pickupNo = String(result.request?.pickupNo || result.order?.pickupNo || result.order?.orderNo || '');
    const orderNo = String(result.request?.orderNo || result.order?.orderNo || '');
    const items = result.request?.items || result.order?.items;
    const total = result.request?.orderTotal ?? result.order?.total;
    if (result.outcome === 'created' || result.outcome === 'duplicate') {
      return cancelFlexCard({
        eyebrow: '取消訂單申請',
        title: result.outcome === 'created' ? '申請已送出' : '申請已在處理中',
        statusLabel: '待店家確認',
        statusTone: 'pending',
        description: result.outcome === 'created'
          ? '已通知店家。店家確認前，訂單還沒有取消，請先不要重複申請。'
          : '這筆訂單已經送出取消申請，正在等店家確認，不用重複申請。',
        pickupNo, orderNo,
        step: 2,
        slim: true,
      });
    }
    if (result.outcome === 'not_found') return notFound();
    const blocked: Record<string, { title: string; label: string; tone: CancelCardInput['statusTone'] }> = {
      paid: { title: '已付款，請到訂單卡申請', label: '已付款', tone: 'rejected' },
      processing: { title: '付款處理中，尚未建立申請', label: '付款處理中', tone: 'pending' },
      accepted: { title: '已可取餐，無法申請取消', label: '已可取餐', tone: 'rejected' },
      already_cancelled: { title: '這筆訂單已取消', label: '已取消', tone: 'approved' },
    };
    const info = blocked[result.outcome] || blocked.accepted;
    return cancelFlexCard({
      eyebrow: '取消訂單申請',
      title: info.title,
      statusLabel: info.label,
      statusTone: info.tone,
      // 說明直接用後端判定文案（含原因與下一步），卡片與實際狀態一致：
      // 付款處理中會明說尚未建立申請、店家不會收到、狀態確定後如何再申請。
      description: result.replyText,
      pickupNo, orderNo, items, total,
      step: 1,
      primary: viewOrderButton(),
      secondary: result.outcome === 'processing'
        ? { label: '付款確定後再申請', action: messageAction('付款確定後再申請', '取消訂單') }
        : resultButton(),
    });
  } catch (error) {
    console.error('[line-webhook] 建立取消申請失敗', error);
    return cancelFlexCard({
      eyebrow: '取消訂單申請',
      title: '申請暫時送不出去',
      statusLabel: '請稍後再試',
      statusTone: 'neutral',
      description: '不好意思，系統暫時無法送出申請。請稍後再試一次，或直接聯絡店家。',
      step: 1,
      primary: { label: '再試一次', action: messageAction('再試一次', '取消訂單') },
      secondary: viewOrderButton(),
    });
  }
}

// LINE 傳「取消結果」：Reply Flex 卡片顯示最新一筆取消申請狀態，不推播。
async function cancelResultCard(lineUserId: string): Promise<ReplyMessage> {
  const none = () => cancelFlexCard({
    eyebrow: '取消申請結果',
    title: '目前沒有申請紀錄',
    statusLabel: '無申請紀錄',
    statusTone: 'neutral',
    description: '需要取消今天的訂單，請傳「取消訂單」，系統會幫你通知店家確認。',
    step: 1,
    slim: true,
  });
  if (!lineUserId) return none();
  try {
    const [latest] = await listOwnCancelRequests(lineUserId, 1);
    if (!latest) return none();
    const base = {
      eyebrow: '取消申請結果',
      pickupNo: String(latest.pickupNo || latest.orderNo || ''),
      orderNo: String(latest.orderNo || ''),
      slim: true,
    };
    const note = latest.decisionNote ? `店家備註：${latest.decisionNote}` : undefined;
    if (latest.status === 'approved') {
      return cancelFlexCard({
        ...base, title: '店家已同意取消', statusLabel: '已取消', statusTone: 'approved',
        description: '這筆訂單已取消完成。謝謝你告訴我們，期待下次再為你挖一球。',
        step: 3, note,
      });
    }
    if (latest.status === 'rejected') {
      return cancelFlexCard({
        ...base, title: '店家未同意取消', statusLabel: '訂單保留', statusTone: 'rejected',
        description: '這筆訂單會照常保留，請依取餐號到店取餐。需要協助請直接聯絡店家。',
        step: 3, note,
      });
    }
    return cancelFlexCard({
      ...base, title: '等待店家確認', statusLabel: '待店家確認', statusTone: 'pending',
      description: '申請已送到店家，訂單還沒有取消。店家確認後，傳「取消結果」查詢最新結果。',
      step: 2, note,
    });
  } catch (error) {
    console.error('[line-webhook] 查詢取消申請結果失敗', error);
    return cancelFlexCard({
      eyebrow: '取消申請結果',
      title: '暫時查不到結果',
      statusLabel: '請稍後再試',
      statusTone: 'neutral',
      description: '不好意思，現在查不到取消申請結果。請稍後再傳「取消結果」查詢。',
      step: 2,
      slim: true,
    });
  }
}

const ORDER_STATUS_LABELS: Record<string, string> = {
  '': '等待店家接單', waiting: '等待店家接單', pending: '等待店家接單',
  waiting_accept: '等待店家接單', accepted: '已接單', preparing: '製作中',
  ready: '可取餐', completed: '已完成', cancelled: '已取消',
  rejected: '已拒單', voided: '已作廢',
};

// LINE 傳「訂單狀態」：Reply 同風格 Flex 卡顯示最近一筆訂單最新狀態，
// 免費 Reply、不推播。卡片按鈕同樣是關鍵字。
async function orderStatusCard(lineUserId: string): Promise<ReplyMessage> {
  const none = () => cancelFlexCard({
    eyebrow: '訂單狀態',
    title: '目前沒有訂單',
    statusLabel: '無訂單紀錄',
    statusTone: 'neutral',
    description: '這個 LINE 帳號還沒有訂單紀錄。想來一球，點下方「線上點餐」。',
    primary: orderButton(),
    secondary: pointsButton(),
  });
  if (!lineUserId) return none();
  try {
    const [latest] = await findOwnOrders(lineUserId);
    if (!latest) return none();
    const statusLabel = ORDER_STATUS_LABELS[String(latest.status || '').trim()] || String(latest.status || '處理中');
    const paymentLabel = getPaymentDisplayStatus(latest);
    const pickupWhen = [latest.pickupDate, latest.pickupTime === 'immediate' ? '立即取餐' : latest.pickupTime]
      .filter(Boolean).join(' ');
    const tone = statusLabel === '可取餐' || statusLabel === '已完成' ? 'approved'
      : statusLabel === '已取消' || statusLabel === '已拒單' || statusLabel === '已作廢' ? 'rejected'
      : 'pending';
    return cancelFlexCard({
      eyebrow: '訂單狀態',
      title: statusLabel,
      statusLabel,
      statusTone: tone,
      description: [
        pickupWhen ? `取餐時間：${pickupWhen}` : '',
        `付款狀態：${paymentLabel}`,
      ].filter(Boolean).join('\n'),
      pickupNo: String(latest.pickupNo || latest.orderNo || ''),
      orderNo: String(latest.orderNo || ''),
      items: latest.items,
      total: latest.total,
      primary: { label: '再查一次', action: messageAction('再查一次', '訂單狀態') },
      secondary: resultButton(),
    });
  } catch (error) {
    console.error('[line-webhook] 查詢訂單狀態失敗', error);
    return cancelFlexCard({
      eyebrow: '訂單狀態',
      title: '暫時查不到訂單',
      statusLabel: '請稍後再試',
      statusTone: 'neutral',
      description: '不好意思，現在查不到訂單狀態。請稍後再點一次查詢。',
      primary: { label: '再查一次', action: messageAction('再查一次', '訂單狀態') },
      secondary: pointsButton(),
    });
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

// 自訂關鍵字回覆（POS 端寫入 pos/settings/keywordReplies）：陣列或 RTDB
// 物件（{ id: {…} } / { "0": {…} }）皆可，欄位 id/keyword/reply/
// enabled/sortOrder。只在內建關鍵字全部沒命中時才讀（呼叫端保證），
// 所以自訂條目若與內建重複、或關鍵字包含內建字串（如「點數查詢」含
// 「點數」），永遠輪不到、內建優先。讀取失敗只記 log 回 null，不影響
// 內建回覆與其他訊息（非關鍵字仍不回覆）。
// 比對規則：與內建一致用「包含」，客人打「請問有停車嗎」也能命中
// 「停車」；但單字關鍵字（如「冰」）包含比對幾乎句句誤觸，改要求
// 整則訊息精確等於該字才觸發。依 sortOrder 由小到大、同序保持原
// 順序，第一筆命中就回覆；enabled 明確為 false/0/'false' 才停用
// （欄位缺漏視為啟用，容忍 POS 舊資料）。
type CustomKeywordReply = {
  keyword: string;
  reply: string;
  sortOrder: number;
  index: number;
};

function parseCustomKeywordReplies(raw: unknown): CustomKeywordReply[] {
  const entries: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.values(raw as Record<string, unknown>)
      : [];
  const parsed: CustomKeywordReply[] = [];
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    const item = entry as Record<string, unknown>;
    if (item.enabled === false || item.enabled === 0 || item.enabled === 'false') return;
    const keyword = typeof item.keyword === 'string' ? item.keyword.trim().slice(0, 100) : '';
    const reply = typeof item.reply === 'string' ? item.reply.trim().slice(0, 5000) : '';
    if (!keyword || !reply) return;
    const sortOrder = Number(item.sortOrder);
    parsed.push({
      keyword,
      reply,
      sortOrder: Number.isFinite(sortOrder) ? sortOrder : Number.MAX_SAFE_INTEGER,
      index,
    });
  });
  parsed.sort((a, b) => a.sortOrder - b.sortOrder || a.index - b.index);
  return parsed;
}

async function loadCustomKeywordReplies(): Promise<CustomKeywordReply[]> {
  try {
    const raw = await firebaseGet<unknown>('pos/settings/keywordReplies');
    return parseCustomKeywordReplies(raw);
  } catch (error) {
    console.error('[line-webhook] 讀取 pos/settings/keywordReplies 失敗，略過自訂關鍵字', error);
    return [];
  }
}

function matchCustomKeywordReply(
  text: string,
  replies: CustomKeywordReply[],
): string | null {
  const normalized = text.trim();
  const hit = replies.find(({ keyword }) => (
    keyword.length >= 2 ? normalized.includes(keyword) : normalized === keyword
  ));
  return hit ? hit.reply : null;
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
  // 自訂關鍵字清單整批最多讀一次，而且只在某則訊息內建全沒命中時才讀。
  let customRepliesPromise: Promise<CustomKeywordReply[]> | null = null;

  for (const event of events) {
    // 加入好友：Reply 歡迎 Flex 卡（不扣推播額度）。官方內建歡迎訊息
    // 須關閉，否則客人收到兩次（見檔頭註記）。
    if (event.type === 'follow') {
      if (event.replyToken) {
        const nickname = await fetchDisplayName(event.source?.userId || '');
        await replyMessages(event.replyToken, [welcomeFlexCard(nickname)]);
      }
      continue;
    }
    if (event.type !== 'message' || event.message?.type !== 'text') continue;
    const text = (event.message.text || '').trim();
    if (!text) continue;
    const lineUserId = event.source?.userId || '';
    // 「訂單狀態」：Reply 最近一筆訂單狀態卡（卡片按鈕送出的關鍵字）。
    if (text.includes('訂單狀態') || text.includes('我的訂單')) {
      if (event.replyToken) await replyMessages(event.replyToken, [await orderStatusCard(lineUserId)]);
      continue;
    }
    // 「取消結果」要先於「取消」判斷（前者含後者）：Reply 最新申請狀態。
    if (text.includes('取消結果')) {
      if (event.replyToken) await replyMessages(event.replyToken, [await cancelResultCard(lineUserId)]);
      continue;
    }
    // 「取消訂單」/「取消」：自動建取消申請等 POS 同意/拒絕，Reply 告知客人。
    // 沒有 replyToken 也先建申請（POS 仍會跳提醒），有 token 才回覆。
    if (text.includes('取消訂單') || text.includes('取消')) {
      const card = await cancelKeywordCard(lineUserId, text);
      if (event.replyToken) await replyMessages(event.replyToken, [card]);
      continue;
    }
    // 取消以外的自訂提醒關鍵字：寫入 POS 提醒後不自動回覆、不推播。
    if (alertSettings && await recordKeywordMessage(event, text, alertSettings)) continue;
    if (!event.replyToken) continue;
    // 內建功能關鍵字先比對（今日口味/口味/營業時間/幾點/點餐/訂購/
    // 點數/集點/會員點數/地址/在哪，加上上方訂單狀態/取消系列）；
    // 全部沒命中才讀自訂清單比對，命中用免費 Reply 回覆文字；
    // 都沒命中就不回覆，留給客服人工處理。
    const reply = await keywordReply(text);
    if (reply) {
      await replyText(event.replyToken, reply);
      continue;
    }
    customRepliesPromise ??= loadCustomKeywordReplies();
    const customReply = matchCustomKeywordReply(text, await customRepliesPromise);
    if (customReply) await replyText(event.replyToken, customReply);
  }

  return NextResponse.json({ ok: true });
}
