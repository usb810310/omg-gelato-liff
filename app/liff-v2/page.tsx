'use client';

// OMG LIFF v2：五分頁導航（首頁/點數兌換/會員碼/服務/會員中心），接現有後端 API。
// 視覺：店主上傳規範 token（ink #1f2925／forest #173f35／terracotta #d96f3d／paper #f6f5f0／mist #e8ebe5、soft shadow、Inter+Noto Sans TC、mobile-first、safe-area、分類水平導覽、Bottom Sheet、購物車固定底部 CTA、tap target ≥44px、focus ring terracotta）；功能與真資料不變。
// 資料來源：RTDB todayFlavors/businessHours/announcements（公開讀）＋ /api/*（LINE token 驗證）。
// 取餐時間：店休隔天開店前不可預訂今日，連續營業可預訂明天（店主 2026-12-18）。
// 付款：現場付款／LINE Pay 擇一；推播只留下單完成小卡一則。
// 營業狀態文案照 2026-12-17 統一文案表（七狀態），在本檔把 lib 的 label 對照轉換，不改 lib。
// 小卡深連結：?tab=service&orderNo=...（查看訂單）、?tab=qr（會員碼；舊 ?tab=payment 亦相容）、
// ?tab=member&notice=1（會員使用說明，歡迎卡第三顆按鈕與會員中心底部入口共用）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import liff from '@line/liff';
import QRCode from 'qrcode';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getDatabase, onValue, ref } from 'firebase/database';
import { findClosureAnnouncement, getShopStatus, specialDayFor, type Announcement, type BusinessHours } from '@/lib/business-hours';
import { MEMBER_REWARD_OPTIONS } from '@/lib/member-rewards';
import { HALF_OFF_DUO, HALF_OFF_SOLO, OMG_LOGO, PRODUCT_DUO, PRODUCT_SHARE, PRODUCT_SOLO, VOUCHER_FREE_DUO, VOUCHER_FREE_SOLO } from './product-images';

const firebaseConfig = {
  apiKey: 'AIzaSyDvzZKr2x3TGeOFZGisKKXjbYH00DLVhKg',
  authDomain: 'omg-menu-5761a.firebaseapp.com',
  databaseURL: 'https://omg-menu-5761a-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'omg-menu-5761a',
  storageBucket: 'omg-menu-5761a.firebasestorage.app',
  messagingSenderId: '193209930119',
  appId: '1:193209930119:web:d9216165be9ef6c0bcc322',
};

const LIFF_ID = '2011536222-v4OvTSup';
// 舊集點卡轉移時開啟集點卡給店員即時核對章數（防截圖/假卡）。
// 預設綁店主提供的 OMG 官方集點卡分享連結，直達集點卡；
// 日後換卡可用 NEXT_PUBLIC_LINE_REWARD_CARD_URL 覆寫（需重新部署才生效）。
const LINE_REWARD_CARD_URL = process.env.NEXT_PUBLIC_LINE_REWARD_CARD_URL?.trim() || 'https://liff.line.me/1654883656-XqwKRkd4/accounts/585fychj/shopcards/01KT5ZGNS67H7NTGAAG22XV9C4?utm_source=LINE&utm_medium=shopcard&utm_campaign=url_share';
// 已註冊 LINE Login Callback URL 的網域：外部瀏覽器也可自動登入。
// 其他 Preview 網域未註冊，自動登入會被 LINE 回 400，維持訪客瀏覽＋手動按鈕。
const AUTO_LOGIN_ORIGINS = new Set([
  'https://omg-gelato-omg-liff.vercel.app',
  'https://omg-gelato-git-feat-liff-v2-five-tab-omg-liff.vercel.app',
]);
// 線上商品：POS 上架（pos/products onlineEnabled && active）經後端
// /api/products 讀取（pos 節點 staff-only，前端不直讀）；讀不到/空清單
// fallback 現有三商品（獨享100/10點/100g經典、雙重120/12/140人氣、
// 分享420/0/500超值）。商品圖優先 POS 上傳照片（imageUrl，https），
// 沒有或載入失敗退回名稱對應的 Adobe 去背圖，再沒有用 OMG 佔位不破版；
// 標籤（onlineLabel）放卡片左上角，不燒在圖片上。
type Product = {
  id: string; name: string; price: number; desc: string; note: string; label: string;
  grams: number; points: number; flavorMin: number; flavorMax: number | null; allowDuplicate: boolean;
  imageUrl: string; // POS 上傳照片 https URL；'' = 無，退回去背圖/佔位
};
const FALLBACK_PRODUCTS: Product[] = [
  { id: 'fallback-solo', name: 'OMG獨享杯', price: 100, grams: 100, flavorMin: 1, flavorMax: 1, points: 10, allowDuplicate: false, desc: '任選 1 種口味', note: '', label: '經典', imageUrl: '' },
  { id: 'fallback-duo', name: 'OMG雙重奏', price: 120, grams: 140, flavorMin: 2, flavorMax: 2, points: 12, allowDuplicate: true, desc: '任選 2 種口味，可同口味', note: '', label: '人氣', imageUrl: '' },
  { id: 'fallback-share', name: 'OMG分享盒', price: 420, grams: 500, flavorMin: 3, flavorMax: 3, points: 0, allowDuplicate: false, desc: '任選 3 種口味', note: '大容量分享最划算', label: '超值', imageUrl: '' },
];
function productImage(name: string) {
  if (name.includes('獨享')) return PRODUCT_SOLO;
  if (name.includes('雙重')) return PRODUCT_DUO;
  if (name.includes('分享')) return PRODUCT_SHARE;
  return '';
}
// 後端已驗證 imageUrl 為 https，前端再擋一次異常值（舊快取/異常回應不破版）。
function validHttpsImageUrl(value: unknown) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(raw)) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? raw : '';
  } catch { return ''; }
}
// 商品圖三層退回：POS 上傳圖 -> Adobe 去背圖（名稱判斷）-> OMG 佔位；
// 上傳圖載入失敗（onError）自動退下一層，尺寸/object-fit:contain 不變。
function ProductPhoto({ product, imgClassName, placeholderClassName }: { product: Product; imgClassName: string; placeholderClassName: string }) {
  const candidates = [validHttpsImageUrl(product.imageUrl), productImage(product.name)].filter((src, i, arr) => src && arr.indexOf(src) === i);
  const [index, setIndex] = useState(0);
  const src = candidates[index];
  if (!src) return <span className={placeholderClassName} aria-hidden="true">OMG</span>;
  /* eslint-disable-next-line @next/next/no-img-element */
  return <img className={imgClassName} src={src} alt={product.name} onError={() => setIndex((i) => i + 1)} />;
}
function flavorNeedLabel(p: Product) {
  if (p.flavorMax === 0) return '免選口味';
  if (p.flavorMax === null) return `至少選 ${p.flavorMin} 種口味`;
  if (p.flavorMin === p.flavorMax) return `選 ${p.flavorMin} 種口味`;
  return `選 ${p.flavorMin}–${p.flavorMax} 種口味`;
}

type Tab = 'home' | 'points' | 'qr' | 'service' | 'member';
type Flavor = { id: string; name: string; soldOut: boolean; sortOrder: number };
type CartItem = { productId: string; name: string; price: number; qty: number; flavors: string[]; points: number };
type Order = Record<string, unknown> & { id?: string; orderNo?: string; pickupNo?: string; status?: string; total?: number; payment?: string; paymentStatus?: string; paymentMethod?: string; pickupDate?: string; pickupTime?: string; items?: Array<{ name?: string; qty?: number; flavorDisplay?: string }> };
type Points = { balance?: number; entries?: Record<string, { delta?: number; type?: string; sourceLabel?: string; createdAt?: number; orderNo?: string }>; rewardVouchers?: Record<string, { id?: string; title?: string; pointsCost?: number; status?: string; issuedAt?: number }> };
// 舊官方集點卡轉移狀態（唯讀）：由 POS 店員核對章數後寫入，客人不能自己領點。
type LegacyCardTransfer = { transferred: boolean; stamps?: number; points?: number; transferredAt?: number | string; balance?: number };
// LIFF 內建聊天＋取消申請（店主定案：訂單卡或 LINE 傳「取消訂單」只建立申請，店家同意才取消；未付款、未可取餐前可申請）
type ChatMessage = { id: string; sender: 'customer' | 'system' | 'store'; text: string; createdAt?: number; cancelRequestId?: string; pickupNo?: string };
type CancelRequest = { id: string; orderId?: string; orderNo?: string; pickupNo?: string; status: 'pending' | 'approved' | 'rejected'; createdAt?: number; decisionNote?: string };
// 右上角事件動態通知：只顯示最新 10 封，完整紀錄在點數紀錄／我的訂單。
type NoticeEvent = { id: string; title: string; detail: string; at: number; tab: Tab };
function eventTime(value: unknown): number {
  if (typeof value === 'number' && value > 0) return value;
  if (typeof value === 'string' && value) { const t = new Date(value).getTime(); return Number.isNaN(t) ? 0 : t; }
  return 0;
}
function formatEventTime(at: number) {
  if (!at) return '';
  return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
}
const noticesSeenKey = (userId: string) => `omg-liff-v2-notices-seen:${userId}`;
const CANCEL_REQUEST_LABEL: Record<string, string> = { pending: '待店家確認', approved: '已同意取消', rejected: '店家拒絕取消' };
function formatTransferDate(value: number | string | undefined) {
  if (value === undefined || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

const STATUS_LABEL: Record<string, string> = {
  waiting_accept: '待接單', pending: '待接單', accepted: '已接單', preparing: '製作中',
  ready: '可取餐', completed: '已完成', cancelled: '已取消', rejected: '已拒單', voided: '已作廢',
};

// 服務頁訂單卡（店主 2026-12-18 指定配置）：狀態色、日期時間格式，缺欄位不顯示不編造。
const STATUS_TONE: Record<string, string> = {
  waiting_accept: 'wait', pending: 'wait', accepted: 'doing', preparing: 'doing',
  ready: 'ready', completed: 'done', cancelled: 'cancelled', rejected: 'rejected', voided: 'voided',
};
function formatOrderDateTime(o: Order) {
  const at = eventTime(o.createdAt) || eventTime(o.time) || eventTime(o.date);
  if (!at) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
function pickupInfoLabel(o: Order) {
  if (!o.pickupTime && !o.pickupDate) return '';
  if (o.pickupTime === 'immediate') return '立即取餐';
  const date = String(o.pickupDate || '').replaceAll('/', '-');
  const today = taipeiClock(0).dateKey;
  const tomorrow = taipeiClock(1).dateKey;
  const day = date === today ? '今日' : date === tomorrow ? '明日' : '';
  return [day, date, o.pickupTime, '取餐'].filter(Boolean).join(' ');
}



// ---- 深連結解析（小卡）----
// 直接參數：/liff-v2?tab=service&orderNo=WEB-XXX、?tab=qr（舊 ?tab=payment 亦可）、
// /liff-v2?tab=member&notice=1（會員使用說明）
// LIFF URL 參數會被包進 liff.state（例如 %2F%3Ftab%3Dservice），一併解析；
// liff.init 的二次跳轉或登入跳轉可能吃掉 query，因此 mount 後、init 前先解析，
// 並存 sessionStorage，登入回來（redirectUri 不能帶參數，否則與 Callback URL
// 不符被 LINE 擋）再還原到小卡指定的分頁，還原後清除避免之後開首頁又跳舊分頁。
const ENTRY_KEY = 'omg-liff-v2-entry';
// 兌換好禮／我的兌換券圖對應：Adobe 統一背景券圖（2026-12-17），半價券與兌換一杯各有專屬圖。
function rewardImage(typeOrTitle: string) {
  const t = typeOrTitle || '';
  const half = t.includes('half') || t.includes('半價');
  const duo = t.includes('duet') || t.includes('雙重奏');
  if (half) return duo ? HALF_OFF_DUO : HALF_OFF_SOLO;
  return duo ? VOUCHER_FREE_DUO : VOUCHER_FREE_SOLO;
}
// 已轉移卡片移除狀態：綁 LINE userId 存 localStorage，換帳號不會誤隱藏；只隱藏已轉移卡，未轉移入口不受影響。
const legacyCardDismissedKey = (userId: string) => `omg-liff-v2-legacy-card-dismissed:${userId}`;
function entryParams(): { params: URLSearchParams; fromUrl: boolean } {
  const params = new URLSearchParams();
  if (typeof window === 'undefined') return { params, fromUrl: false };
  const merge = (raw: string) => {
    const q = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw.replace(/^\//, '');
    new URLSearchParams(q).forEach((v, k) => { if (!params.has(k)) params.set(k, v); });
  };
  merge(window.location.search);
  const state = params.get('liff.state');
  if (state) { try { merge(decodeURIComponent(state)); } catch { merge(state); } }
  if (window.location.hash.includes('tab=') || window.location.hash.includes('notice=')) merge(window.location.hash);
  const fromUrl = params.has('tab') || params.has('orderNo') || params.has('payment') || params.has('notice');
  if (!fromUrl) {
    try { const saved = sessionStorage.getItem(ENTRY_KEY); if (saved) merge(saved); } catch { /* ignore */ }
  }
  return { params, fromUrl };
}
function tabFromParam(value: string | null): Tab | null {
  if (value === 'home' || value === 'points' || value === 'service' || value === 'member') return value;
  if (value === 'qr' || value === 'member-code' || value === 'membercode' || value === 'payment' || value === 'payment-code' || value === 'paycode') return 'qr';
  if (value === 'orders' || value === 'order') return 'service';
  if (value === 'redeem' || value === 'rewards') return 'points';
  return null;
}

// ---- 取餐時段（與後端 validatePickupSlot 同規則）----
// 預訂邏輯（店主 2026-12-18）：店休隔天開店前不可訂今日，連續營業可訂明天。
// 30 分鐘為單位、時段由 businessHours（週排程+特殊日期+公告店休+shopMode）
// 決定、已過時段不可選、營業中可選「立即取餐」。
type PickupDay = 'today' | 'tomorrow';
function taipeiClock(offsetDays = 0, at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at.getTime() + offsetDays * 86400000));
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return {
    dayKey: get('weekday').toLowerCase().slice(0, 3),
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}
function toMinutes(t: string) { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; }
function daySchedule(hours: BusinessHours | null, day: PickupDay, at = new Date()) {
  const clock = taipeiClock(day === 'tomorrow' ? 1 : 0, at);
  const weekly = { open: true, start: '13:00', end: '20:00', ...((hours as Record<string, unknown> | null)?.[clock.dayKey] as object || {}) } as { open?: boolean; start?: string; end?: string };
  const special = specialDayFor(hours, clock.dateKey);
  return { clock, schedule: special ? { ...weekly, ...special, isSpecial: true } : { ...weekly, isSpecial: false } };
}
function pickupSlots(hours: BusinessHours | null, day: PickupDay, at = new Date(), announcements?: Announcement[] | null): Array<{ slot: string; disabled: boolean }> {
  if (!hours) return [];
  const eligibility = getShopStatus(hours, at, announcements);
  if (day === 'today' && !eligibility.canOrderToday) return [];
  if (day === 'tomorrow' && !eligibility.canOrderTomorrow) return [];
  const mode = hours.shopMode || (hours.shopClosed ? 'off' : 'auto');
  if (mode === 'off') return [];
  if (mode === 'closed' && day === 'today') return [];
  const { clock, schedule } = daySchedule(hours, day, at);
  if (schedule.isSpecial && schedule.open === false) return [];
  if (findClosureAnnouncement(announcements, clock.dateKey, at)) return []; // 公告臨時店休
  const forcedOpen = mode === 'open' && day === 'today' && !schedule.isSpecial;
  if (!schedule.open && !forcedOpen) return [];
  const nowMinutes = taipeiClock(0, at).minutes;
  const slots: Array<{ slot: string; disabled: boolean }> = [];
  for (let m = toMinutes(schedule.start || '13:00'); m <= toMinutes(schedule.end || '20:00'); m += 30) {
    slots.push({ slot: `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`, disabled: day === 'today' && m <= nowMinutes });
  }
  void clock;
  return slots;
}
function canImmediatePickup(hours: BusinessHours | null, at = new Date(), announcements?: Announcement[] | null) {
  if (!hours) return false;
  const mode = hours.shopMode || (hours.shopClosed ? 'off' : 'auto');
  if (mode === 'off' || mode === 'closed') return false;
  const { clock, schedule } = daySchedule(hours, 'today', at);
  if (schedule.isSpecial && schedule.open === false) return false;
  if (findClosureAnnouncement(announcements, clock.dateKey, at)) return false;
  const forcedOpen = mode === 'open' && !schedule.isSpecial;
  if (!schedule.open && !forcedOpen) return false;
  const minutes = taipeiClock(0, at).minutes;
  return minutes >= toMinutes(schedule.start || '13:00') && minutes < toMinutes(schedule.end || '20:00');
}
function pickupDayAvailable(hours: BusinessHours | null, day: PickupDay, at = new Date(), announcements?: Announcement[] | null) {
  return pickupSlots(hours, day, at, announcements).some((s) => !s.disabled) || (day === 'today' && canImmediatePickup(hours, at, announcements));
}

function NavIcon({ tab }: { tab: 'home' | 'points' | 'service' | 'member' }) {
  const common = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, className: 'nav-icon' };
  if (tab === 'home') return (
    <svg {...common}><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5" /></svg>
  );
  if (tab === 'points') return (
    <svg {...common}><rect x="3" y="8" width="18" height="4" rx="1" /><path d="M12 8v13" /><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" /><path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5" /></svg>
  );
  if (tab === 'service') return (
    <svg {...common}><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M7 9h10" /><path d="M7 13h6" /></svg>
  );
  return (
    <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M4 20a8 8 0 0 1 16 0" /></svg>
  );
}

function db() {
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  return getDatabase(app);
}
const TECHNICAL_ERROR = /SDK|FIREBASE|_JSON|PRIVATE_KEY|SERVICE_ACCOUNT|process\.env|stack|undefined|null|TypeError|ReferenceError/i;
function friendlyError(message: unknown, fallback = '連線失敗，請稍後再試') {
  const text = typeof message === 'string' ? message : '';
  if (!text || TECHNICAL_ERROR.test(text) || text.length > 160) {
    if (text) console.error('[liff-v2]', text);
    return fallback;
  }
  return text;
}
async function postJson(path: string, body: unknown) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) throw new Error(friendlyError(result.error));
  return result;
}


// 首次打開強制閱讀同意：同意紀錄存 localStorage（此裝置/瀏覽器），版本變更改 key 會重新跳出。
const TERMS_VERSION = 'omg_liff_terms_v1';

const MEMBER_TERMS = [
  { title: '會員辨認與紀錄', body: '我們用你的 LINE 帳號辨認會員，記錄訂單、點數與兌換券，方便取餐、集點和查詢紀錄。' },
  { title: '個人資料怎麼用', body: '你在會員中心填的姓氏與稱謂、手機、生日（Email 選填），只用來確認會員身分、核對取餐與提供會員服務，於會員存續期間保存，不會販售或用於無關推銷。線上付款由 LINE Pay 處理，本店不會留存您的信用卡號。' },
  { title: '查詢、更正與刪除', body: '想查詢、更正、停止使用或刪除會員資料，隨時透過官方 LINE 或向門市人員告知。刪除後點數與兌換券會一併失效且無法復原，店家會先與您確認再處理。' },
  { title: '點數與兌換', body: '獨享杯回饋 10 點、雙重奏回饋 12 點，分享盒與茶品不回饋。兌換券：獨享杯 100 點、雙重奏 120 點；半價券：獨享杯 50 點、雙重奏 60 點。點數可持續累積，僅限本人於門市或線上點餐使用，不得折換現金或轉讓他人。現場付款在 POS 結帳後入點，LINE Pay 在付款成功後入點。' },
  { title: '舊 LINE 集點卡轉移', body: '舊 LINE 集點卡 1 章 = 10 點，每個 LINE 帳號限轉移一次。轉移時由門市人員現場核對並核銷舊卡。' },
  { title: '取消訂單與退款', body: '取消訂單採申請制，由店家確認同意後方完成取消。已付款訂單請由 LIFF 訂單卡提出申請，店家同意後系統將自動送出退款；LINE Pay 實際入帳或刷退時間依 LINE Pay 與發卡銀行作業為準。' },
  { title: '規則調整', body: 'On My Gelato 保留調整會員與點數規則之權利，若有異動將公告於門市或官方 LINE。' },
];

export default function LiffV2() {
  // 深連結在 mount 後解析（SSR 沒有 window，useState initializer 讀 query
  // 會與 server HTML 不一致造成 hydration 問題、參數被丟掉回首頁）。
  const [tab, setTab] = useState<Tab>('home');
  const [homeNav, setHomeNav] = useState<'home' | 'order'>('home');
  const [highlightOrderNo, setHighlightOrderNo] = useState('');
  const entryRef = useRef<URLSearchParams>(new URLSearchParams());
  const mainRef = useRef<HTMLElement | null>(null);
  const [profile, setProfile] = useState<{ userId: string; displayName: string; pictureUrl?: string; memberNo?: string } | null>(null);
  const [status, setStatus] = useState('');
  const [flavors, setFlavors] = useState<Flavor[]>([]);
  const [flavorsLoaded, setFlavorsLoaded] = useState(false); // 資料回來前不顯示「尚未上架」
  const [hours, setHours] = useState<BusinessHours | null>(null);
  const [hoursLoaded, setHoursLoaded] = useState(false); // 資料回來前膠囊顯示「載入中…」，不閃錯誤狀態
  const [announcements, setAnnouncements] = useState<Announcement[]>([]); // 公告店休判定與口味/營業頁一致
  const [points, setPoints] = useState<Points | null>(null);
  const [legacyCard, setLegacyCard] = useState<LegacyCardTransfer | null>(null);
  const [legacyCardError, setLegacyCardError] = useState(false);
  const [legacyCardDismissed, setLegacyCardDismissed] = useState(false);
  const [confirmRemoveLegacyCard, setConfirmRemoveLegacyCard] = useState(false);
  const [transferQr, setTransferQr] = useState<{ dataUrl: string; token: string; expiresAt: number } | null>(null);
  // 店員掃描驗證後才顯示「開始轉移」：未掃描前客人看不到按鈕與用途說明（店主定案，防破解）。
  const [transferScanned, setTransferScanned] = useState<{ claimExpiresAt: number } | null>(null);
  const [transferClaimExpired, setTransferClaimExpired] = useState(false);
  const [transferQrBusy, setTransferQrBusy] = useState(false);
  const [orders, setOrders] = useState<Order[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [products, setProducts] = useState<Product[]>(FALLBACK_PRODUCTS);
  const [picking, setPicking] = useState<Product | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [pickupDay, setPickupDay] = useState<PickupDay>('today');
  const [pickupSlot, setPickupSlot] = useState(''); // 'immediate' 或 'H:MM'（30 分鐘時段）
  const [customerNote, setCustomerNote] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'ONSITE_CASH' | 'LINE_PAY'>('ONSITE_CASH');
  const [linePayEnabled, setLinePayEnabled] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false); // 結帳視窗：選取餐時段與付款方式
  const [confirmSubmitOpen, setConfirmSubmitOpen] = useState(false); // 最後確認彈窗：按確認送出才真的下單
  const [voucherQr, setVoucherQr] = useState<{ voucherId: string; dataUrl: string; expiresAt: number } | null>(null);
  const [voucherQrBusy, setVoucherQrBusy] = useState('');
  const [qr, setQr] = useState<{ dataUrl: string; expiresAt: number; token: string } | null>(null);
  const [qrScannedAt, setQrScannedAt] = useState(0);
  const [qrUsedAt, setQrUsedAt] = useState(0);
  const [noticesOpen, setNoticesOpen] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false); // 會員使用說明與隱私權聲明抽屜（首次強制同意／歡迎卡深連結 notice=1／會員中心入口）
  const [termsAgreed, setTermsAgreed] = useState(true); // 先視為已同意，避免已同意者閃一下抽屜；mount 後檢查 localStorage
  const [profileSheetOpen, setProfileSheetOpen] = useState(false); // 編輯個人資料底部抽屜
  const [noticesSeenAt, setNoticesSeenAt] = useState(0);
  const seenPointsRef = useRef<Set<string> | null>(null);
  const seenOrdersRef = useRef<Map<string, string> | null>(null);
  const qrTokenRef = useRef('');
  const qrScannedRef = useRef(0);
  const qrUsedRef = useRef(0);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false); // 下單送出中：鎖按鈕與購物車，防連點重複下單
  const submittingRef = useRef(false);
  const idempotencyRef = useRef<{ signature: string; key: string }>({ signature: '', key: '' });
  const [needsLogin, setNeedsLogin] = useState(false);
  const [toast, setToast] = useState('');
  const [orderSuccess, setOrderSuccess] = useState<{ pickupNo: string; pickupLabel: string; points: number; inClient: boolean } | null>(null);
  const [closeCountdown, setCloseCountdown] = useState(0);
  const closeTimerRef = useRef<number | null>(null);
  const [wish, setWish] = useState('');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [cancelRequests, setCancelRequests] = useState<CancelRequest[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const chatBoxRef = useRef<HTMLDivElement | null>(null);
  const [memberForm, setMemberForm] = useState({ surname: '', title: '', phone: '', birthday: '', email: '' });
  const [profileReward, setProfileReward] = useState<{ points: number; claimed: boolean }>({ points: 20, claimed: false });
  const [savingProfile, setSavingProfile] = useState(false);
  const missingFields = [
    !memberForm.surname.trim() && '姓氏',
    !memberForm.title && '稱謂',
    !/^09\d{8}$/.test(memberForm.phone.replace(/[\s-]/g, '')) && '手機',
    !memberForm.birthday && '生日',
  ].filter(Boolean) as string[];
  const tokenRef = useRef('');

  // 讀取此 LINE 帳號是否已手動移除「已轉移」卡片（重新整理/重開 LIFF 不再顯示）。
  useEffect(() => {
    if (!profile?.userId) { setLegacyCardDismissed(false); return; }
    try { setLegacyCardDismissed(localStorage.getItem(legacyCardDismissedKey(profile.userId)) === '1'); }
    catch { setLegacyCardDismissed(false); }
  }, [profile?.userId]);

  // 通知已讀時間：綁 LINE 帳號存 localStorage，打開鈴鐺即標記已讀。
  useEffect(() => {
    if (!profile?.userId) { setNoticesSeenAt(0); return; }
    try { setNoticesSeenAt(Number(localStorage.getItem(noticesSeenKey(profile.userId)) || 0)); }
    catch { setNoticesSeenAt(0); }
  }, [profile?.userId]);

  // 首次檢查：此裝置還沒同意過條款就自動跳出抽屜，同意前不能關閉。
  useEffect(() => {
    try {
      const agreed = localStorage.getItem(TERMS_VERSION) === '1';
      setTermsAgreed(agreed);
      if (!agreed) setTermsOpen(true);
    } catch {
      // 瀏覽器阻擋 localStorage 時不卡住畫面
    }
  }, []);

  // 小卡深連結：mount 後、liff.init 前先套用 tab/orderNo（effect 依宣告順序執行）。
  useEffect(() => {
    const { params, fromUrl } = entryParams();
    entryRef.current = params;
    const target = tabFromParam(params.get('tab'));
    if (params.get('notice') === '1') { setTab('member'); setTermsOpen(true); }
    else if (target) setTab(target);
    else if (params.get('orderNo') || params.get('orderId')) setTab('service');
    setHighlightOrderNo(params.get('orderNo') || params.get('orderId') || '');
    try {
      if (fromUrl && (params.get('tab') || params.get('orderNo') || params.get('notice'))) {
        sessionStorage.setItem(ENTRY_KEY, params.toString());
      } else if (!fromUrl) {
        sessionStorage.removeItem(ENTRY_KEY);
      }
    } catch { /* ignore */ }
  }, []);

  const shop = useMemo(() => getShopStatus(hours, new Date(now), announcements), [hours, now, announcements]);
  // 線上商品讀後端 API（POS 上架）；先以 fallback 三商品渲染不跳版，
  // API 回上架清單才換上，失敗/空清單維持 fallback 照常下單。
  useEffect(() => {
    let stopped = false;
    fetch('/api/products', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      if (stopped || !Array.isArray(r?.products) || !r.products.length) return;
      const next = (r.products as Array<Record<string, unknown>>).map((row): Product => ({
        id: String(row.id || ''), name: String(row.name || ''), price: Number(row.price || 0),
        desc: String(row.desc || ''), note: '', label: String(row.label || ''),
        grams: Number(row.weightGrams || 0), points: Number(row.rewardPoints || 0),
        flavorMin: Number(row.flavorMinSelect || 0),
        flavorMax: row.flavorMaxSelect === null || row.flavorMaxSelect === undefined ? null : Number(row.flavorMaxSelect),
        allowDuplicate: row.allowDuplicate === true,
        imageUrl: validHttpsImageUrl(row.imageUrl),
      })).filter((p) => p.id && p.name && p.price > 0);
      if (next.length) setProducts(next);
    }).catch(() => { /* 維持 fallback */ });
    return () => { stopped = true; };
  }, []);
  useEffect(() => { fetch('/api/linepay/status').then((r) => r.json()).then((r) => setLinePayEnabled(Boolean(r?.enabled))).catch(() => setLinePayEnabled(false)); }, []);
  // 線上金流關閉（POS 開關）時結帳只剩現場付款：已選 LINE Pay 也切回現場。
  useEffect(() => { if (!linePayEnabled && paymentMethod === 'LINE_PAY') setPaymentMethod('ONSITE_CASH'); }, [linePayEnabled, paymentMethod]);
  const balance = Math.max(0, points?.balance ?? 0);
  const balanceLabel = points ? String(balance) : '—'; // 載入前不假裝 0 點
  // 總點數一直累積、不封頂不歸零；進度條以 100 點為一循環顯示目前段
  // （餘數/100），兌換扣點後餘額保留，下方券依各自成本判斷可否兌換。
  const segmentPoints = balance % 100;
  const cartTotal = cart.reduce((s, i) => s + i.price * i.qty, 0);
  const cartPoints = cart.reduce((s, i) => s + i.points * i.qty, 0);
  // 取餐時段：今日/明日依預訂邏輯，30 分鐘、營業時間連動、立即取餐
  const slotsToday = useMemo(() => pickupSlots(hours, 'today', new Date(now), announcements), [hours, now, announcements]);
  const slotsTomorrow = useMemo(() => pickupSlots(hours, 'tomorrow', new Date(now), announcements), [hours, now, announcements]);
  const slots = pickupDay === 'tomorrow' ? slotsTomorrow : slotsToday;
  const immediateAvailable = pickupDay === 'today' && canImmediatePickup(hours, new Date(now), announcements);
  const pickupDateKey = taipeiClock(pickupDay === 'tomorrow' ? 1 : 0, new Date(now)).dateKey;
  const pickupLabel = pickupSlot === 'immediate' ? '立即取餐' : pickupSlot ? `${pickupDay === 'tomorrow' ? '明天' : '今天'} ${pickupSlot}` : '';
  const todayAvailable = pickupDayAvailable(hours, 'today', new Date(now), announcements);
  const tomorrowAvailable = pickupDayAvailable(hours, 'tomorrow', new Date(now), announcements);
  const selectedDayAvailable = pickupDay === 'tomorrow' ? tomorrowAvailable : todayAvailable;
  // 今天不能訂的原因（結帳視窗與送出鈕共用，文案對應真實狀態）
  const todayUnavailableReason = !hoursLoaded ? '確認營業時間中…'
    : shop.kind === 'special-closed' ? '今日臨時店休，無法線上訂購'
    : shop.kind === 'regular-closed' ? '今日公休，無法線上訂購'
    : shop.kind === 'paused' ? '目前暫停接單，無法線上訂購'
    : shop.kind === 'before-open' && !shop.canOrderToday ? '今日口味製作中，開店後開放訂購'
    : shop.kind === 'after-close' ? '今日已打烊，無法訂今日取餐'
    : '今日時段已滿或已過，無法線上訂購';
  const tomorrowUnavailableReason = !hoursLoaded ? '確認營業時間中…'
    : shop.kind === 'paused' ? '暫停接單中'
    : !shop.todayIsBusinessDay ? '明天・當天公布'
    : !shop.tomorrowIsBusinessDay ? '明天店休'
    : shop.kind === 'before-open' && !shop.yesterdayWasBusinessDay ? '開店後開放預訂'
    : '明天無可選時段';
  // 送出前緩衝：不再自動選第一個時段。購物車按「送出訂單」先跳確認視窗，
  // 客人自己選今日時段，按「確認送出」才真的下單，避免按了就出去。
  // 若已選時段因時間流逝失效，清掉讓客人重選。
  useEffect(() => {
    if (!hours || !cart.length) return;
    if (pickupDay === 'today' && !todayAvailable && tomorrowAvailable) { setPickupDay('tomorrow'); setPickupSlot(''); return; }
    if (pickupDay === 'tomorrow' && !tomorrowAvailable && todayAvailable) { setPickupDay('today'); setPickupSlot(''); return; }
    if (pickupSlot) {
      const valid = pickupSlot === 'immediate'
        ? immediateAvailable
        : slots.some((x) => x.slot === pickupSlot && !x.disabled);
      if (!valid) setPickupSlot('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hours, cart.length, pickupDay, slots, immediateAvailable, pickupSlot, todayAvailable, tomorrowAvailable]);

  const showToast = (msg: string) => { setToast(msg); window.setTimeout(() => setToast(''), 3200); };
  const cancelAutoClose = () => { if (closeTimerRef.current) { window.clearInterval(closeTimerRef.current); closeTimerRef.current = null; } setCloseCountdown(0); };
  const closeToChat = () => { cancelAutoClose(); try { if (liff.isInClient()) liff.closeWindow(); } catch { /* ignore */ } };
  // 下單成功：短暫顯示成功畫面後自動關閉 LIFF 回聊天室看推播小卡；按「查看訂單」取消自動關閉留在 LIFF。
  const showOrderSuccess = (pickupNo: string, label: string, points: number) => {
    const inClient = (() => { try { return liff.isInClient(); } catch { return false; } })();
    setOrderSuccess({ pickupNo, pickupLabel: label, points, inClient });
    if (!inClient) return; // 外部瀏覽器留在成功頁
    let remain = 3; setCloseCountdown(remain);
    closeTimerRef.current = window.setInterval(() => {
      remain -= 1; setCloseCountdown(remain);
      if (remain <= 0) closeToChat();
    }, 1000);
  };

  const refreshMember = useCallback(async () => {
    const accessToken = tokenRef.current;
    if (!accessToken) return;
    const [p, o, legacy, chat] = await Promise.allSettled([
      postJson('/api/member/points', { accessToken }),
      postJson('/api/orders', { accessToken }),
      postJson('/api/member/legacy-card-transfer/status', { accessToken }),
      postJson('/api/member/chat', { accessToken, action: 'list' }),
    ]);
    if (p.status === 'fulfilled') {
      const nextPoints = (p.value.points || {}) as Points;
      const ids = Object.keys(nextPoints.entries || {});
      if (seenPointsRef.current) {
        const fresh = ids.filter((id) => !seenPointsRef.current!.has(id))
          .map((id) => nextPoints.entries![id])
          .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0];
        if (fresh && Number(fresh.delta) > 0) showToast(`點數入帳 +${fresh.delta} 點`);
        else if (fresh && Number(fresh.delta) < 0) showToast(`點數異動 ${fresh.delta} 點`);
      }
      seenPointsRef.current = new Set(ids);
      setPoints(nextPoints);
    }
    if (o.status === 'fulfilled') {
      const nextOrders = (o.value.orders || []) as Order[];
      if (seenOrdersRef.current) {
        for (const order of nextOrders) {
          const key = String(order.id || order.orderNo || '');
          const prev = seenOrdersRef.current.get(key);
          const statusNow = String(order.status || '');
          if (key && prev !== undefined && prev !== statusNow && STATUS_LABEL[statusNow]) {
            showToast(`取餐號 ${order.pickupNo || order.orderNo}：${STATUS_LABEL[statusNow]}`);
            break;
          }
        }
      }
      seenOrdersRef.current = new Map(nextOrders.map((order) => [String(order.id || order.orderNo || ''), String(order.status || '')]));
      setOrders(nextOrders);
    }
    // 舊集點卡狀態查詢失敗只影響該卡片，不擋點數/訂單等其他功能。
    if (legacy.status === 'fulfilled') { setLegacyCard(legacy.value as LegacyCardTransfer); setLegacyCardError(false); }
    else setLegacyCardError(true);
    // 聊天／取消申請狀態跟著服務頁 5 秒輪詢更新，店家決定後客人不用重整。
    if (chat.status === 'fulfilled') {
      setChatMessages(chat.value.messages || []);
      setCancelRequests(chat.value.cancelRequests || []);
    }
  }, []);

  useEffect(() => {
    const off1 = onValue(ref(db(), 'todayFlavors'), (snap) => {
      // 與 POS 寫入格式一致：todayFlavors/{id} = { name, soldOut, sortOrder }。
      // 同時容忍舊資料的字串值與 flavor/title、isSoldOut 等舊欄位，避免有口味卻讀不到。
      const val = snap.val() || {};
      const entries = Array.isArray(val) ? val.map((v, i) => [String(i), v] as const) : Object.entries(val);
      setFlavors(entries.map(([id, v]) => {
        if (typeof v === 'string') return { id, name: v.trim(), soldOut: false, sortOrder: 0 };
        const row = (v || {}) as Record<string, unknown>;
        return {
          id,
          name: String(row.name || row.flavor || row.title || '').trim(),
          soldOut: row.soldOut === true || row.isSoldOut === true || row.soldout === true || row.status === 'soldOut',
          sortOrder: Number(row.sortOrder || row.order || 0),
        };
      }).filter((f) => f.name).sort((a, b) => a.sortOrder - b.sortOrder));
      setFlavorsLoaded(true);
    }, () => setFlavorsLoaded(true));
    const off2 = onValue(ref(db(), 'businessHours'), (snap) => { setHours(snap.val() as BusinessHours | null); setHoursLoaded(true); }, () => setHoursLoaded(true));
    const off3 = onValue(ref(db(), 'announcements'), (snap) => {
      const val = snap.val() || {};
      setAnnouncements(Object.values(val).filter((v) => v && typeof v === 'object') as Announcement[]);
    }, () => setAnnouncements([]));
    return () => { off1(); off2(); off3(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await liff.init({ liffId: LIFF_ID, withLoginOnExternalBrowser: false });
        if (!liff.isLoggedIn()) {
          // 自動登入：LIFF 瀏覽器內一律自動；外部瀏覽器（從 LINE 聊天點連結）
          // 只有已註冊 Callback URL 的網域才自動，未註冊的 Preview 維持訪客瀏覽，
          // 避免 LINE 回 400。sessionStorage 防登入失敗/取消時無限跳轉。
          const canAutoLogin = liff.isInClient() || AUTO_LOGIN_ORIGINS.has(window.location.origin);
          const lastTry = Number(sessionStorage.getItem('omg-liff-auto-login-at') || 0);
          if (canAutoLogin && Date.now() - lastTry > 60000) {
            sessionStorage.setItem('omg-liff-auto-login-at', String(Date.now()));
            // 保存深連結（tab/orderNo），登入回來後還原到小卡指定的分頁
            if (entryRef.current.get('tab') || entryRef.current.get('orderNo') || entryRef.current.get('notice')) sessionStorage.setItem(ENTRY_KEY, entryRef.current.toString());
            if (!cancelled) setStatus('正在自動登入 LINE…');
            liff.login({ redirectUri: `${window.location.origin}/liff-v2` });
            return;
          }
          if (!cancelled) { setNeedsLogin(true); setStatus('尚未登入 LINE，可先瀏覽今日口味與點餐；點數、會員碼需登入。'); }
          return;
        }
        sessionStorage.removeItem('omg-liff-auto-login-at');
        tokenRef.current = liff.getAccessToken() || '';
        const p = await liff.getProfile();
        let memberNo = '';
        try {
          const r = await postJson('/api/member/profile', { accessToken: tokenRef.current });
          memberNo = String(r.profile?.memberNo || '');
          // 個資只填姓氏＋稱謂（先生/小姐）；舊全名資料預填第一字為姓氏、稱謂留待客人選，儲存後改存「陳先生」格式。
          const savedName = String(r.profile?.name || '');
          const titleMatch = savedName.match(/^(.+?)(先生|小姐)$/);
          setMemberForm({
            surname: String(r.profile?.surname || (titleMatch ? titleMatch[1] : savedName.slice(0, 1)) || ''),
            title: String(r.profile?.title || (titleMatch ? titleMatch[2] : '') || ''),
            phone: String(r.profile?.phone || ''), birthday: String(r.profile?.birthday || ''), email: String(r.profile?.email || ''),
          });
          setProfileReward({ points: Number(r.rewardPoints ?? 20), claimed: Boolean(r.rewardClaimed) });
        } catch { /* 會員編號稍後同步 */ }
        if (cancelled) return;
        setProfile({ ...p, memberNo });
        setStatus('');
        void refreshMember();
      } catch (e) {
        if (!cancelled) setStatus(e instanceof Error ? e.message : '載入失敗');
      }
    })();
    return () => { cancelled = true; };
  }, [refreshMember]);

  // 事件通知：登入後每 10 秒重查點數／訂單（頁面隱藏跳過），
  // 新入點與訂單狀態變化跳提示、鈴鐺未讀數即時更新，不用切分頁。
  useEffect(() => {
    if (!profile) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshMember();
    }, 10000);
    return () => window.clearInterval(t);
  }, [profile, refreshMember]);

  // 進點數兌換／服務分頁時重查（舊卡轉移、訂單進度切分頁就能看到最新狀態）。
  useEffect(() => {
    if ((tab === 'points' || tab === 'service') && profile) void refreshMember();
  }, [tab, profile, refreshMember]);

  // 服務頁停留時即時更新訂單進度：POS 按接單／可取餐後，客人不用重整就看得到。
  // 每 5 秒重查一次（頁面隱藏時跳過），回到前景立刻重查。
  useEffect(() => {
    if (tab !== 'service' || !profile) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshMember();
    }, 5000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshMember();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => { window.clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [tab, profile, refreshMember]);

  // 會員碼：90 秒短效 token，60 秒自動刷新
  const loadQr = useCallback(async () => {
    if (!tokenRef.current) return;
    try {
      const r = await postJson('/api/member/qr', { accessToken: tokenRef.current, mode: 'member' });
      const dataUrl = await QRCode.toDataURL(r.token, { errorCorrectionLevel: 'M', margin: 2, width: 280, color: { dark: '#181512', light: '#ffffff' } });
      if (qrTokenRef.current !== String(r.token)) {
        qrTokenRef.current = String(r.token);
        qrScannedRef.current = 0; qrUsedRef.current = 0;
        setQrScannedAt(0); setQrUsedAt(0);
      }
      setQr({ dataUrl, expiresAt: Number(r.expiresAt || Date.now() + 90_000), token: String(r.token) });
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '會員碼暫時無法產生，請稍後再試')); }
  }, []);
  useEffect(() => {
    if (tab !== 'qr') return;
    // 開啟會員碼分頁即自動產生；登入完成（profile 就緒）後也會補產生，不用再按一次
    void loadQr();
    const t = window.setInterval(() => void loadQr(), 60_000);
    return () => window.clearInterval(t);
  }, [tab, loadQr, profile]);
  // 客人端掃描提示：會員碼分頁每 2 秒查自己這張碼的掃描狀態，
  // 店員掃描跳「店員已掃描」，結帳入點（used）後重查點數跳入帳提示。
  useEffect(() => {
    if (tab !== 'qr' || !qr?.token || !profile) return;
    let stopped = false;
    const check = async () => {
      try {
        const r = await postJson('/api/member/qr/status', { accessToken: tokenRef.current, token: qr.token });
        if (stopped) return;
        if (r.scanned && Number(r.scannedAt) > 0 && !qrScannedRef.current) {
          qrScannedRef.current = Number(r.scannedAt);
          setQrScannedAt(Number(r.scannedAt));
          showToast('店員已掃描');
        }
        if (r.used && Number(r.usedAt) > 0 && !qrUsedRef.current) {
          qrUsedRef.current = Number(r.usedAt);
          setQrUsedAt(Number(r.usedAt));
          void refreshMember();
        }
      } catch { /* 查詢失敗不打擾客人，下次輪詢再試 */ }
    };
    void check();
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void check(); }, 2000);
    return () => { stopped = true; window.clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, qr?.token, profile]);

  // 小卡深連結：捲到指定訂單
  useEffect(() => {
    if (tab !== 'service' || !highlightOrderNo || !orders.length) return;
    document.getElementById(`order-${highlightOrderNo}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [tab, highlightOrderNo, orders]);
  // 內容在 .liffv2 內部捲動（導航 fixed 不受 LINE 工具列伸縮影響）；切分頁回頂部，
  // 深連結指定訂單時不搶捲動，交給上面的 highlight effect。
  useEffect(() => { if (!highlightOrderNo) mainRef.current?.scrollTo({ top: 0 }); }, [tab, highlightOrderNo]);
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, []);

  // 關閉說明頁時清掉深連結還原紀錄，避免下次開 LIFF 又被帶回說明頁。
  const closeMemberNotice = () => {
    if (!termsAgreed) return; // 首次未同意前不能關閉（點背景/導航都不行）
    setTermsOpen(false);
    entryRef.current.delete('notice');
    try {
      const saved = sessionStorage.getItem(ENTRY_KEY);
      if (saved && new URLSearchParams(saved).get('notice')) sessionStorage.removeItem(ENTRY_KEY);
    } catch { /* ignore */ }
    requestAnimationFrame(() => mainRef.current?.scrollTo({ top: 0 }));
  };

  const handleAgreeTerms = () => {
    try { localStorage.setItem(TERMS_VERSION, '1'); } catch { /* 忽略儲存錯誤 */ }
    setTermsAgreed(true);
    setTermsOpen(false);
    entryRef.current.delete('notice');
    try {
      const saved = sessionStorage.getItem(ENTRY_KEY);
      if (saved && new URLSearchParams(saved).get('notice')) sessionStorage.removeItem(ENTRY_KEY);
    } catch { /* ignore */ }
  };

  const manualLogin = () => {
    if (entryRef.current.get('tab') || entryRef.current.get('orderNo') || entryRef.current.get('notice')) { try { sessionStorage.setItem(ENTRY_KEY, entryRef.current.toString()); } catch { /* ignore */ } }
    // redirectUri 必須與 LINE Login channel 已註冊的 Callback URL 完全一致，
    // 未註冊的網域（新 Preview）按下去仍會 400，需先在 LINE Developers 加入。
    liff.login({ redirectUri: `${window.location.origin}/liff-v2` });
  };

  const toggleFlavor = (name: string) => {
    if (!picking) return;
    setPicked((prev) => {
      const count = prev.filter((f) => f === name).length;
      const max = picking.flavorMax;
      if (count > 0 && (!picking.allowDuplicate || (max !== null && prev.length >= max))) return prev.filter((f) => f !== name);
      if (max !== null && prev.length >= max) return prev;
      return [...prev, name];
    });
  };

  // 購物車可改：同品同口味（口味順序不計）合併一列；數量減到 0 即移除該列。
  const addToCart = (item: CartItem) => {
    const key = (i: CartItem) => `${i.productId}|${i.name}|${[...i.flavors].sort().join('/')}`;
    setCart((c) => {
      const idx = c.findIndex((i) => key(i) === key(item));
      if (idx < 0) return [...c, item];
      return c.map((i, j) => (j === idx ? { ...i, qty: i.qty + item.qty } : i));
    });
  };
  const changeCartQty = (idx: number, delta: number) => {
    setCart((c) => c.flatMap((i, j) => {
      if (j !== idx) return [i];
      const qty = i.qty + delta;
      return qty <= 0 ? [] : [{ ...i, qty }];
    }));
  };
  const removeCartItem = (idx: number) => setCart((c) => c.filter((_, j) => j !== idx));

  const startLinePay = async (orderNo: string) => {
    const r = await postJson('/api/linepay/request', { orderNo, accessToken: tokenRef.current });
    if (r.alreadyConfirmed) return true;
    const url = String(r.appPaymentUrl || r.paymentUrl || r.webPaymentUrl || '');
    if (!url) throw new Error('LINE Pay 未回傳付款網址');
    window.location.href = url; // 跳轉 LINE Pay 付款頁，confirm 後回服務頁
    return false;
  };

  const submitOrder = async () => {
    if (!cart.length || busy || submittingRef.current) return; // ref 同步擋連點，state 更新前也有效
    if (!pickupSlot) { showToast('請先選擇取餐時間'); return; }
    submittingRef.current = true; setSubmitting(true); setBusy(true);
    // 同一購物車內容重用同一冪等鍵：失敗重試/網路重送後端只建一單；內容變了才換新鍵
    const signature = JSON.stringify({ cart, pickupDateKey, pickupSlot, paymentMethod, note: customerNote.trim() });
    if (idempotencyRef.current.signature !== signature) {
      idempotencyRef.current = { signature, key: window.crypto.randomUUID() };
    }
    try {
      const r = await postJson('/api/orders/create', {
        accessToken: tokenRef.current,
        idempotencyKey: idempotencyRef.current.key,
        order: {
          source: profile ? 'LIFF' : 'WEB_GUEST',
          userId: profile?.userId || null,
          pickupDate: pickupDateKey,
          pickupTime: pickupSlot,
          payment: paymentMethod === 'LINE_PAY' ? 'LINE Pay' : '現場付款',
          paymentMethod,
          paymentNote: paymentMethod === 'LINE_PAY' ? 'LINE Pay' : '現場付款',
          remark: `取餐時間：${pickupLabel}（${pickupDateKey.replaceAll('-', '/')} ${pickupSlot === 'immediate' ? '立即取餐' : pickupSlot}）`,
          pickupRemark: `取餐時間：${pickupLabel}（${pickupDateKey.replaceAll('-', '/')} ${pickupSlot === 'immediate' ? '立即取餐' : pickupSlot}）`,
          customerNote: customerNote.trim().slice(0, 120),
          items: cart.map((i) => ({ productId: i.productId, name: i.name, price: i.price, qty: i.qty, flavorDisplay: i.flavors.join(' + ') })),
        },
      });
      idempotencyRef.current = { signature: '', key: '' };
      const createdOrderNo = String(r.orderNo || '');
      setCart([]); setCustomerNote(''); setConfirmSubmitOpen(false); setCheckoutOpen(false); setPickupSlot('');
      if (paymentMethod === 'LINE_PAY' && createdOrderNo) {
        try {
          const done = await startLinePay(createdOrderNo);
          if (!done) return; // 已跳轉付款頁
        } catch (payError) {
          showToast(`訂單已建立，${payError instanceof Error && payError.message ? payError.message : 'LINE Pay 尚未完成，可到服務頁訂單卡再付款'}`);
          setTab('service');
          void refreshMember();
          return;
        }
      }
      showOrderSuccess(String(r.pickupNo || ''), pickupLabel, cartPoints);
      void refreshMember();
    } catch (e) { setConfirmSubmitOpen(false); showToast(friendlyError(e instanceof Error ? e.message : '', '下單失敗，購物車還在，請再按一次送出')); }
    finally { submittingRef.current = false; setSubmitting(false); setBusy(false); }
  };

  const showVoucherQr = async (voucherId: string) => {
    if (voucherQrBusy) return;
    setVoucherQrBusy(voucherId);
    try {
      const r = await postJson('/api/member/rewards/qr', { accessToken: tokenRef.current, voucherId });
      const dataUrl = await QRCode.toDataURL(r.token, { errorCorrectionLevel: 'M', margin: 2, width: 280, color: { dark: '#181512', light: '#ffffff' } });
      setVoucherQr({ voucherId, dataUrl, expiresAt: Number(r.expiresAt || Date.now() + 90_000) });
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '兌換券核銷碼產生失敗')); }
    finally { setVoucherQrBusy(''); }
  };

  // 舊集點卡轉移驗證 QR：90 秒短效、一次性，店員掃描驗證同一 LINE 帳號且未轉移才補點。
  // QR 內容為後端回傳的 qrContent（OMG-TRANSFER:{token}），沿用會員碼的 qrcode 產生方式。
  const showTransferQr = async () => {
    if (transferQrBusy || !tokenRef.current) return;
    setTransferQrBusy(true);
    try {
      const r = await postJson('/api/member/legacy-card-transfer/qr', { accessToken: tokenRef.current });
      const content = typeof r.qrContent === 'string' && r.qrContent ? r.qrContent : `OMG-TRANSFER:${r.token}`;
      const dataUrl = await QRCode.toDataURL(content, { errorCorrectionLevel: 'M', margin: 2, width: 280, color: { dark: '#181512', light: '#ffffff' } });
      setTransferScanned(null);
      setTransferClaimExpired(false);
      setTransferQr({ dataUrl, token: String(r.token || ''), expiresAt: Number(r.expiresAt || Date.now() + 90_000) });
    } catch (e) {
      setTransferQr(null);
      showToast(friendlyError(e instanceof Error ? e.message : '', '轉移驗證碼產生失敗，請稍後再試'));
      void refreshMember(); // 可能剛完成轉移，重查狀態讓卡片顯示已轉移
    } finally { setTransferQrBusy(false); }
  };

  // 開啟集點卡給店員即時核對：LINE 內用 LIFF 內建瀏覽器開啟（可關閉回到本頁），
  // 外部瀏覽器則另開分頁。截圖不算，須即時開啟真卡。
  const openRewardCard = () => {
    try {
      if (liff.isInClient() && typeof liff.openWindow === 'function') {
        liff.openWindow({ url: LINE_REWARD_CARD_URL, external: false });
        return;
      }
    } catch { /* 改用一般開啟方式 */ }
    window.open(LINE_REWARD_CARD_URL, '_blank', 'noopener,noreferrer');
  };

  // 轉移 QR 產生後輪詢掃描狀態：POS 掃描驗證（寫入 claim）後才顯示「開始轉移」。
  // 每 2 秒查一次，查到 claim 過期／已消耗／已轉移就停；QR 90 秒到期後
  // 店員若已掃描，claim 還有 5 分鐘，故輪詢到 QR 到期 + 5 分鐘為止。
  useEffect(() => {
    if (!transferQr?.token || legacyCard?.transferred) return;
    let stopped = false;
    const check = async () => {
      if (stopped || document.visibilityState !== 'visible' || !tokenRef.current) return;
      if (Date.now() > transferQr.expiresAt + 5 * 60_000) { stopped = true; return; }
      try {
        const r = await postJson('/api/member/legacy-card-transfer/status', {
          accessToken: tokenRef.current, transferToken: transferQr.token,
        });
        if (stopped) return;
        if (r.transferred) { setLegacyCard(r as LegacyCardTransfer); setTransferScanned(null); stopped = true; return; }
        if (r.qrScanned && Number(r.qrClaimExpiresAt) > Date.now()) {
          setTransferScanned({ claimExpiresAt: Number(r.qrClaimExpiresAt) });
          setTransferClaimExpired(false);
        } else if (r.qrClaimExpired || r.qrUsed) {
          setTransferScanned(null);
          setTransferClaimExpired(Boolean(r.qrClaimExpired));
          stopped = true;
        }
      } catch { /* 輪詢失敗下一輪再試，不打擾客人 */ }
    };
    void check();
    const t = window.setInterval(() => void check(), 2000);
    const onVisible = () => void check();
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; window.clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [transferQr, legacyCard?.transferred]);

  const redeem = async (rewardType: string, title: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await postJson('/api/member/rewards/redeem', { accessToken: tokenRef.current, rewardType, idempotencyKey: window.crypto.randomUUID() });
      showToast(`已兌換${title}，到店出示兌換券`);
      void refreshMember();
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '兌換失敗，請稍後再試')); }
    finally { setBusy(false); }
  };

  // 取消申請在指定訂單卡內送出（LINE 傳「取消訂單」也會自動建申請），等店家同意，不直接取消；聊天室不顯示取消入口。
  const sendChat = async (text: string, order?: Order) => {
    const trimmed = text.trim();
    if (!trimmed || chatBusy || !tokenRef.current) return;
    setChatBusy(true);
    try {
      const r = await postJson('/api/member/chat', {
        accessToken: tokenRef.current,
        action: 'send',
        text: trimmed,
        ...(order ? { orderId: order.id, orderNo: order.orderNo } : {}),
      });
      setChatMessages(r.messages || []);
      // 取消申請送出後立即顯示等待核准，不等下一次輪詢清單回來。
      setCancelRequests((prev) => {
        const list = (r.cancelRequests || []) as CancelRequest[];
        const req = r.cancelRequest as CancelRequest | undefined;
        if (req && (r.outcome === 'created' || r.outcome === 'duplicate') && !list.some((x) => x.id === req.id)) {
          return [req, ...list.filter((x) => x.id !== req.id)];
        }
        return list.length ? list : prev;
      });
      setChatInput('');
      if (r.outcome === 'created') showToast('取消申請已送出，請等店家確認');
      else if (r.outcome === 'duplicate') showToast('已送出申請，正在等店家確認');
      else if (r.outcome) showToast(r.outcome === 'paid' ? '已付款訂單請在訂單卡申請取消' : r.outcome === 'processing' ? '付款結果還沒確定，尚未建立取消申請' : '目前無法申請取消，請查看訂單狀態');
      void refreshMember();
      window.setTimeout(() => chatBoxRef.current?.scrollTo({ top: chatBoxRef.current.scrollHeight, behavior: 'smooth' }), 50);
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '訊息送出失敗，請稍後再試')); }
    finally { setChatBusy(false); }
  };
  const requestCancelOrder = (order: Order) => {
    void sendChat(`申請取消這筆訂單（取餐號 ${order.pickupNo || order.orderNo}）`, order);
  };

  const submitWish = async () => {
    if (!wish.trim() || busy) return;
    setBusy(true);
    try {
      await postJson('/api/wishlist', { accessToken: tokenRef.current, wishText: wish.trim() });
      setWish(''); showToast('許願已送出');
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '許願失敗，請稍後再試')); }
    finally { setBusy(false); }
  };
  const saveMemberProfile = async (): Promise<boolean> => {
    if (savingProfile || !tokenRef.current) return false;
    setSavingProfile(true);
    try {
      const r = await postJson('/api/member/profile', { accessToken: tokenRef.current, action: 'save', ...memberForm });
      setProfileReward({ points: Number(r.rewardPoints ?? profileReward.points), claimed: Boolean(r.rewardClaimed) });
      if (r.reward && !r.reward.alreadyProcessed && r.reward.points > 0) showToast(`個人資料已完成，回饋 ${r.reward.points} 點已入帳`);
      else showToast('個人資料已儲存');
      void refreshMember();
      return true;
    } catch (e) { showToast(e instanceof Error ? e.message : '儲存失敗，請稍後再試'); return false; }
    finally { setSavingProfile(false); }
  };

  const displayOrders = highlightOrderNo
    ? [...orders].sort((a, b) => Number(String(b.orderNo) === highlightOrderNo) - Number(String(a.orderNo) === highlightOrderNo))
    : orders;
  const entries = Object.entries(points?.entries || {}).sort((a, b) => Number(b[1].createdAt || 0) - Number(a[1].createdAt || 0)).slice(0, 20);
  const vouchers = Object.entries(points?.rewardVouchers || {}).filter(([, v]) => v.status === 'issued');
  const qrLeft = qr ? Math.max(0, Math.ceil((qr.expiresAt - now) / 1000)) : 0;
  // 事件動態：點數異動／兌換券／訂單／取消申請／舊卡轉移／會員碼掃描，最新 10 封。
  const noticeEvents: NoticeEvent[] = (() => {
    const list: NoticeEvent[] = [];
    for (const [id, e] of Object.entries(points?.entries || {})) {
      const delta = Number(e.delta || 0);
      list.push({
        id: `points-${id}`,
        title: delta > 0 ? `點數入帳 +${delta} 點` : delta < 0 ? `點數異動 ${delta} 點` : '點數異動',
        detail: `${e.sourceLabel || e.type || '點數異動'}${e.orderNo ? `・${e.orderNo}` : ''}`,
        at: eventTime(e.createdAt), tab: 'points',
      });
    }
    for (const [id, v] of Object.entries(points?.rewardVouchers || {})) {
      list.push({ id: `voucher-${id}`, title: '兌換券', detail: `${v.title || '兌換券'}${v.status === 'issued' ? '・可使用' : ''}`, at: eventTime(v.issuedAt), tab: 'points' });
    }
    for (const o of orders) {
      const at = Math.max(eventTime(o.updatedAt), eventTime(o.createdAt), eventTime(o.time), eventTime(o.date));
      list.push({
        id: `order-${o.id || o.orderNo}-${o.status || ''}`,
        title: `訂單${STATUS_LABEL[String(o.status || '')] || o.status || ''}`,
        detail: `取餐號 ${o.pickupNo || o.orderNo}・$${o.total ?? ''}`,
        at, tab: 'service',
      });
    }
    for (const r of cancelRequests) {
      list.push({ id: `cancel-${r.id}-${r.status}`, title: `取消申請：${CANCEL_REQUEST_LABEL[r.status] || r.status}`, detail: `取餐號 ${r.pickupNo || r.orderNo || ''}`, at: eventTime(r.createdAt), tab: 'service' });
    }
    if (legacyCard?.transferred) {
      list.push({ id: 'legacy-transfer', title: '舊集點卡已轉移', detail: `${legacyCard.stamps ?? 0} 章 = ${legacyCard.points ?? 0} 點`, at: eventTime(legacyCard.transferredAt), tab: 'points' });
    }
    if (qrScannedAt) list.push({ id: `qr-scan-${qrScannedAt}`, title: '店員已掃描會員碼', detail: '結帳完成後點數自動入帳', at: qrScannedAt, tab: 'qr' });
    if (qrUsedAt) list.push({ id: `qr-used-${qrUsedAt}`, title: '會員碼已核銷', detail: '點數入帳請看點數紀錄', at: qrUsedAt, tab: 'points' });
    return list.filter((e) => e.at > 0).sort((a, b) => b.at - a.at).slice(0, 10);
  })();
  const unreadNotices = profile ? noticeEvents.filter((e) => e.at > noticesSeenAt).length : 0;
  const openNotices = () => {
    setNoticesOpen(true);
    void refreshMember();
    const seenAt = Date.now();
    setNoticesSeenAt(seenAt);
    if (profile?.userId) { try { localStorage.setItem(noticesSeenKey(profile.userId), String(seenAt)); } catch { /* ignore */ } }
  };

  return (
    <main className="liffv2" ref={mainRef}>
      <style>{CSS}</style>
      {tab === 'home' && (
        <header className="homeStickyHeader">
          <div className="homeBrandGroup">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="homeBrandLogo" src={OMG_LOGO} alt="OMG On My Gelato" />
            <div className="homeBrandText">
              <strong>OMG! GELATO</strong>
              <span>義式冰淇淋專賣店</span>
            </div>
          </div>
          <button
            type="button"
            className="homeBellBtn"
            aria-label={unreadNotices ? `事件通知，${unreadNotices} 封未讀` : '事件通知'}
            onClick={openNotices}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9" />
              <path d="M10 20a2.2 2.2 0 0 0 4 0" />
            </svg>
            {unreadNotices > 0 && (
              <span className="homeBellBadge">{unreadNotices > 9 ? '9+' : unreadNotices}</span>
            )}
          </button>
        </header>
      )}
      {status && <div className="notice"><p>{status}</p>{needsLogin && <button className="loginBtn" onClick={manualLogin}>使用 LINE 登入</button>}</div>}
      {toast && <div className="toast">{toast}</div>}
      {noticesOpen && (
        <div className="sheetWrap" onClick={() => setNoticesOpen(false)}>
          <div className="sheet noticeSheet" role="dialog" aria-modal="true" aria-label="事件通知" onClick={(e) => e.stopPropagation()}>
            <div className="sheetHandle" aria-hidden="true" />
            <h2>事件通知</h2>
            <p className="muted">最新 10 封・完整紀錄在點數紀錄與我的訂單</p>
            <div className="sheetBody">
              {!profile ? <p className="muted center">登入 LINE 後顯示掃描、入點與訂單動態。</p>
                : noticeEvents.length ? noticeEvents.map((e) => (
                  <button key={e.id} type="button" className="noticeItem" onClick={() => { setNoticesOpen(false); setTab(e.tab); }}>
                    <span className="noticeItemBody"><strong>{e.title}</strong><span className="muted">{e.detail}</span></span>
                    <span className="noticeTime">{formatEventTime(e.at)}</span>
                  </button>
                )) : <p className="muted center">目前沒有事件動態。</p>}
            </div>
            <div className="sheetFooter">
              <button className="btn big sheetCancel" onClick={() => setNoticesOpen(false)}>關閉</button>
            </div>
          </div>
        </div>
      )}
      {submitting && (
        <div className="submittingWrap" role="alertdialog" aria-live="assertive" aria-label="訂單正在送出">
          <div className="submittingCard">
            <span className="spinner" aria-hidden="true" />
            <p className="submittingTitle">正在送出，請稍候</p>
            <p className="muted">勿重新下單，購物車暫時不能修改</p>
          </div>
        </div>
      )}
      {orderSuccess && (
        <div className="sheetWrap" role="dialog" aria-label="訂單送出成功">
          <div className="sheet successSheet">
            <div className="sheetHandle" />
            <p className="kicker">ORDER SENT</p>
            <h2 className="successTitle">成功送出訂單</h2>
            <p className="muted">取餐號碼</p>
            <p className="successPickup">{orderSuccess.pickupNo || '—'}</p>
            <p className="muted">{orderSuccess.pickupLabel}{orderSuccess.points > 0 ? `・現場付款後回饋 ${orderSuccess.points} 點` : ''}</p>
            <p className="successHint">{orderSuccess.inClient ? '訂單小卡已傳送到聊天室' : '訂單已送出，可在服務頁查看狀態'}</p>
            {orderSuccess.inClient && closeCountdown > 0 && <p className="muted">{closeCountdown} 秒後自動回到聊天室看小卡</p>}
            <div className="sheetFooter">
              {orderSuccess.inClient && <button className="btn primary big" onClick={closeToChat}>回聊天室看小卡</button>}
              <button className="btn big sheetCancel" onClick={() => { cancelAutoClose(); setOrderSuccess(null); setTab('service'); }}>查看訂單</button>
            </div>
          </div>
        </div>
      )}

      {tab === 'home' && (
        <section className="homeSection homeAppPage">
          <div className="homeStatusBanner" role="status">
            <div className="homeStatusLeft">
              <span
                className={`statusDot ${
                  !hoursLoaded
                    ? 'dotLoading'
                    : shop.kind === 'open'
                      ? 'dotOpen'
                      : shop.kind === 'before-open'
                        ? 'dotSoon'
                        : shop.kind === 'after-close' || shop.kind === 'unknown'
                          ? 'dotClosed'
                          : 'dotPaused'
                }`}
                aria-hidden="true"
              />
              <div className="homeStatusText">
                <strong>{!hoursLoaded ? '確認營業時間中…' : shop.label}</strong>
                {hoursLoaded && shop.detail && <span>{shop.detail}</span>}
              </div>
            </div>
            <span className="homePayBadge">
              {linePayEnabled ? 'LINE Pay / 現場付款' : '現場付款'}
            </span>
          </div>

          <nav className="homeSegment" aria-label="點餐分類">
            <button
              type="button"
              onClick={() => document.getElementById('omg-flavors')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              今日口味
            </button>
            <button
              type="button"
              onClick={() => document.getElementById('omg-order')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              線上點餐
            </button>
            {cart.length > 0 && (
              <button
                type="button"
                className="is-cart"
                onClick={() => document.getElementById('omg-cart')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                購物車 ({cart.reduce((sum, i) => sum + i.qty, 0)})
              </button>
            )}
          </nav>

          <div className="homeBlockHead" id="omg-flavors">
            <h2>今日口味</h2>
            {flavorsLoaded && flavors.length > 0 && (
              <span className="homeCountPill">
                {flavors.filter((f) => !(f.soldOut && shop.isOpen)).length} 款供應中
              </span>
            )}
          </div>

          <div className="homeFlavorCard">
            {!flavorsLoaded ? (
              <p className="muted" style={{ margin: 0 }}>確認今日口味中…</p>
            ) : flavors.length ? (
              <div className="homeFlavorGrid">
                {flavors.map((f) => {
                  const isSoldOut = f.soldOut && shop.isOpen;
                  return (
                    <span key={f.id} className={`homeFlavorTag ${isSoldOut ? 'is-soldout' : ''}`}>
                      {f.name}
                      {isSoldOut ? '・售完' : ''}
                    </span>
                  );
                })}
              </div>
            ) : (
              <p className="muted" style={{ margin: 0 }}>今日口味尚未上架</p>
            )}
          </div>

          <div className="homeBlockHead" id="omg-order">
            <h2>線上點餐</h2>
            <span className="homeSubNote">點擊品項選擇口味</span>
          </div>

          <div className="homeProductList">
            {products.map((p) => (
              <button
                key={p.id}
                type="button"
                className="homeProductCard"
                disabled={submitting}
                aria-label={`${p.name}，點此選口味`}
                onClick={() => {
                  setPicking(p);
                  setPicked([]);
                }}
              >
                {p.label && <span className="homeProductBadge">{p.label}</span>}
                <span className="homeProductMedia">
                  <ProductPhoto
                    key={`${p.id}:${p.imageUrl}`}
                    product={p}
                    imgClassName="productPhoto"
                    placeholderClassName="productPlaceholder"
                  />
                </span>

                <span className="homeProductBody">
                  <span className="homeProductTop">
                    <strong className="homeProductName">{p.name}</strong>
                    <span className="homeProductPrice">${p.price}</span>
                  </span>

                  <span className="homeProductDesc">
                    {p.desc || flavorNeedLabel(p)}
                    {p.grams > 0 ? <>・<strong className="grams">{p.grams}g ±</strong></> : ''}
                    {p.note ? `・${p.note}` : ''}
                  </span>

                  <span className="homeProductFoot">
                    {p.points > 0 ? (
                      <span className="homePointsTag">回饋 {p.points} 點</span>
                    ) : (
                      <span />
                    )}
                    <span className="homePickPill">
                      {p.name.includes('雙重奏') ? '搭配口味' : p.name.includes('分享盒') ? '組裝盒子' : '選口味'} ›
                    </span>
                  </span>
                </span>
              </button>
            ))}
          </div>
          {cart.length > 0 && (
            <article className="card cartCard" id="omg-cart">
              <h3>購物車</h3>
              {cart.map((i, idx) => (
                <div key={`${i.name}-${i.flavors.join('/')}`} className="cartItem">
                  <div className="cartItemMain">
                    <span className="cartItemName">{i.name}{i.flavors.length ? <span className="muted">（{i.flavors.join(' / ')}）</span> : null}</span>
                    <strong className="amount">${i.price * i.qty}</strong>
                  </div>
                  <div className="cartItemControls">
                    <span className="qtyStepper">
                      <button type="button" className="qtyBtn" disabled={submitting} aria-label={`減少${i.name}數量`} onClick={() => changeCartQty(idx, -1)}>−</button>
                      <span className="qtyNum" aria-label={`數量 ${i.qty}`}>{i.qty}</span>
                      <button type="button" className="qtyBtn" disabled={submitting} aria-label={`增加${i.name}數量`} onClick={() => changeCartQty(idx, 1)}>+</button>
                    </span>
                    <button type="button" className="removeBtn" disabled={submitting} onClick={() => removeCartItem(idx)}>移除</button>
                  </div>
                </div>
              ))}
              <input className="input" style={{ marginTop: 12 }} value={customerNote} maxLength={120} disabled={submitting}
                onChange={(e) => setCustomerNote(e.target.value)} placeholder="給店家的備註（選填）" />
              <p className="row" style={{ marginTop: 12 }}><span className="muted">付款完成後{cartPoints > 0 ? `回饋 ${cartPoints} 點` : '集點'}</span><strong className="amount">${cartTotal}</strong></p>
            </article>
          )}
          <div className="bottomBar" role="region" aria-label="訂購狀態">
            <span className="bottomBarStatus">{cart.length > 0 ? `合計 $${cartTotal}` : !hoursLoaded ? '確認營業時間中…' : shop.kind === 'special-closed' ? '門市店休中・明日口味當天公布' : shop.kind === 'regular-closed' ? '今日公休・明日口味當天公布' : shop.kind === 'paused' ? '暫停接單中' : shop.kind === 'open' ? (shop.canOrderTomorrow ? '營業中・可訂今日/明日' : '營業中・今日可訂購') : shop.kind === 'before-open' ? (shop.canOrderToday ? '尚未營業・可預訂今日取餐' : '今日口味製作中・開店後開放') : shop.kind === 'after-close' ? (shop.canOrderTomorrow ? '今日已打烊・可預訂明日' : '今日已打烊') : shop.label}</span>
            <button type="button" className="bottomBarBtn" disabled={busy || submitting || (cart.length === 0 && hoursLoaded && !todayAvailable && !tomorrowAvailable)}
              onClick={() => cart.length > 0 ? setCheckoutOpen(true) : document.getElementById('omg-order')?.scrollIntoView({ behavior: 'smooth', block: 'start' })} aria-live="polite">
              {submitting ? '正在送出，請稍候' : cart.length > 0 ? `送出訂單・$${cartTotal}` : `點選口味（${cart.reduce((sum, i) => sum + i.qty, 0)}）`}
            </button>
          </div>
        </section>
      )}

      {tab === 'points' && (
        <section className="tabTop">
          <article className="pointsCard">
            {legacyCard?.transferred && <span className="transferWatermark" aria-hidden="true">轉移Get</span>}
            <p className="pointsKicker">MY POINTS</p>
            <div className="balanceRow"><span className="balance">{balanceLabel}</span><span className="balanceUnit">點</span></div>
            <div className="progress" role="img" aria-label={`目前進度 ${segmentPoints} / 100 點`}><span style={{ width: `${segmentPoints}%` }} /></div>
            <p className="pointsHint">{points ? `目前進度 ${segmentPoints} / 100 點` : '點數載入中…'}</p>
          </article>
          {!(legacyCard?.transferred && legacyCardDismissed) && (<>
          <h2>舊集點卡轉移</h2>
          <article className="card">
            {!profile ? (
              <p className="muted">登入 LINE 後查看轉移狀態。帶舊集點卡到門市，店員核對章數後轉入新點數，1 章 = 10 點，同一 LINE 帳號只能轉一次。</p>
            ) : legacyCard?.transferred ? (
              <>
                <p className="row"><strong>已轉移 {legacyCard.stamps ?? 0} 章 = {legacyCard.points ?? 0} 點</strong>
                  {formatTransferDate(legacyCard.transferredAt) && <span className="muted">{formatTransferDate(legacyCard.transferredAt)}</span>}</p>
                <p className="muted">舊集點卡點數已轉入目前餘額，同一 LINE 帳號只能轉一次。</p>
                <button type="button" className="btn removeLegacyBtn" onClick={() => setConfirmRemoveLegacyCard(true)}>移除這張卡片</button>
              </>
            ) : legacyCardError ? (
              <>
                <p className="muted">轉移狀態暫時無法查詢，請稍後再試，或到門市請店員協助確認。其他功能不受影響。</p>
                <button className="btn" onClick={() => void refreshMember()}>重新查詢</button>
              </>
            ) : legacyCard ? (
              <>
                <p className="muted">帶舊集點卡到門市，店員核對章數後轉入新點數，1 章 = 10 點，同一 LINE 帳號只能轉一次。</p>
                {transferScanned && transferScanned.claimExpiresAt > now ? (
                  <div className="center">
                    <p className="muted">店員已驗證，請按下方按鈕開啟集點卡給店員核對章數，截圖不算。請在 {Math.max(1, Math.ceil((transferScanned.claimExpiresAt - now) / 60000))} 分鐘內完成。</p>
                    <button className="btn primary big" onClick={openRewardCard}>開始轉移</button>
                  </div>
                ) : transferQr && transferQr.expiresAt > now ? (
                  <div className="center">
                    <img src={transferQr.dataUrl} alt="舊集點卡轉移驗證碼" width={220} height={220} />
                    <p className="muted">請店員掃描驗證・{Math.max(0, Math.ceil((transferQr.expiresAt - now) / 1000))} 秒後失效</p>
                    <button className="btn" disabled={transferQrBusy} onClick={() => void showTransferQr()}>
                      {transferQrBusy ? '產生中…' : '重新產生驗證碼'}</button>
                  </div>
                ) : (
                  <>
                    {transferQr && <p className="muted">{transferClaimExpired ? '驗證已逾時，請重新產生驗證碼後再出示給店員。' : '驗證碼已過期，請重新產生後再出示給店員。'}</p>}
                    <button className="btn primary big" disabled={transferQrBusy} onClick={() => void showTransferQr()}>
                      {transferQrBusy ? '產生中…' : '產生轉移驗證碼'}</button>
                  </>
                )}
              </>
            ) : (
              <p className="muted">轉移狀態查詢中…</p>
            )}
          </article>
          </>)}
          <h2>兌換好禮</h2>
          <div className="grid2">
          {MEMBER_REWARD_OPTIONS.map((r) => (
            <article key={r.type} className="card product rewardCard">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <span className="rewardMedia"><img className="rewardPhoto" src={rewardImage(r.type)} alt={r.title} /></span>
              <span className="rewardTag">{r.type.includes('half') || r.title.includes('半價') || r.title.includes('五折') ? '5 折' : '兌換一杯'}</span>
              <strong className="productName">{r.title}</strong>
              <span className="price">{r.pointsCost} 點</span>
              <button className="btn primary cardBtn" disabled={busy || balance < r.pointsCost} onClick={() => redeem(r.type, r.title)}>立即兌換</button>
            </article>
          ))}
          </div>
          {vouchers.length > 0 && <><h2>我的兌換券</h2>{vouchers.map(([id, v]) => (
            <article key={id} className="card">
              <p className="row voucherRow">{/* eslint-disable-next-line @next/next/no-img-element */}<img className="voucherThumb" src={rewardImage(v.title || '')} alt={v.title || '兌換券'} /><strong>{v.title}</strong><span className="muted">到店出示核銷</span></p>
              {voucherQr?.voucherId === id && voucherQr.expiresAt > now ? (
                <div className="center">
                  <img src={voucherQr.dataUrl} alt={`${v.title}核銷碼`} width={220} height={220} />
                  <p className="muted">請店員掃描核銷・{Math.max(0, Math.ceil((voucherQr.expiresAt - now) / 1000))} 秒後失效</p>
                  <button className="btn" disabled={voucherQrBusy === id} onClick={() => void showVoucherQr(id)}>重新產生核銷碼</button>
                </div>
              ) : (
                <button className="btn primary big" disabled={voucherQrBusy === id} onClick={() => void showVoucherQr(id)}>
                  {voucherQrBusy === id ? '產生中…' : '出示兌換券核銷碼'}</button>
              )}
            </article>))}</>}
          <h2>點數紀錄</h2>
          {!points ? <p className="muted">點數紀錄載入中…</p> : entries.length ? entries.map(([id, e]) => (
            <article key={id} className="card row"><span>{e.sourceLabel || e.type || '點數異動'}{e.orderNo ? `・${e.orderNo}` : ''}{e.createdAt ? <span className="muted">・{formatEventTime(eventTime(e.createdAt))}</span> : null}</span>
              <strong className={Number(e.delta) >= 0 ? 'plus' : 'minus'}>{Number(e.delta) >= 0 ? '+' : ''}{e.delta}</strong></article>
          )) : <p className="muted">尚無點數紀錄</p>}
        </section>
      )}

      {tab === 'qr' && (
        <section className="center tabTop">
          <article className="card center qrCard">
            {qr ? <img src={qr.dataUrl} alt="會員碼" width={240} height={240} /> : <p className="muted">{profile ? '會員碼產生中…' : '登入 LINE 後自動產生會員碼'}</p>}
            <p className="muted">{profile?.memberNo ? `會員編號 ${profile.memberNo}・` : ''}{qrLeft} 秒後自動刷新</p>
            {qrUsedAt ? <p className="scanPrompt">✓ 已核銷，點數入帳請看點數紀錄</p>
              : qrScannedAt ? <p className="scanPrompt">✓ 店員已掃描，結帳完成後點數自動入帳</p> : null}
            <p><strong>{balanceLabel} 點</strong></p>
            <button className="btn" onClick={() => void loadQr()}>立即刷新</button>
          </article>
          <p className="muted">出示給店員掃碼，同一碼可用於集點、兌換券核銷與取餐。</p>
        </section>
      )}

      {tab === 'service' && (
        <section className="tabTop">
          <h2>我的訂單</h2>
          {highlightOrderNo && (
            <div className="notice"><p>{orders.some((o) => String(o.orderNo) === highlightOrderNo)
              ? `已開啟訂單 ${highlightOrderNo}，下方橘框即為這筆訂單。`
              : profile ? `訂單 ${highlightOrderNo} 載入中，或不在目前帳號的訂單列表。`
              : `訂單 ${highlightOrderNo}：登入 LINE 後顯示訂單狀態。`}</p></div>
          )}
          {orders.length ? displayOrders.slice(0, 10).map((o) => {
            const isHighlighted = highlightOrderNo && String(o.orderNo) === highlightOrderNo;
            const paid = o.paymentStatus === 'paid' || o.payment === '已付款';
            const cancelReq = cancelRequests.find((r) => String(r.orderNo) === String(o.orderNo) || (o.id && r.orderId === o.id));
            const cancelPending = cancelReq?.status === 'pending';
            return (
            <article key={String(o.id || o.orderNo)} id={`order-${o.orderNo}`} className={`card orderCard ${isHighlighted ? 'highlight' : ''}`}>
              <p className="row orderCardHead"><strong className="pickupNo">取餐號：{o.pickupNo || o.orderNo}</strong><span className={`statusPill ${cancelPending ? 'cancelPending' : STATUS_TONE[String(o.status || '')] || 'wait'}`}>{cancelPending ? '取消申請中' : STATUS_LABEL[String(o.status || '')] || o.status}</span></p>
              {o.orderNo ? <p className="muted orderMeta">訂單編號 {o.orderNo}</p> : null}
              {formatOrderDateTime(o) ? <p className="muted orderMeta">下單時間 {formatOrderDateTime(o)}</p> : null}
              {pickupInfoLabel(o) ? <p className="orderInfo">訂單資訊&nbsp;&nbsp;{pickupInfoLabel(o)}</p> : null}
              {(o.items || []).map((i, idx) => (
                <div key={idx} className="orderItem">
                  <p className="row"><span>{i.name}</span><span>×{i.qty ?? 1}</span></p>
                  {i.flavorDisplay ? <p className="muted orderFlavor">（{i.flavorDisplay}）</p> : null}
                </div>
              ))}
              <p className="row orderFoot"><span>{paid ? (o.paymentMethod === 'LINE_PAY' ? '已付款・LINE Pay' : '已付款') : (o.paymentStatus === 'processing' || o.payment === '付款處理中') ? 'LINE Pay 付款處理中' : o.paymentMethod === 'LINE_PAY' ? 'LINE Pay 未付款' : '現場付款'}</span><strong className="orderTotal">${o.total}</strong></p>
              {!paid && (o.paymentStatus === 'processing' || o.payment === '付款處理中') && !cancelPending ? <p className="muted">付款結果還沒確定，暫時無法申請取消，也請不要重複付款。狀態確定後：已付款可在這張訂單卡申請取消（同意後退款），未付款／付款失敗也可在此申請；若等了一段時間都沒變，請直接聯絡店家查詢。</p> : null}
              {!paid && o.paymentStatus !== 'processing' && o.payment !== '付款處理中' && o.paymentMethod === 'LINE_PAY' && !linePayEnabled ? <p className="muted">線上金流目前關閉，這筆訂單請到店現場付款。</p> : null}
              {cancelPending ? <p className="muted">取消申請已送出，等待店家核准；核准前訂單還沒有取消，結果會顯示在這張訂單卡。</p> : cancelReq ? <p className="muted">取消申請：<strong>{CANCEL_REQUEST_LABEL[cancelReq.status] || cancelReq.status}</strong>{cancelReq.decisionNote ? `・${cancelReq.decisionNote}` : ''}</p> : null}
              {!paid && o.paymentStatus !== 'processing' && o.payment !== '付款處理中' && linePayEnabled && profile
                && ['', 'waiting', 'waiting_accept', 'pending', 'accepted', 'preparing'].includes(String(o.status || '')) && (
                <button className="btn" disabled={busy} onClick={() => { setBusy(true); startLinePay(String(o.orderNo || '')).then((done) => { if (done) void refreshMember(); }).catch((payError) => { showToast(payError instanceof Error && payError.message ? payError.message : 'LINE Pay 尚未完成，請稍後再試'); void refreshMember(); }).finally(() => setBusy(false)); }}>用 LINE Pay 付款</button>
              )}
              {o.paymentStatus !== 'processing' && o.payment !== '付款處理中'
                && ['', 'waiting', 'waiting_accept', 'pending', 'accepted', 'preparing'].includes(String(o.status || ''))
                && !cancelRequests.some((r) => r.status === 'pending' && (String(r.orderNo) === String(o.orderNo) || (o.id && r.orderId === o.id))) && (
                <>
                  <p className="muted">店家確認同意後才會取消{paid ? '並退款' : ''}，結果顯示在這張訂單卡。</p>
                  <button className="btn danger" disabled={chatBusy || !profile} onClick={() => requestCancelOrder(o)}>申請取消這筆訂單</button>
                </>)}
            </article>
            );
          }) : <p className="muted">尚無訂單</p>}
          <h2>與店家對話</h2>
          <article className="card" id="store-chat">
            <p className="muted">有問題直接在這裡傳訊息給店家。</p>
            <div className="chatBox" ref={chatBoxRef}>
              {chatMessages.filter((m) => !m.cancelRequestId && !/取消訂單|申請取消|取消申請/.test(m.text || '')).length ? chatMessages.filter((m) => !m.cancelRequestId && !/取消訂單|申請取消|取消申請/.test(m.text || '')).map((m) => (
                <div key={m.id} className={`chatRow ${m.sender === 'customer' ? 'mine' : 'theirs'}`}>
                  <div className={`chatBubble ${m.sender}`}>
                    {m.sender === 'store' && <span className="chatFrom">店家</span>}
                    {m.text}
                  </div>
                </div>
              )) : <p className="muted chatEmpty">{profile ? '還沒有訊息。' : '登入 LINE 後可以傳訊息給店家。'}</p>}
            </div>
            <div className="chatInputRow">
              <input className="input chatInput" value={chatInput} maxLength={500}
                placeholder={profile ? '傳訊息給店家…' : '登入 LINE 後傳訊息'}
                disabled={!profile}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void sendChat(chatInput); }} />
              <button className="btn primary chatSend" disabled={chatBusy || !profile || !chatInput.trim()} onClick={() => void sendChat(chatInput)}>
                {chatBusy ? '送出中…' : '送出'}</button>
            </div>
          </article>
          <h2>許願池</h2>
          <article className="card">
            <input className="input" value={wish} onChange={(e) => setWish(e.target.value)} placeholder="想吃什麼口味？" maxLength={40} />
            <button className="btn primary big" disabled={busy || !wish.trim()} onClick={submitWish}>送出許願</button>
          </article>
          <h2>門市資訊</h2>
          <article className="card"><p>宜蘭縣羅東鎮大新里和平路 79 號</p><p className="muted">{hoursLoaded ? `${shop.label}・${shop.detail}` : '確認營業狀態中…'}</p></article>
        </section>
      )}


      {tab === 'member' && (
        <section className="memberAppPage">
          <header className="appStickyHeader">
            <h1 className="appStickyTitle">會員中心</h1>
          </header>

          <article className="walletHero">
            <div className="walletTop">
              <div className="walletUser">
                {profile?.pictureUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img className="walletAvatar" src={profile.pictureUrl} alt="" width={52} height={52} />
                ) : (
                  <div className="walletAvatarFallback">{(profile?.displayName || 'M').slice(0, 1)}</div>
                )}
                <div className="walletMeta">
                  <h2>{profile?.displayName || 'OMG 會員'}</h2>
                  <p>{profile?.memberNo ? `NO. ${profile.memberNo}` : '歡迎加入 On My Gelato'}</p>
                </div>
              </div>
              <button type="button" className="walletQrPill" onClick={() => setTab('qr')}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="3" width="7" height="7" rx="1" />
                  <rect x="14" y="3" width="7" height="7" rx="1" />
                  <rect x="3" y="14" width="7" height="7" rx="1" />
                  <path d="M14 14h3v3h-3zM20 14v3M14 20h6" />
                </svg>
                <span>會員碼</span>
              </button>
            </div>

            <div className="walletStats">
              <button type="button" className="walletStatItem" onClick={() => setTab('points')}>
                <strong>{balanceLabel}</strong>
                <span>目前點數</span>
              </button>
              <div className="walletStatDivider" />
              <button type="button" className="walletStatItem" onClick={() => setTab('points')}>
                <strong>{vouchers.length}</strong>
                <span>兌換券</span>
              </button>
              <div className="walletStatDivider" />
              <button type="button" className="walletStatItem" onClick={() => setTab('service')}>
                <strong>{orders.length}</strong>
                <span>歷史訂單</span>
              </button>
            </div>
          </article>

          <div className="iosGroupLabel">帳號與權益</div>
          <div className="iosGroup">
            <button type="button" className="iosRow" onClick={() => setProfileSheetOpen(true)}>
              <span className="iosRowLeft">
                <span className="iosIconBadge">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="8" r="4" />
                    <path d="M4 20a8 8 0 0 1 16 0" />
                  </svg>
                </span>
                <span className="iosRowText">
                  <strong>編輯個人資料</strong>
                  <small>
                    {memberForm.surname.trim() && memberForm.title
                      ? `${memberForm.surname.trim()}${memberForm.title}・${memberForm.phone || '未填手機'}`
                      : '填寫姓氏、稱謂、手機與生日'}
                  </small>
                </span>
              </span>
              <span className="iosRowRight">
                {profileReward.claimed ? (
                  <span className="iosTagDone">已完成</span>
                ) : (
                  <span className="iosTagReward">+{profileReward.points} 點</span>
                )}
                <span className="iosChevron" aria-hidden="true">›</span>
              </span>
            </button>

            <button type="button" className="iosRow" onClick={() => setTab('qr')}>
              <span className="iosRowLeft">
                <span className="iosIconBadge">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="7" height="7" rx="1" />
                    <rect x="14" y="3" width="7" height="7" rx="1" />
                    <rect x="3" y="14" width="7" height="7" rx="1" />
                    <path d="M14 14h3v3h-3zM20 14v3M14 20h6" />
                  </svg>
                </span>
                <span className="iosRowText">
                  <strong>門市會員碼</strong>
                  <small>現場結帳集點、核銷兌換券、取餐</small>
                </span>
              </span>
              <span className="iosRowRight">
                <span className="iosChevron" aria-hidden="true">›</span>
              </span>
            </button>
          </div>

          <div className="iosGroupLabel">關於與條款</div>
          <div className="iosGroup">
            <button type="button" className="iosRow" onClick={() => setTermsOpen(true)}>
              <span className="iosRowLeft">
                <span className="iosIconBadge">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <path d="M14 2v6h6M8 13h8M8 17h5" />
                  </svg>
                </span>
                <span className="iosRowText">
                  <strong>會員使用說明與隱私權聲明</strong>
                  <small>點數規則、舊卡轉移、取消與退款</small>
                </span>
              </span>
              <span className="iosRowRight">
                <span className="iosChevron" aria-hidden="true">›</span>
              </span>
            </button>
          </div>
        </section>
      )}

      {confirmRemoveLegacyCard && (
        <div className="confirmWrap" onClick={() => setConfirmRemoveLegacyCard(false)}>
          <div className="confirmCard" role="dialog" aria-modal="true" aria-label="確認移除已轉移卡片" onClick={(e) => e.stopPropagation()}>
            <h2>移除這張卡片？</h2>
            <p className="muted">移除後此卡片不再顯示，點數不受影響，仍保留在目前餘額中。</p>
            <div className="confirmActions">
              <button type="button" className="btn confirmCancel" onClick={() => setConfirmRemoveLegacyCard(false)}>取消</button>
              <button type="button" className="btn primary confirmRemove" onClick={() => {
                if (profile?.userId) {
                  try { localStorage.setItem(legacyCardDismissedKey(profile.userId), '1'); } catch { /* 存不進去仍先關閉本次顯示 */ }
                }
                setLegacyCardDismissed(true);
                setConfirmRemoveLegacyCard(false);
                showToast('已移除，之後不再顯示');
              }}>確認移除</button>
            </div>
          </div>
        </div>
      )}


      {profileSheetOpen && (
        <div className="sheetWrap" onClick={() => { if (!savingProfile) setProfileSheetOpen(false); }}>
          <div className="sheet sheetAnimate" role="dialog" aria-modal="true" aria-label="編輯個人資料" onClick={(e) => e.stopPropagation()}>
            <div className="sheetHandle" aria-hidden="true" />
            <div className="termsSheetHead">
              <h2>編輯個人資料</h2>
              <button type="button" className="termsCloseBtn" aria-label="關閉" onClick={() => setProfileSheetOpen(false)}>×</button>
            </div>

            <div className="sheetBody" style={{ maxHeight: '65vh', overflowY: 'auto' }}>
              {profileReward.claimed ? (
                <p className="muted" style={{ marginTop: 0 }}>個人資料已完成，回饋點數已領取。</p>
              ) : (
                <p className="muted" style={{ marginTop: 0 }}>
                  填寫完成送 <strong>{profileReward.points} 點</strong>
                  {missingFields.length > 0 ? `（還差：${missingFields.join('、')}）` : '，按儲存即可領取'}
                </p>
              )}

              <label className="fieldLabel">
                姓氏
                <input className="input" value={memberForm.surname} maxLength={4} placeholder="只填姓氏，例：陳"
                  onChange={(e) => setMemberForm((f) => ({ ...f, surname: e.target.value }))} />
              </label>

              <div className="fieldLabel">
                稱謂
                <div className="chips" style={{ marginTop: 6 }}>
                  {['先生', '小姐'].map((t) => (
                    <button key={t} type="button" aria-pressed={memberForm.title === t}
                      className={`chip btnChip ${memberForm.title === t ? 'sel' : ''}`}
                      onClick={() => setMemberForm((f) => ({ ...f, title: t }))}>
                      {t}
                    </button>
                  ))}
                </div>
                {memberForm.surname.trim() && memberForm.title ? <p className="muted" style={{ margin: '8px 0 0', fontWeight: 400 }}>店家會稱呼您：{memberForm.surname.trim()}{memberForm.title}</p> : null}
              </div>

              <label className="fieldLabel">
                手機
                <input className="input" value={memberForm.phone} inputMode="tel" maxLength={20} placeholder="09xxxxxxxx"
                  onChange={(e) => setMemberForm((f) => ({ ...f, phone: e.target.value }))} />
              </label>

              <label className="fieldLabel">
                生日
                <input className="input" type="date" value={memberForm.birthday}
                  onChange={(e) => setMemberForm((f) => ({ ...f, birthday: e.target.value }))} />
              </label>

              <label className="fieldLabel">
                Email（選填）
                <input className="input" type="email" value={memberForm.email} maxLength={120} placeholder="選填"
                  onChange={(e) => setMemberForm((f) => ({ ...f, email: e.target.value }))} />
              </label>
            </div>

            <button type="button" className="btn primary big" style={{ marginTop: 12 }}
              disabled={savingProfile || !profile}
              onClick={async () => { if (await saveMemberProfile()) setProfileSheetOpen(false); }}>
              {savingProfile ? '儲存中…' : profileReward.claimed ? '儲存個人資料' : `儲存並領取 ${profileReward.points} 點`}
            </button>
            <p className="termsHint">儲存即表示您同意<button type="button" className="termsInlineLink" onClick={() => setTermsOpen(true)}>《會員使用說明與隱私權聲明》</button></p>
          </div>
        </div>
      )}

      {termsOpen && (
        <div className="sheetWrap" onClick={() => { if (termsAgreed) closeMemberNotice(); }}>
          <div className="sheet" role="dialog" aria-modal="true" aria-label="會員使用說明與隱私權聲明" onClick={(e) => e.stopPropagation()}>
            <div className="sheetHandle" aria-hidden="true" />
            <div className="termsSheetHead">
              <h2>會員使用說明與隱私權聲明</h2>
              {termsAgreed && <button type="button" className="termsCloseBtn" aria-label="關閉" onClick={closeMemberNotice}>×</button>}
            </div>
            <div className="sheetBody termsSheetBody">
              {MEMBER_TERMS.map((item) => (
                <section key={item.title} className="termsBlock"><h3>{item.title}</h3><p>{item.body}</p></section>
              ))}
              <footer className="termsMeta"><strong>On My Gelato</strong><span>宜蘭縣羅東鎮大新里和平路 79 號</span><span>最後更新：2026 年 12 月</span></footer>
            </div>
            <button type="button" className="btn primary big" style={{ marginTop: 12 }} onClick={termsAgreed ? closeMemberNotice : handleAgreeTerms}>{termsAgreed ? '我知道了' : '我已閱讀並同意'}</button>
          </div>
        </div>
      )}

      {checkoutOpen && cart.length > 0 && (
        <div className="sheetWrap" onClick={() => { if (!submitting) setCheckoutOpen(false); }}>
          <div className={`sheet ${paymentMethod === 'LINE_PAY' ? 'payLine' : 'payOnsite'}`} role="dialog" aria-modal="true" aria-label="確認訂單與取餐時間" onClick={(e) => e.stopPropagation()}>
            <div className="sheetHandle" aria-hidden="true" />
            <h2>確認訂單</h2>
            <div className="sheetBody">
              <div className="orderList">
                {cart.map((i, idx) => <p key={idx} className="row"><span>{i.name}{i.flavors.length ? `（${i.flavors.join(' / ')}）` : ''}×{i.qty}</span><strong className="amount">${i.price * i.qty}</strong></p>)}
                <p className="row"><span className="muted">付款完成後{cartPoints > 0 ? `回饋 ${cartPoints} 點` : '集點'}</span><strong className="amount">合計 ${cartTotal}</strong></p>
              </div>
              {customerNote.trim() && <p className="muted">備註：{customerNote.trim()}</p>}
              <h3 style={{ marginTop: 18 }}>付款方式</h3>
              <div className="pickupTabs" role="radiogroup" aria-label="付款方式">
                <button type="button" disabled={submitting} className={`pickupTab ${paymentMethod === 'ONSITE_CASH' ? 'sel' : ''}`} onClick={() => setPaymentMethod('ONSITE_CASH')}>現場付款</button>
                {linePayEnabled && <button type="button" disabled={submitting || !profile} className={`pickupTab ${paymentMethod === 'LINE_PAY' ? 'sel' : ''}`} onClick={() => setPaymentMethod('LINE_PAY')}>LINE Pay{!profile ? '・需登入' : ''}</button>}
              </div>
              <h3 style={{ marginTop: 18 }}>選擇取餐時間</h3>
              <div className="pickupTabs">
                <button type="button" disabled={!todayAvailable || submitting}
                  className={`pickupTab ${pickupDay === 'today' && todayAvailable ? 'sel' : ''}`}
                  onClick={() => { setPickupDay('today'); setPickupSlot(''); }}>
                  今天{todayAvailable ? '' : `・${shop.kind === 'special-closed' ? '今日店休' : shop.kind === 'regular-closed' ? '今日公休' : shop.kind === 'paused' ? '暫停接單' : shop.kind === 'before-open' ? '製作中' : shop.kind === 'after-close' ? '已打烊' : '無可選時段'}`}
                </button>
                <button type="button" disabled={!tomorrowAvailable || submitting}
                  className={`pickupTab ${pickupDay === 'tomorrow' && tomorrowAvailable ? 'sel' : ''}`}
                  onClick={() => { setPickupDay('tomorrow'); setPickupSlot(''); }}>
                  {tomorrowAvailable ? '明天' : tomorrowUnavailableReason}
                </button>
              </div>
              <div className="slotGrid">
                {immediateAvailable && (
                  <button type="button" disabled={submitting} className={`slot immediate ${pickupSlot === 'immediate' ? 'sel' : ''}`}
                    onClick={() => setPickupSlot('immediate')}>⚡ 立即取餐</button>
                )}
                {slots.map(({ slot, disabled }) => (
                  <button key={slot} type="button" disabled={disabled || submitting}
                    className={`slot ${pickupSlot === slot ? 'sel' : ''}`}
                    onClick={() => setPickupSlot(slot)}>{slot}</button>
                ))}
                {!slots.length && !immediateAvailable && <p className="muted slotEmpty">{pickupDay === 'tomorrow' ? tomorrowUnavailableReason : todayUnavailableReason}</p>}
              </div>
              {(pickupLabel || selectedDayAvailable) && <p className="muted">{pickupLabel ? `已選：${pickupLabel}取餐` : '請點選上方時段，選好才能確認送出'}</p>}
            </div>
            <div className="sheetFooter">
              <button className="btn primary big" disabled={busy || submitting || !pickupSlot} onClick={() => { if (!submittingRef.current) setConfirmSubmitOpen(true); }} aria-live="polite">
                {submitting ? <><span className="spinner small" aria-hidden="true" />正在送出，請稍候，勿重新下單</>
                  : pickupSlot ? `${paymentMethod === 'LINE_PAY' ? '確認送出並用 LINE Pay 付款' : '確認送出'}・${pickupLabel}取餐・$${cartTotal}` : selectedDayAvailable ? '請先選擇取餐時間' : pickupDay === 'tomorrow' ? tomorrowUnavailableReason : todayUnavailableReason}</button>
              <button className="btn big sheetCancel" disabled={submitting} onClick={() => setCheckoutOpen(false)}>返回修改</button>
            </div>
          </div>
        </div>
      )}

      {confirmSubmitOpen && cart.length > 0 && (
        <div className="confirmWrap" onClick={() => { if (!submitting) setConfirmSubmitOpen(false); }}>
          <div className={`confirmCard ${paymentMethod === 'LINE_PAY' ? 'payLine' : 'payOnsite'}`} role="dialog" aria-modal="true" aria-label="確認送出訂單" onClick={(e) => e.stopPropagation()}>
            <h2>確認送出訂單？</h2>
            <p className="muted">按下後訂單即送出</p>
            <div className="confirmSummary">
              <p className="row"><span className="muted">取餐時間</span><strong>{pickupDay === 'tomorrow' ? '明天' : '今天'} {pickupDateKey.replaceAll('-', '/')} {pickupSlot === 'immediate' ? '立即取餐' : pickupSlot}</strong></p>
              {cart.map((i, idx) => <p key={idx} className="row"><span>{i.name}{i.flavors.length ? `（${i.flavors.join(' / ')}）` : ''}×{i.qty}</span><strong className="amount">${i.price * i.qty}</strong></p>)}
              <p className="row"><span className="muted">付款方式</span><strong>{paymentMethod === 'LINE_PAY' ? 'LINE Pay' : '現場付款'}</strong></p>
              <p className="row confirmTotal"><span>合計</span><strong className="amount">${cartTotal}</strong></p>
            </div>
            <div className="confirmActions">
              <button type="button" className="btn confirmCancel" disabled={submitting} onClick={() => setConfirmSubmitOpen(false)}>取消</button>
              <button type="button" className="btn primary" disabled={busy || submitting} onClick={() => { if (!submittingRef.current) void submitOrder(); }} aria-live="polite">
                {submitting ? <><span className="spinner small" aria-hidden="true" />正在送出…</> : paymentMethod === 'LINE_PAY' ? '確認送出，前往付款' : '確認送出'}
              </button>
            </div>
          </div>
        </div>
      )}

      {picking && (
        <div className="sheetWrap" onClick={() => setPicking(null)}>
          <div className="sheet" role="dialog" aria-modal="true" aria-label={`選擇${picking.name}口味`} onClick={(e) => e.stopPropagation()}>
            <div className="sheetHandle" aria-hidden="true" />
            <div className="sheetTitleRow"><ProductPhoto key={`${picking.id}:${picking.imageUrl}`} product={picking} imgClassName="sheetThumb" placeholderClassName="sheetThumb productPlaceholder" /><div className="sheetTitleText"><h2>{picking.name}</h2><p className="muted">{picking.grams > 0 ? <><strong className="grams">{picking.grams}g ±</strong>・</> : ''}{flavorNeedLabel(picking)}{picking.flavorMax !== 0 ? `（已選 ${picked.length}）` : ''}</p></div></div>
            <div className="sheetBody">
              {picking.flavorMax === 0 ? (
                <div className="sheetEmpty"><strong>{picking.desc || '免選口味'}</strong><p className="muted">按下方加入購物車。</p></div>
              ) : !flavorsLoaded ? (
                <div className="sheetEmpty"><strong>確認今日口味中…</strong><p className="muted">請稍候一下。</p></div>
              ) : flavors.length ? (
                <div className="chips">{flavors.map((f) => (
                  <button key={f.id} disabled={f.soldOut} className={`chip btnChip ${picked.includes(f.name) ? 'sel' : ''}`} onClick={() => toggleFlavor(f.name)}>
                    {f.name}{picked.filter((x) => x === f.name).length > 1 ? ` ×${picked.filter((x) => x === f.name).length}` : ''}{f.soldOut ? '・售完' : ''}
                  </button>))}</div>
              ) : (
                <div className="sheetEmpty">
                  <strong>今日口味尚未上架</strong>
                  <p className="muted">請稍後再試，或到店詢問今日口味。</p>
                </div>
              )}
              {picking.flavorMax !== 0 && flavors.length > 0 && flavors.every((f) => f.soldOut) && (
                <p className="muted sheetSoldOutNote">今日口味已全數售完，請稍後再試。</p>
              )}
            </div>
            <div className="sheetFooter">
              <button className="btn primary big" disabled={picking.flavorMax !== 0 && (!flavorsLoaded || !flavors.some((f) => !f.soldOut) || picked.length < picking.flavorMin || (picking.flavorMax !== null && picked.length > picking.flavorMax))}
                onClick={() => { addToCart({ productId: picking.id, name: picking.name, price: picking.price, qty: 1, flavors: picked, points: picking.points }); setPicking(null); }}>
                {picking.flavorMax === 0 ? `加入購物車・$${picking.price}` : !flavorsLoaded ? '確認今日口味中…' : flavors.length ? `加入購物車・$${picking.price}` : '今日口味尚未上架，請稍後再試'}</button>
              <button className="btn big sheetCancel" onClick={() => setPicking(null)}>取消</button>
            </div>
          </div>
        </div>
      )}

      {!picking && !checkoutOpen && (() => {
        const activeNav = tab === 'home' ? homeNav : tab === 'qr' ? 'member' : tab;
        const goHome = () => { setHomeNav('home'); setTab('home'); requestAnimationFrame(() => document.querySelector('.liffv2')?.scrollTo({ top: 0, behavior: 'smooth' })); };
        const goOrder = () => { setHomeNav('order'); setTab('home'); setTimeout(() => document.getElementById('omg-order')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60); };
        const item = (key: 'home' | 'points' | 'service' | 'member', label: string, onClick: () => void) => (
          <button key={key} type="button" aria-label={label} aria-current={activeNav === key ? 'page' : undefined}
            className={`nav-btn ${activeNav === key ? 'is-active' : ''}`} onClick={onClick}>
            <NavIcon tab={key} /><span className="nav-label">{label}</span><span className="active-dot" />
          </button>
        );
        return (
          <nav className="liff-bottom-nav" aria-label="主導覽列">
            {item('home', '首頁', goHome)}
            {item('points', '點數兌換', () => setTab('points'))}
            <button type="button" aria-label="線上點餐" aria-current={activeNav === 'order' ? 'page' : undefined}
              className={`nav-center-btn ${activeNav === 'order' ? 'is-active' : ''}`} onClick={goOrder}>
              <span className="gelato-badge"><img src={OMG_LOGO} alt="線上點餐" className="gelato-img" /></span>
              <span className="nav-label">線上點餐</span>
            </button>
            {item('service', '服務', () => setTab('service'))}
            {item('member', '會員中心', () => { closeMemberNotice(); setTab('member'); })}
          </nav>
        );
      })()}
    </main>
  );
}

const CSS = `
html,body{background:#f6f5f0}
.liffv2{--ink:#1f2925;--forest:#173f35;--terracotta:#d96f3d;--paper:#f6f5f0;--mist:#e8ebe5;--soft:0 8px 30px rgba(31,41,37,.08);box-sizing:border-box;max-width:430px;margin:0 auto;padding:20px 18px calc(190px + env(safe-area-inset-bottom));background:var(--paper);color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Noto Sans TC",sans-serif;height:100vh;height:100svh;overflow-y:auto;overscroll-behavior-y:none;-webkit-overflow-scrolling:touch;scrollbar-width:none;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.liffv2 *{box-sizing:border-box}
.liffv2 button,.liffv2 input,.liffv2 select{font:inherit}
.liffv2 button{-webkit-tap-highlight-color:transparent;min-height:44px}
.liffv2 button:focus-visible,.liffv2 input:focus-visible,.liffv2 select:focus-visible{outline:2px solid var(--terracotta);outline-offset:2px}
.pageHead{margin-bottom:6px;background:transparent;color:var(--ink);padding:4px 2px 0}
.pageHeadRow{display:flex;align-items:center;gap:12px}
.kicker{font-size:12px;letter-spacing:.2em;color:#eda27a;font-weight:700;margin:0;white-space:nowrap}
.liffv2 h2{font-size:18px;font-weight:800;margin:24px 0 12px;line-height:1.3;color:var(--ink)}
.liffv2 h3{font-size:16px;font-weight:800;margin:0 0 8px;line-height:1.35;color:var(--ink)}
.tabTop{padding-top:2px}
.tabTop>h2:first-child{margin-top:2px}
.tabTop>.card:first-child,.tabTop>.pointsCard:first-child{margin-top:0}
.brandName{display:flex;align-items:baseline;gap:8px;white-space:nowrap}.brandName strong{font-size:20px;font-weight:800;letter-spacing:.04em;color:#6f655a}.brandSub{font-size:16px;font-weight:400;color:#9a8f83}
.pageHeadSpacer{flex:1 1 auto}
.orderHint{margin:-4px 0 12px;font-size:14px;font-weight:600;color:var(--terracotta)}
.catNav{position:sticky;top:0;z-index:15;display:flex;gap:24px;overflow-x:auto;margin:0 -18px;padding:0 18px;background:#f6f5f0;box-shadow:0 -20px 0 #f6f5f0;border-bottom:1px solid rgba(31,41,37,.1);scrollbar-width:none}
.catNav::-webkit-scrollbar{display:none}
.catNav button{flex:none;min-height:48px;border:0;border-bottom:2px solid transparent;background:transparent;padding:0 2px;font-size:14px;font-weight:600;color:rgba(31,41,37,.5);cursor:pointer}
.catNav button:hover,.catNav button:focus-visible{color:var(--ink);border-bottom-color:var(--terracotta)}
#omg-flavors,#omg-order,#omg-cart{scroll-margin-top:76px}
.sectionRow{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.sectionRow h2{margin-bottom:12px}
.sectionNote{color:rgba(31,41,37,.5);font-size:13px;white-space:nowrap}
.card{background:#fff;border:1px solid rgba(31,41,37,.05);border-radius:16px;padding:18px;margin:10px 0;box-shadow:var(--soft)}
.cartCard{margin-bottom:24px}.homeSection{padding-bottom:84px}
.cartItem{padding:10px 0;border-bottom:1px solid rgba(31,41,37,.08)}
.cartItemMain{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.cartItemName{flex:1 1 auto;min-width:0;line-height:1.45}
.cartItemControls{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:6px}
.qtyStepper{display:inline-flex;align-items:center;gap:4px}
.qtyBtn{width:44px;height:44px;min-height:44px;border:0;border-radius:12px;background:var(--mist);color:var(--forest);font-size:18px;font-weight:800;cursor:pointer;padding:0}
.qtyBtn:disabled{opacity:.45;cursor:not-allowed}
.qtyNum{min-width:36px;text-align:center;font-size:16px;font-weight:800}
.removeBtn{min-height:44px;border:0;border-radius:12px;background:transparent;color:#b3261e;font-size:14px;font-weight:700;cursor:pointer;padding:10px 12px}
.removeBtn:disabled{opacity:.45;cursor:not-allowed}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.grid2 .card{margin:0}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}
.row>*{min-width:0}
.orderList{border-top:1px solid rgba(31,41,37,.12);border-bottom:1px solid rgba(31,41,37,.12);padding:10px 0;margin:6px 0 4px}
.orderList .row{margin:6px 0}
.orderCard{padding:18px}.orderCardHead{align-items:center}.pickupNo{font-size:24px;font-weight:900;letter-spacing:.02em;color:var(--ink)}.statusPill{flex:none;padding:5px 12px;border-radius:999px;font-size:14px;font-weight:800;line-height:1.4;background:var(--mist);color:var(--forest)}.statusPill.wait{background:#d96f3d;color:#fff}.statusPill.doing{background:#e8ebe5;color:#173f35}.statusPill.ready{background:#173f35;color:#fff}.statusPill.done{background:#2e7d4f;color:#fff}.statusPill.rejected{background:#c0392b;color:#fff}.statusPill.cancelled{background:#e5e7eb;color:#4b5563}.statusPill.voided{background:#6b7280;color:#fff}.statusPill.cancelPending{background:#fff3cd;color:#8a5a00}.orderMeta{margin:2px 0}.orderInfo{margin:12px 0 8px;font-weight:700;color:var(--ink)}.orderItem{margin:6px 0}.orderItem p{margin:0}.orderFlavor{margin-top:2px}.orderFoot{margin:14px 0 0;padding-top:12px;border-top:1px solid rgba(31,41,37,.08)}.orderTotal{font-size:24px;font-weight:900;color:var(--ink)}
.muted{color:rgba(31,41,37,.55);font-size:14px;line-height:1.55}
.product{display:flex;flex-direction:column;align-items:flex-start;gap:6px}
.productList{display:flex;flex-direction:column;gap:12px}
.productRow{position:relative;display:flex;flex-direction:row;align-items:stretch;gap:14px;margin:0;padding:16px;background:#fff;border:1px solid rgba(31,41,37,.07);border-radius:20px;box-shadow:none}
.productTile{width:88px;height:88px;flex:none;align-self:center;font-size:42px;margin:0;border-radius:16px}
.productBody{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px}
.productBody .productName{font-size:18px}
.productBody .productDesc{line-height:1.6}
.productTop{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.productFooter{margin-top:auto;padding-top:10px;display:flex;align-items:center;justify-content:flex-end;gap:12px}
.productFooter .price{margin-top:0}
.brandLogo{width:30px;height:42px;flex:none;object-fit:contain}
.productCardBtn{width:100%;text-align:left;font:inherit;color:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:transform .12s ease,box-shadow .12s ease}
.productCardBtn:active{transform:scale(.985)}
.productCardBtn:disabled{opacity:.55;cursor:not-allowed}
.productMedia{width:96px;flex:none;align-self:center;margin-top:14px}.cardLabel{position:absolute;left:12px;top:10px;padding:2px 8px;border-radius:999px;background:var(--forest);color:#fff;font-size:12px;font-weight:800;line-height:1.5}.rewardTag{align-self:flex-start;padding:2px 8px;border-radius:999px;background:var(--forest);color:#fff;font-size:12px;font-weight:800;line-height:1.5}.productPhoto{width:96px;height:88px;display:block;object-fit:contain;background:transparent}.productPlaceholder{width:96px;height:88px;display:flex;align-items:center;justify-content:center;font-weight:900;letter-spacing:.08em;color:var(--forest);background:transparent}.sheetThumb.productPlaceholder{width:56px;height:56px}
.productHint{flex:none;color:#b85c2e;font-weight:700;font-size:15px;white-space:nowrap}
.iconTile{width:52px;height:52px;border-radius:12px;background:var(--mist);display:grid;place-items:center;font-size:27px;margin-bottom:6px}
.rewardCard{overflow:hidden}
.rewardMedia{width:100%;display:block}.rewardPhoto{width:100%;height:132px;display:block;object-fit:contain;background:transparent;margin-bottom:2px}
.voucherRow{align-items:center;gap:12px}
.voucherRow strong{flex:1 1 auto}
.voucherThumb{width:64px;height:52px;flex:none;object-fit:contain;background:transparent}
.productName{font-size:16px;font-weight:800;line-height:1.35;color:var(--ink)}
.productDesc{margin:0}
.grams{color:var(--ink);font-weight:800;white-space:nowrap}
.nowrap{white-space:nowrap}
.amount{flex:none;text-align:right;white-space:nowrap}
.price{font-size:22px;font-weight:800;color:var(--ink);white-space:nowrap;flex:none;line-height:1.2}
.btn{flex:none;border:0;border-radius:12px;padding:10px 18px;background:var(--mist);color:var(--forest);font-weight:700;font-size:15px;white-space:nowrap;cursor:pointer;transition:background .15s ease,opacity .15s ease}
.btn.primary{background:var(--terracotta);color:#fff}
.btn.big{width:100%;min-height:48px;padding:14px;font-size:16px;margin-top:12px}
.btn.danger{background:#fdecea;color:#b3261e}
.cardBtn{width:100%;min-height:44px;padding:12px;margin-top:10px;font-size:15px}
.btn:disabled{opacity:.45;cursor:not-allowed}
.submitBtn{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(102px + env(safe-area-inset-bottom));z-index:24;width:min(394px,calc(100vw - 36px));min-height:52px;margin-top:0;box-shadow:0 12px 30px rgba(217,111,61,.35)}
.submitBtn:disabled{opacity:.75}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.flavorChips{flex-wrap:nowrap;align-items:center;min-height:50px;overflow-x:auto;padding-bottom:6px;margin:0 -18px;padding-left:18px;padding-right:18px;scrollbar-width:none}
.flavorChips .muted{margin:0}
.flavorChips::-webkit-scrollbar{display:none}
.chip{display:inline-flex;align-items:center;min-height:44px;background:#fff;border:1px solid rgba(31,41,37,.12);border-radius:999px;padding:9px 15px;font-size:15px;white-space:nowrap;line-height:1.3;color:var(--ink)}
.flavorChips .chip{flex:none}
.chip.soldout{color:rgba(31,41,37,.35);text-decoration:line-through;background:var(--mist)}
button.chip{cursor:pointer}
.btnChip.sel{background:var(--forest);color:#fff;border-color:var(--forest)}
.center{text-align:center}
.pointsCard{position:relative;overflow:hidden;background:linear-gradient(135deg,var(--forest),#0f2e26);border-radius:24px;padding:26px 24px;color:#fff;box-shadow:var(--soft);margin:6px 0 4px}
.pointsCard>*{position:relative;z-index:1}
.pointsCard>.transferWatermark{position:absolute;z-index:0;right:10px;bottom:14px;transform:rotate(-16deg);font-size:30px;font-weight:900;letter-spacing:.04em;color:rgba(255,255,255,.16);pointer-events:none;user-select:none;white-space:nowrap}
.removeLegacyBtn{min-height:44px;margin-top:10px;padding:11px 18px}
.confirmWrap{position:fixed;inset:0;background:rgba(31,41,37,.45);z-index:70;display:flex;align-items:center;justify-content:center;padding:24px}
.confirmCard{background:#fff;border-radius:24px;padding:24px;text-align:left;max-width:340px;width:100%;box-shadow:var(--soft)}
.confirmCard h2{margin:0 0 10px}
.confirmCard p{margin:0}
.confirmSummary{margin-top:16px;display:grid;gap:8px}.confirmSummary .row{margin:0}.confirmTotal{border-top:1px solid var(--mist);padding-top:10px;font-weight:800}
.confirmActions{display:flex;gap:10px;margin-top:20px}
.confirmActions .btn{flex:1;min-height:48px;padding:13px 12px;font-size:16px}
.confirmCancel{background:var(--mist);color:var(--forest)}
.confirmRemove{background:var(--terracotta);color:#fff}
.pointsKicker{letter-spacing:.2em;font-weight:800;font-size:13px;margin:0;color:#eda27a}
.balanceRow{display:flex;align-items:baseline;gap:8px;margin:6px 0 4px}
.balance{font-size:72px;font-weight:800;line-height:1.05;letter-spacing:-.02em}
.balanceUnit{font-size:20px;font-weight:700}
.progress{height:12px;background:rgba(255,255,255,.25);border-radius:999px;overflow:hidden;margin:14px 0 12px}
.progress span{display:block;height:100%;background:var(--terracotta);border-radius:999px;transition:width .4s ease}
.pointsHint{margin:0;font-size:15px;line-height:1.55}
.pointsSubHint{margin:6px 0 0;font-size:13px;opacity:.75;white-space:nowrap}
.qrCard{padding:26px 18px}
.qrCard img{max-width:100%;height:auto;border-radius:12px}
.plus{color:var(--forest);white-space:nowrap}
.minus{color:#b3261e;white-space:nowrap}
.fieldLabel{display:block;margin:12px 0;font-weight:600;color:var(--ink)}
.fieldLabel .input{margin-top:6px;font-weight:400}
.input{width:100%;min-height:48px;padding:13px 14px;border-radius:12px;border:1px solid rgba(31,41,37,.15);font-size:16px;background:#fff;color:var(--ink)}
.input:focus{outline:2px solid var(--terracotta);outline-offset:1px;border-color:transparent}
.avatar{border-radius:50%;border:3px solid var(--mist)}
.notice{background:#fff;border-left:4px solid var(--terracotta);padding:16px;border-radius:16px;margin:0 0 16px;box-shadow:var(--soft)}
.notice p{margin:0;line-height:1.55;font-size:15px}
.memberNoticeBack{min-height:44px;padding:10px 14px;margin-top:2px}
.memberNoticeTitle{font-size:22px;margin:16px 0 12px}
.memberNoticeCard{padding:20px 18px}
.memberNoticeCard h3{margin:20px 0 6px;color:var(--forest)}
.memberNoticeCard h3:first-child{margin-top:0}
.memberNoticeCard p{margin:0 0 8px;font-size:15px;line-height:1.7;color:rgba(31,41,37,.82)}
.memberNoticeSign{margin-top:20px!important;padding-top:16px;border-top:1px solid var(--mist);color:var(--forest)!important;font-weight:700;line-height:1.6}
.memberNoticeReturn{margin-top:4px}
.memberNoticeEntryCard{padding:6px}
.memberNoticeEntry{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:56px;border:0;border-radius:12px;background:transparent;padding:10px 12px;text-align:left;cursor:pointer;color:var(--ink)}
.memberNoticeEntryText{display:flex;flex-direction:column;gap:2px;min-width:0}
.memberNoticeEntryText strong{font-size:16px;line-height:1.35;color:var(--forest)}
.memberNoticeChevron{flex:none;font-size:26px;line-height:1;color:var(--terracotta);font-weight:700}
.loginBtn{display:block;width:100%;min-height:48px;margin-top:12px;padding:13px 18px;border:0;border-radius:12px;background:var(--terracotta);color:#fff;font-weight:700;font-size:16px;white-space:nowrap;cursor:pointer}
.toast{position:fixed;left:50%;bottom:calc(160px + env(safe-area-inset-bottom));transform:translateX(-50%);background:rgba(31,41,37,.94);color:#fff;padding:12px 18px;border-radius:12px;z-index:30;max-width:88vw;text-align:center;box-shadow:var(--soft)}
.sheetWrap{position:fixed;inset:0;background:rgba(31,41,37,.45);z-index:60;display:flex;align-items:flex-end;justify-content:center}
.submittingWrap{position:fixed;inset:0;background:rgba(31,41,37,.45);z-index:80;display:flex;align-items:center;justify-content:center;padding:24px}
.submittingCard{background:#fff;border-radius:24px;padding:28px 24px;text-align:center;max-width:320px;width:100%;box-shadow:var(--soft)}
.submittingCard p{margin:6px 0 0}
.submittingTitle{font-size:19px;font-weight:800;color:var(--ink)}
.spinner{display:inline-block;width:34px;height:34px;border-radius:50%;border:4px solid var(--mist);border-top-color:var(--terracotta);animation:omgSpin .8s linear infinite}
.spinner.small{width:18px;height:18px;border-width:3px;border-color:rgba(255,255,255,.4);border-top-color:#fff;vertical-align:-3px;margin-right:8px}
@keyframes omgSpin{to{transform:rotate(360deg)}}
.sheet{background:var(--paper);width:100%;max-width:430px;border-radius:24px 24px 0 0;padding:14px 18px 0;max-height:90dvh;display:flex;flex-direction:column;box-shadow:0 -8px 30px rgba(31,41,37,.18)}
.sheetHandle{width:40px;height:5px;border-radius:999px;background:var(--mist);margin:2px auto 14px;flex:none}
.sheet h2{margin-top:0}
.sheetTitleRow{display:flex;align-items:center;gap:12px}
.sheetThumb{width:64px;height:52px;flex:0 0 64px;object-fit:contain;background:transparent}
.sheetTitleText{min-width:0}
.sheetTitleText h2{margin:0 0 2px}
.sheetTitleText p{margin:0}
.sheetBody{overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 0 16px;min-height:96px}
.sheetEmpty{background:#fff;border-radius:16px;padding:28px 18px;text-align:center;box-shadow:var(--soft)}
.sheetEmpty strong{font-size:18px}
.sheetEmpty p{margin:8px 0 0}
.sheetSoldOutNote{text-align:center;margin:14px 0 0}
.sheetFooter{flex:none;background:var(--paper);padding:12px 0 calc(16px + env(safe-area-inset-bottom));border-top:1px solid rgba(31,41,37,.1)}
.sheetCancel{margin-top:8px;background:var(--mist);color:var(--forest)}
/* 店主版底部導航：中央冰淇淋線上點餐；不用 backdrop-filter，避免 LINE 內捲動重繪跳動。 */
.liff-bottom-nav{--nav-bg:rgba(255,255,255,.97);--nav-border:rgba(24,24,27,.08);--nav-inactive:#8e8e93;--nav-active:#18181b;position:fixed;left:0;right:0;margin:0 auto;bottom:0;z-index:50;display:grid;grid-template-columns:repeat(5,1fr);align-items:end;max-width:430px;height:calc(64px + env(safe-area-inset-bottom,0px));padding:6px 8px calc(8px + env(safe-area-inset-bottom,0px));background:var(--nav-bg);border-top:1px solid var(--nav-border);box-shadow:0 -6px 24px rgba(0,0,0,.04);user-select:none;-webkit-tap-highlight-color:transparent}
.nav-btn,.nav-center-btn{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;border:none;background:transparent;padding:2px 0;cursor:pointer;color:var(--nav-inactive);min-height:48px;transition:color .2s ease,transform .15s ease}
.nav-btn:active{transform:scale(.92)}
.nav-icon{width:22px;height:22px;transition:transform .22s cubic-bezier(.16,1,.3,1)}
.nav-label{font-size:11px;font-weight:500;line-height:1.2;letter-spacing:.02em;white-space:nowrap}
.nav-btn.is-active{color:var(--nav-active)}
.nav-btn.is-active .nav-icon{transform:translateY(-1px);stroke-width:2.3}
.nav-btn.is-active .nav-label,.nav-center-btn.is-active .nav-label{font-weight:700}
.active-dot{width:4px;height:4px;border-radius:50%;background:var(--nav-active);opacity:0;transform:scale(0);transition:opacity .2s ease,transform .22s cubic-bezier(.16,1,.3,1)}
.nav-btn.is-active .active-dot{opacity:1;transform:scale(1)}
.nav-center-btn{margin-top:-22px;gap:4px}
.gelato-badge{width:56px;height:56px;border-radius:50%;background:#fff;border:3px solid #fff;box-shadow:0 6px 18px rgba(0,0,0,.12),0 0 0 1px rgba(24,24,27,.06);display:flex;align-items:center;justify-content:center;overflow:hidden;transition:transform .22s cubic-bezier(.34,1.56,.64,1),box-shadow .22s ease}
.gelato-img{width:82%;height:82%;object-fit:contain;display:block;pointer-events:none}
.nav-center-btn:active .gelato-badge{transform:scale(.92)}
.nav-center-btn.is-active{color:var(--nav-active)}
.nav-center-btn.is-active .gelato-badge{transform:translateY(-2px) scale(1.04);box-shadow:0 10px 24px rgba(0,0,0,.16),0 0 0 2px var(--nav-active)}
.highlight{outline:3px solid var(--terracotta);outline-offset:2px;background:#fdf1ea}
.successSheet{text-align:center;padding-top:18px}
.successTitle{font-size:28px;margin:8px 0 14px}
.successPickup{font-size:64px;font-weight:800;line-height:1.1;margin:4px 0 10px;letter-spacing:-.02em;color:var(--forest)}
.successHint{font-size:16px;font-weight:700;color:var(--forest);margin:14px 0 6px}
.pickupTabs{display:flex;gap:8px;margin:10px 0}
.pickupTab{flex:1;min-height:48px;padding:13px;border-radius:12px;border:1px solid rgba(31,41,37,.15);background:#fff;font-size:16px;font-weight:700;cursor:pointer;color:var(--ink)}
.pickupTab.sel{background:var(--forest);color:#fff;border-color:var(--forest)}
.pickupTab:disabled{opacity:.45}
.slotGrid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0}
.slot{min-height:44px;padding:11px 4px;border-radius:12px;border:1px solid rgba(31,41,37,.15);background:#fff;font-size:15px;font-weight:600;cursor:pointer;color:var(--ink)}
.slot.sel{background:var(--forest);color:#fff;border-color:var(--forest)}
.slot:disabled{opacity:.35;text-decoration:line-through}
.slot.immediate{grid-column:1/-1;background:var(--mist);border-color:var(--forest);color:var(--forest);font-size:16px}
.slot.immediate.sel{background:var(--forest);color:#fff}
.slotEmpty{grid-column:1/-1;text-align:center}
.sheet.payLine .pickupTab.sel,.sheet.payLine .slot.sel,.sheet.payLine .slot.immediate.sel,.sheet.payLine .btn.primary,.confirmCard.payLine .btn.primary{background:#06C755;color:#fff;border-color:#06C755}
.sheet.payOnsite .pickupTab.sel,.sheet.payOnsite .slot.sel,.sheet.payOnsite .slot.immediate.sel,.sheet.payOnsite .btn.primary,.confirmCard.payOnsite .btn.primary{background:#d96f3d;color:#fff;border-color:#d96f3d}
.cancelReqList{border:1px solid rgba(31,41,37,.1);border-radius:12px;padding:10px 12px;margin:10px 0;background:var(--paper)}
.cancelReqList p{margin:4px 0;font-size:14px}
.reqStatus.pending{color:var(--terracotta)}
.reqStatus.approved{color:var(--forest)}
.reqStatus.rejected{color:#b3261e}
.chatBox{max-height:340px;overflow-y:auto;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:8px;padding:12px 2px;margin-top:6px}
.chatRow{display:flex}
.chatRow.mine{justify-content:flex-end}
.chatRow.theirs{justify-content:flex-start}
.chatBubble{max-width:82%;padding:10px 14px;border-radius:16px;font-size:15px;line-height:1.55;white-space:pre-wrap;word-break:break-word}
.chatBubble.customer{background:var(--forest);color:#fff;border-bottom-right-radius:4px}
.chatBubble.system{background:var(--mist);color:var(--ink);border-bottom-left-radius:4px}
.chatBubble.store{background:#fdf1ea;color:var(--ink);border:1px solid rgba(217,111,61,.35);border-bottom-left-radius:4px}
.chatFrom{display:block;font-size:12px;font-weight:700;color:var(--terracotta);margin-bottom:2px}
.chatEmpty{text-align:center;margin:12px 0}
.chatQuick{display:flex;gap:8px;margin:6px 0 10px}
.chatInputRow{display:flex;gap:8px;align-items:stretch}
.chatInput{flex:1;min-width:0}
.chatSend{flex:none;min-height:48px}
.bellBtn{position:relative;min-height:44px;border:1px solid rgba(111,101,90,.35);border-radius:999px;background:transparent;color:#8a7f72;display:inline-flex;align-items:center;gap:6px;cursor:pointer;padding:8px 16px;font-size:14px;font-weight:600;letter-spacing:.08em}
.bellBadge{position:absolute;top:-4px;right:-4px;min-width:20px;height:20px;padding:0 5px;border-radius:999px;background:var(--terracotta);color:#fff;font-size:12px;font-weight:800;display:grid;place-items:center;border:2px solid var(--paper)}
.noticeSheet h2{margin-bottom:4px}
.noticeSheet .sheetBody{display:flex;flex-direction:column;gap:8px}
.noticeItem{display:flex;justify-content:space-between;align-items:center;gap:12px;width:100%;min-height:56px;text-align:left;background:#fff;border:1px solid rgba(31,41,37,.08);border-radius:12px;padding:12px 14px;cursor:pointer;color:var(--ink)}
.noticeItemBody{display:flex;flex-direction:column;gap:2px;min-width:0}
.noticeItemBody strong{font-size:16px;line-height:1.35}
.noticeItemBody .muted{font-size:13px}
.noticeTime{flex:none;color:rgba(31,41,37,.45);font-size:13px;white-space:nowrap}
.scanPrompt{display:inline-block;background:var(--mist);color:var(--forest);font-weight:700;border-radius:999px;padding:9px 16px;margin:10px 0 0;font-size:15px;line-height:1.4}
.statusLine{display:flex;align-items:center;gap:8px;min-height:21px;margin:10px 2px 14px;font-size:14px;line-height:1.5;color:#6f655a}
.statusDot{flex:none;width:9px;height:9px;border-radius:50%}
.dotOpen{background:#2e7d4f}.dotSoon{background:var(--terracotta)}.dotPaused{background:#d96f3d}.dotClosed{background:#b8b0a4}.dotLoading{background:#d8d2c6}
.bottomBar{position:fixed;left:14px;right:14px;margin:0 auto;bottom:calc(98px + env(safe-area-inset-bottom));z-index:24;max-width:402px;box-sizing:border-box;display:flex;align-items:center;gap:12px;background:#1c1917;color:#fff;border-radius:999px;padding:8px 8px 8px 22px;box-shadow:0 16px 36px rgba(28,25,23,.35)}
.bottomBarStatus{flex:1 1 auto;min-width:0;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bottomBarBtn{flex:none;min-height:48px;border:0;border-radius:999px;background:#c96a3b;color:#fff;font-size:15px;font-weight:700;padding:12px 22px;cursor:pointer;white-space:nowrap}
.bottomBarBtn:disabled{opacity:.45;cursor:not-allowed}
@media (max-width:380px){.nav-label{font-size:10.5px}.balance{font-size:60px}.grid2{gap:10px}.productName{font-size:16px}.productRow{gap:12px;padding:14px}.productMedia{width:80px}.productPhoto{width:80px;height:76px}.slotGrid{grid-template-columns:repeat(3,1fr)}}

.termsHint{margin:10px 0 0;text-align:center;font-size:12px;color:#7c8782;line-height:1.5}
.termsInlineLink{display:inline;border:0;background:transparent;padding:0;min-height:0 !important;color:var(--forest);font-weight:600;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.memberFooter{margin-top:16px;padding-bottom:8px;display:flex;justify-content:center}
.termsFooterBtn{display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;color:#7c8782;font-size:13px;font-weight:500;padding:8px 14px;border-radius:999px;cursor:pointer}
.termsFooterBtn:active{background:rgba(31,41,37,.06);color:var(--ink)}
.termsSheetHead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}
.termsSheetHead h2{margin:0;font-size:18px}
.termsCloseBtn{width:36px;height:36px;min-height:36px !important;border-radius:50%;border:0;background:rgba(31,41,37,.06);color:var(--ink);font-size:20px;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer}
.termsSheetBody{max-height:60vh;overflow-y:auto;padding-right:4px}
.termsBlock{padding:12px 0;border-bottom:1px solid rgba(31,41,37,.08)}
.termsBlock:last-of-type{border-bottom:0}
.termsBlock h3{margin:0 0 6px;font-size:15px;font-weight:700;color:var(--ink)}
.termsBlock p{margin:0;font-size:13.5px;line-height:1.7;color:#4a5550}
.termsMeta{margin-top:14px;padding:12px 14px;border-radius:12px;background:#f6f5f0;display:flex;flex-direction:column;gap:2px;font-size:12px;color:#6c7772}
.termsMeta strong{color:var(--ink);font-size:13px}

@keyframes tabFadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
@keyframes sheetUp{from{transform:translateY(28px);opacity:.6}to{transform:translateY(0);opacity:1}}
.memberAppPage{animation:tabFadeIn .18s ease-out}
.sheetAnimate{animation:sheetUp .22s cubic-bezier(.16,1,.3,1)}
.appStickyHeader{position:sticky;top:-20px;z-index:20;margin:-20px -18px 14px;padding:14px 18px 10px;background:rgba(246,245,240,.88);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-bottom:1px solid rgba(31,41,37,.06);display:flex;align-items:center;justify-content:center}
.appStickyTitle{margin:0;font-size:16px;font-weight:700;letter-spacing:.02em;color:var(--ink)}
.walletHero{background:linear-gradient(145deg,#1d4d41,#13342c);color:#fff;border-radius:20px;padding:18px;box-shadow:0 12px 28px rgba(23,63,53,.18);margin-bottom:20px}
.walletTop{display:flex;align-items:center;justify-content:space-between;gap:12px}
.walletUser{display:flex;align-items:center;gap:12px;min-width:0}
.walletAvatar,.walletAvatarFallback{width:50px;height:50px;border-radius:50%;flex:0 0 50px;border:2px solid rgba(255,255,255,.24);object-fit:cover}
.walletAvatarFallback{display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.14);font-size:18px;font-weight:700}
.walletMeta{min-width:0}
.walletMeta h2{margin:0;font-size:17px;font-weight:700;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.walletMeta p{margin:3px 0 0;font-size:12px;color:rgba(255,255,255,.72);letter-spacing:.03em}
.walletQrPill{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;min-height:36px !important;border-radius:999px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.14);color:#fff;font-size:13px;font-weight:600;cursor:pointer;flex-shrink:0;transition:transform .12s ease,background .15s ease}
.walletQrPill:active{transform:scale(.94);background:rgba(255,255,255,.24)}
.walletStats{margin-top:16px;padding-top:14px;border-top:1px solid rgba(255,255,255,.14);display:grid;grid-template-columns:1fr 1px 1fr 1px 1fr;align-items:center}
.walletStatItem{display:flex;flex-direction:column;align-items:center;gap:2px;border:0;background:transparent;color:#fff;padding:4px 0;min-height:44px;cursor:pointer}
.walletStatItem:active{opacity:.72}
.walletStatItem strong{font-size:20px;font-weight:800;line-height:1.1}
.walletStatItem span{font-size:11px;color:rgba(255,255,255,.72)}
.walletStatDivider{width:1px;height:24px;background:rgba(255,255,255,.16)}
.iosGroupLabel{font-size:12px;font-weight:600;color:#7c8782;margin:0 0 8px 6px;letter-spacing:.04em}
.iosGroup{background:#fff;border-radius:16px;border:1px solid rgba(31,41,37,.06);overflow:hidden;margin-bottom:18px;box-shadow:0 2px 10px rgba(31,41,37,.03)}
.iosRow{width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 14px;border:0;border-bottom:1px solid rgba(31,41,37,.06);background:#fff;text-align:left;cursor:pointer;transition:background .12s ease}
.iosRow:last-child{border-bottom:0}
.iosRow:active{background:#f2f3ef}
.iosRowLeft{display:flex;align-items:center;gap:12px;min-width:0}
.iosIconBadge{width:34px;height:34px;border-radius:10px;background:#f4f5f0;color:var(--forest);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.iosRowText{display:flex;flex-direction:column;gap:2px;min-width:0}
.iosRowText strong{font-size:14.5px;font-weight:600;color:var(--ink)}
.iosRowText small{font-size:12px;color:#7c8782;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iosRowRight{display:flex;align-items:center;gap:8px;flex-shrink:0}
.iosTagReward{padding:3px 8px;border-radius:999px;background:#fdf1ea;color:var(--terracotta);font-size:12px;font-weight:700}
.iosTagDone{padding:3px 8px;border-radius:999px;background:#eaf3ee;color:var(--forest);font-size:12px;font-weight:600}
.iosChevron{font-size:18px;color:#b2bbb6;line-height:1}
.homeAppPage{animation:tabFadeIn .18s ease-out}
.homeStickyHeader{position:sticky;top:-20px;z-index:25;margin:-20px -18px 12px;padding:12px 18px 10px;background:rgba(246,245,240,.9);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-bottom:1px solid rgba(31,41,37,.06);display:flex;align-items:center;justify-content:space-between}
.homeBrandGroup{display:flex;align-items:center;gap:10px}
.homeBrandLogo{width:34px;height:34px;border-radius:50%;object-fit:contain;background:#fff;padding:2px;box-shadow:0 2px 8px rgba(31,41,37,.08)}
.homeBrandText{display:flex;flex-direction:column;line-height:1.15}
.homeBrandText strong{font-size:15px;font-weight:800;letter-spacing:.04em;color:var(--forest)}
.homeBrandText span{font-size:11px;color:#7c8782;font-weight:500}
.homeBellBtn{position:relative;width:38px;height:38px;min-height:38px !important;border-radius:50%;border:1px solid rgba(31,41,37,.08);background:#fff;color:var(--ink);display:flex;align-items:center;justify-content:center;cursor:pointer;transition:transform .12s ease}
.homeBellBtn:active{transform:scale(.92)}
.homeBellBadge{position:absolute;top:-2px;right:-2px;min-width:17px;height:17px;padding:0 4px;border-radius:999px;background:var(--terracotta);color:#fff;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;border:2px solid #f6f5f0}
.homeStatusBanner{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;border-radius:16px;background:#fff;border:1px solid rgba(31,41,37,.06);box-shadow:0 2px 10px rgba(31,41,37,.03);margin-bottom:12px}
.homeStatusLeft{display:flex;align-items:center;gap:10px;min-width:0}
.homeStatusText{display:flex;flex-direction:column;gap:1px;min-width:0}
.homeStatusText strong{font-size:13.5px;font-weight:700;color:var(--ink)}
.homeStatusText span{font-size:11.5px;color:#7c8782;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.homePayBadge{flex-shrink:0;padding:4px 9px;border-radius:999px;background:#f4f5f0;color:var(--forest);font-size:11px;font-weight:600}
.homeSegment{display:flex;gap:6px;padding:4px;border-radius:14px;background:rgba(31,41,37,.06);margin-bottom:18px}
.homeSegment button{flex:1;min-height:36px !important;border:0;border-radius:10px;background:transparent;color:#55615c;font-size:13px;font-weight:600;cursor:pointer;transition:background .15s ease,color .15s ease}
.homeSegment button:active{background:#fff;color:var(--ink);box-shadow:0 2px 6px rgba(31,41,37,.08)}
.homeSegment button.is-cart{background:var(--forest);color:#fff}
.homeBlockHead{display:flex;align-items:center;justify-content:space-between;margin:0 2px 10px;scroll-margin-top:72px}
.homeBlockHead h2{margin:0;font-size:16px;font-weight:800;color:var(--ink)}
.homeCountPill{padding:3px 9px;border-radius:999px;background:#eaf3ee;color:var(--forest);font-size:11.5px;font-weight:700}
.homeSubNote{font-size:12px;color:#7c8782}
.homeFlavorCard{background:#fff;border-radius:18px;padding:14px;border:1px solid rgba(31,41,37,.06);box-shadow:0 2px 10px rgba(31,41,37,.03);margin-bottom:20px}
.homeFlavorGrid{display:flex;flex-wrap:wrap;gap:7px}
.homeFlavorTag{padding:6px 11px;border-radius:999px;background:#f4f5f0;color:var(--ink);font-size:13px;font-weight:600;line-height:1.2}
.homeFlavorTag.is-soldout{background:#f7f7f5;color:#a5ada9;text-decoration:line-through;font-weight:500}
.homeProductList{display:flex;flex-direction:column;gap:12px;margin-bottom:16px}
.homeProductCard{position:relative;overflow:hidden;width:100%;display:flex;align-items:stretch;gap:12px;padding:12px;border-radius:18px;border:1px solid rgba(31,41,37,.06);background:#fff;box-shadow:0 4px 14px rgba(31,41,37,.04);text-align:left;cursor:pointer;transition:transform .14s ease,box-shadow .14s ease}
.homeProductCard:active{transform:scale(.985);box-shadow:0 2px 8px rgba(31,41,37,.05)}
.homeProductMedia{position:relative;width:88px;height:88px;flex:0 0 88px;border-radius:14px;overflow:hidden;background:#f4f5f0}
.homeProductMedia .productPhoto,.homeProductMedia .productPlaceholder{width:100%;height:100%}
.homeProductBadge{position:absolute;top:0;left:0;z-index:2;padding:3px 10px;border-radius:0 0 10px 0;background:var(--forest);color:#fff;font-size:10px;font-weight:700;line-height:1.25;letter-spacing:.03em}
.homeProductBody{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:space-between;gap:4px}
.homeProductTop{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.homeProductName{font-size:15.5px;font-weight:700;color:var(--ink)}
.homeProductPrice{font-size:16px;font-weight:800;color:var(--forest)}
.homeProductDesc{font-size:12px;color:#7c8782;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.homeProductFoot{display:flex;align-items:center;justify-content:space-between;margin-top:4px}
.homePointsTag{padding:2px 8px;border-radius:999px;background:#fdf1ea;color:var(--terracotta);font-size:11px;font-weight:700}
.homePickPill{padding:4px 10px;border-radius:999px;background:#f4f5f0;color:var(--forest);font-size:12px;font-weight:700}

`;
