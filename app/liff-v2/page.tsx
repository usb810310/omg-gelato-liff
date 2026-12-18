'use client';

// OMG LIFF v2：五分頁導航（首頁/點數兌換/會員碼/服務/會員中心），接現有後端 API。
// 視覺：店主上傳規範 token（ink #1f2925／forest #173f35／terracotta #d96f3d／paper #f6f5f0／mist #e8ebe5、soft shadow、Inter+Noto Sans TC、mobile-first、safe-area、分類水平導覽、Bottom Sheet、購物車固定底部 CTA、tap target ≥44px、focus ring terracotta）；功能與真資料不變。
// 資料來源：RTDB todayFlavors/businessHours/announcements（公開讀）＋ /api/*（LINE token 驗證）。
// 取餐時間：店休隔天開店前不可預訂今日，連續營業可預訂明天（店主 2026-12-18）。
// 付款：現場付款／LINE Pay 擇一；推播只留下單完成小卡一則。
// 營業狀態文案照 2026-12-17 統一文案表（七狀態），在本檔把 lib 的 label 對照轉換，不改 lib。
// 小卡深連結：?tab=service&orderNo=...（查看訂單）、?tab=qr（會員碼；舊 ?tab=payment 亦相容）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import liff from '@line/liff';
import QRCode from 'qrcode';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getDatabase, onValue, ref } from 'firebase/database';
import { findClosureAnnouncement, getShopStatus, specialDayFor, type Announcement, type BusinessHours } from '@/lib/business-hours';
import { MEMBER_REWARD_OPTIONS } from '@/lib/member-rewards';
import { HALF_OFF_DUO, HALF_OFF_SOLO, NAV_HOME_ICON, OMG_LOGO, PRODUCT_DUO, PRODUCT_SHARE, PRODUCT_SOLO, VOUCHER_FREE_DUO, VOUCHER_FREE_SOLO } from './product-images';

const firebaseConfig = {
  apiKey: 'AIzaSyDvzZKr2x3TGeOFZGisKKXjbYH00DLVhKg',
  authDomain: 'omg-menu-5761a.firebaseapp.com',
  databaseURL: 'https://omg-menu-5761a-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'omg-menu-5761a',
  storageBucket: 'omg-menu-5761a.firebasestorage.app',
  messagingSenderId: '193209930119',
  appId: '1:193209930119:web:d9216165be9ef6c0bcc322',
};

// 店主 2026-12-17 提供彩色 OMG logo，去背透明，導航選中直接放單一背景上。
const NAV_HOME_COLOR = 'data:image/webp;base64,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';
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
// 直接參數：/liff-v2?tab=service&orderNo=WEB-XXX、?tab=qr（舊 ?tab=payment 亦可）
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
  if (window.location.hash.includes('tab=')) merge(window.location.hash);
  const fromUrl = params.has('tab') || params.has('orderNo') || params.has('payment');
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

function NavIcon({ tab, active }: { tab: Tab; active: boolean }) {
  const common = { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  // 首頁圖示：選中用原彩色 logo（不顯示「首頁」文字），未選中灰色線條＋文字。
  if (tab === 'home') return active
    ? <img className="navHomeIcon navHomeColor" src={NAV_HOME_COLOR} alt="" aria-hidden />
    : <img className="navHomeIcon" src={NAV_HOME_ICON} alt="" aria-hidden />;
  if (tab === 'points') return active
    ? <span className="pIcon pActive"><span className="pRing">P</span></span>
    : <span className="pIcon">P</span>;
  const accent = active ? '#d96f3d' : 'currentColor';
  if (tab === 'qr') return <svg {...common} width={active ? 34 : 24} height={active ? 34 : 24}><circle cx="12" cy="12" r="8.5" /><path stroke={accent} d="M12 7v10M15 9.2c-.6-.8-1.7-1.2-3-1.2-1.7 0-3 .9-3 2.1 0 2.9 6 1.5 6 4 0 1.2-1.3 2.1-3 2.1-1.3 0-2.4-.5-3-1.3" /></svg>;
  if (tab === 'service') return <svg {...common} width={active ? 34 : 24} height={active ? 34 : 24}><path d="M4 16a8 8 0 0 1 16 0" /><path stroke={accent} d="M2.5 16h19" /><path stroke={accent} d="M12 8V6.5" /><circle cx="12" cy="5" r="1.2" fill={accent} stroke="none" /></svg>;
  return <svg {...common} width={active ? 34 : 24} height={active ? 34 : 24}><circle cx="12" cy="8" r="3.6" /><path stroke={accent} d="M5 20c1.4-3.2 4-4.8 7-4.8s5.6 1.6 7 4.8" /></svg>;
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

export default function LiffV2() {
  // 深連結在 mount 後解析（SSR 沒有 window，useState initializer 讀 query
  // 會與 server HTML 不一致造成 hydration 問題、參數被丟掉回首頁）。
  const [tab, setTab] = useState<Tab>('home');
  const [highlightOrderNo, setHighlightOrderNo] = useState('');
  const entryRef = useRef<URLSearchParams>(new URLSearchParams());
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

  // 小卡深連結：mount 後、liff.init 前先套用 tab/orderNo（effect 依宣告順序執行）。
  useEffect(() => {
    const { params, fromUrl } = entryParams();
    entryRef.current = params;
    const target = tabFromParam(params.get('tab'));
    if (target) setTab(target);
    else if (params.get('orderNo') || params.get('orderId')) setTab('service');
    setHighlightOrderNo(params.get('orderNo') || params.get('orderId') || '');
    try {
      if (fromUrl && (params.get('tab') || params.get('orderNo'))) {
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
            if (entryRef.current.get('tab') || entryRef.current.get('orderNo')) sessionStorage.setItem(ENTRY_KEY, entryRef.current.toString());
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
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, []);

  const manualLogin = () => {
    if (entryRef.current.get('tab') || entryRef.current.get('orderNo')) { try { sessionStorage.setItem(ENTRY_KEY, entryRef.current.toString()); } catch { /* ignore */ } }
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
  const saveMemberProfile = async () => {
    if (savingProfile || !tokenRef.current) return;
    setSavingProfile(true);
    try {
      const r = await postJson('/api/member/profile', { accessToken: tokenRef.current, action: 'save', ...memberForm });
      setProfileReward({ points: Number(r.rewardPoints ?? profileReward.points), claimed: Boolean(r.rewardClaimed) });
      if (r.reward && !r.reward.alreadyProcessed && r.reward.points > 0) showToast(`個人資料已完成，回饋 ${r.reward.points} 點已入帳`);
      else showToast('個人資料已儲存');
      void refreshMember();
    } catch (e) { showToast(e instanceof Error ? e.message : '儲存失敗，請稍後再試'); }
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
    <main className="liffv2">
      <style>{CSS}</style>
      {tab === 'home' && (<header className="pageHead">
        <div className="pageHeadRow">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="brandLogo" src={OMG_LOGO} alt="OMG On My Gelato" />
          <span className="brandName"><strong>OMG</strong><span className="brandSub">On My Gelato</span></span>
          <span className="pageHeadSpacer" />
          <button type="button" className="bellBtn" aria-label={unreadNotices ? `事件通知，${unreadNotices} 封未讀` : '事件通知'} onClick={openNotices}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9" /><path d="M10 20a2.2 2.2 0 0 0 4 0" /></svg><span>通知</span>
            {unreadNotices > 0 && <span className="bellBadge">{unreadNotices > 9 ? '9+' : unreadNotices}</span>}
          </button>
        </div>
      </header>)}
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
        <section className="homeSection">
          <p className="statusLine" role="status">
            <span className={`statusDot ${!hoursLoaded ? 'dotLoading' : shop.kind === 'open' ? 'dotOpen' : shop.kind === 'before-open' ? 'dotSoon' : shop.kind === 'after-close' || shop.kind === 'unknown' ? 'dotClosed' : 'dotPaused'}`} aria-hidden="true" />
            <span>{!hoursLoaded ? '確認營業時間中…' : `${shop.label}${shop.detail ? `・${shop.detail}` : ''}`}</span>
          </p>
          <nav className="catNav" aria-label="點餐分類">
            <button type="button" onClick={() => document.getElementById('omg-flavors')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>今日口味</button>
            <button type="button" onClick={() => document.getElementById('omg-order')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>線上點餐</button>
            {cart.length > 0 && <button type="button" onClick={() => document.getElementById('omg-cart')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>購物車（{cart.reduce((sum, i) => sum + i.qty, 0)}）</button>}
          </nav>
          <h2 id="omg-flavors">今日口味</h2>
          <div className="chips flavorChips">{!flavorsLoaded ? <p className="muted">確認今日口味中…</p> : flavors.length ? flavors.map((f) => (
            <span key={f.id} className={`chip ${f.soldOut && shop.isOpen ? 'soldout' : ''}`}>{f.name}{f.soldOut && shop.isOpen ? '・售完' : ''}</span>
          )) : <p className="muted">今日口味尚未上架</p>}</div>
          <div className="sectionRow" id="omg-order"><h2>線上點餐</h2><span className="sectionNote">{linePayEnabled ? '現場付款 / LINE Pay' : '現場付款'}</span></div>
          <div className="productList">
          {products.map((p) => (
            <button key={p.id} type="button" className="card productRow productCardBtn" disabled={submitting}
              aria-label={`${p.name}，點此選口味`} onClick={() => { setPicking(p); setPicked([]); }}>
              {p.label ? <span className="cardLabel">{p.label}</span> : null}<span className="productMedia"><ProductPhoto key={`${p.id}:${p.imageUrl}`} product={p} imgClassName="productPhoto" placeholderClassName="productPlaceholder" /></span>
              <span className="productBody">
                <span className="productTop">
                  <strong className="productName">{p.name}</strong>
                  <span className="price">${p.price}</span>
                </span>
                <span className="muted productDesc">{p.desc || flavorNeedLabel(p)}{p.grams > 0 ? <>・<span className="nowrap"><strong className="grams">{p.grams}g ±</strong></span></> : ''}{p.note ? `・${p.note}` : ''}{p.points > 0 ? <span className="nowrap">・回饋 {p.points} 點</span> : ''}</span>
                <span className="productFooter">
                  <span className="productHint">{p.name.includes('雙重奏') ? '立即搭配 →' : p.name.includes('分享盒') ? '組裝分享盒 →' : '選口味 →'}</span>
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
        <section className="tabTop">
          <article className="card center">
            {profile?.pictureUrl && <img className="avatar" src={profile.pictureUrl} alt="" width={72} height={72} />}
            <h2>{profile?.displayName || '會員'}</h2>
            <p className="muted">{profile?.memberNo ? `會員編號 ${profile.memberNo}` : ''}</p>
            <p><strong>{balanceLabel} 點</strong>・兌換券 {vouchers.length} 張・訂單 {orders.length} 筆</p>
          </article>
          <h2>個人資料</h2>
          <article className="card">
            {profileReward.claimed
              ? <p className="muted">個人資料已完成，回饋點數已領取。</p>
              : <p className="muted">填補完成送 {profileReward.points} 點，還差：{[!memberForm.surname.trim() && '姓氏', !memberForm.title && '稱謂（先生/小姐）', !/^09\d{8}$/.test(memberForm.phone.replace(/[\s-]/g, '')) && '手機', !memberForm.birthday && '生日'].filter(Boolean).join('、') || '填完按儲存領取'}</p>}
            <label className="fieldLabel">姓氏<input className="input" value={memberForm.surname} maxLength={4} placeholder="只填姓氏，例：陳" onChange={(e) => setMemberForm((f) => ({ ...f, surname: e.target.value }))} /></label>
            <div className="fieldLabel">稱謂
              <div className="chips" style={{ marginTop: 6 }}>
                {['先生', '小姐'].map((t) => (
                  <button key={t} type="button" aria-pressed={memberForm.title === t} className={`chip btnChip ${memberForm.title === t ? 'sel' : ''}`} onClick={() => setMemberForm((f) => ({ ...f, title: t }))}>{t}</button>
                ))}
              </div>
              {memberForm.surname.trim() && memberForm.title ? <p className="muted" style={{ margin: '8px 0 0', fontWeight: 400 }}>店家會稱呼您：{memberForm.surname.trim()}{memberForm.title}</p> : null}
            </div>
            <label className="fieldLabel">手機<input className="input" value={memberForm.phone} inputMode="tel" maxLength={20} placeholder="09xxxxxxxx" onChange={(e) => setMemberForm((f) => ({ ...f, phone: e.target.value }))} /></label>
            <label className="fieldLabel">生日<input className="input" type="date" value={memberForm.birthday} onChange={(e) => setMemberForm((f) => ({ ...f, birthday: e.target.value }))} /></label>
            <label className="fieldLabel">Email（選填）<input className="input" type="email" value={memberForm.email} maxLength={120} placeholder="選填" onChange={(e) => setMemberForm((f) => ({ ...f, email: e.target.value }))} /></label>
            <button className="btn primary big" disabled={savingProfile || !profile} onClick={() => void saveMemberProfile()}>{savingProfile ? '儲存中…' : profileReward.claimed ? '儲存個人資料' : `儲存並領取 ${profileReward.points} 點`}</button>
          </article>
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

      {!picking && !checkoutOpen && <nav className="nav">
        {([['home', '首頁'], ['points', '點數兌換'], ['qr', '會員碼'], ['service', '服務'], ['member', '會員中心']] as [Tab, string][]).map(([key, label]) => (
          <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>
            <NavIcon tab={key} active={tab === key} />{tab !== key && <span className="navLabel">{label}</span>}
          </button>
        ))}
      </nav>}
    </main>
  );
}

const CSS = `
html,body{background:#f6f5f0}
.liffv2{--ink:#1f2925;--forest:#173f35;--terracotta:#d96f3d;--paper:#f6f5f0;--mist:#e8ebe5;--soft:0 8px 30px rgba(31,41,37,.08);box-sizing:border-box;max-width:430px;margin:0 auto;padding:20px 18px calc(190px + env(safe-area-inset-bottom));background:var(--paper);color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Noto Sans TC",sans-serif;min-height:100dvh;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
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
.catNav{position:sticky;top:0;z-index:15;display:flex;gap:24px;overflow-x:auto;margin:0 -18px;padding:0 18px;background:rgba(246,245,240,.95);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-bottom:1px solid rgba(31,41,37,.1);scrollbar-width:none}
.catNav::-webkit-scrollbar{display:none}
.catNav button{flex:none;min-height:48px;border:0;border-bottom:2px solid transparent;background:transparent;padding:0 2px;font-size:14px;font-weight:600;color:rgba(31,41,37,.5);cursor:pointer}
.catNav button:hover,.catNav button:focus-visible{color:var(--ink);border-bottom-color:var(--terracotta)}
#omg-flavors,#omg-order,#omg-cart{scroll-margin-top:64px}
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
.submitBtn{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(94px + env(safe-area-inset-bottom));z-index:24;width:min(394px,calc(100vw - 36px));min-height:52px;margin-top:0;box-shadow:0 12px 30px rgba(217,111,61,.35)}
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
.nav{position:fixed;left:14px;right:14px;margin:0 auto;bottom:calc(12px + env(safe-area-inset-bottom));max-width:430px;height:68px;box-sizing:border-box;display:flex;background:#fff;border:1px solid rgba(31,41,37,.1);border-radius:24px;padding:6px;box-shadow:var(--soft);z-index:25;-webkit-transform:translateZ(0);transform:translateZ(0)}
.nav button{flex:1 1 0;min-width:0;height:54px;min-height:54px;border:0;background:transparent;padding:7px 2px;border-radius:16px;font-size:13px;font-weight:600;color:rgba(31,41,37,.55);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;cursor:pointer;transition:background .2s ease,color .2s ease}
.nav button.active{background:transparent;color:var(--forest);font-weight:700}
.navHomeIcon{height:26px;width:auto;display:block;opacity:.55}
.navHomeColor{height:46px;width:auto;object-fit:contain;opacity:1;background:transparent}
.navLabel{white-space:nowrap;line-height:1.1}
.pIcon{width:25px;height:25px;flex:none;border:2px solid rgba(31,41,37,.45);border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:800;line-height:1;color:rgba(31,41,37,.55)}
.pIcon.pActive{width:38px;height:38px;background:transparent;border-color:var(--terracotta);color:var(--terracotta);font-size:17px}
.pRing{width:29px;height:29px;border:0;border-radius:50%;display:grid;place-items:center;font-size:15px}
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
.bottomBar{position:fixed;left:14px;right:14px;margin:0 auto;bottom:calc(90px + env(safe-area-inset-bottom));z-index:24;max-width:402px;box-sizing:border-box;-webkit-transform:translateZ(0);transform:translateZ(0);display:flex;align-items:center;gap:12px;background:#1c1917;color:#fff;border-radius:999px;padding:8px 8px 8px 22px;box-shadow:0 16px 36px rgba(28,25,23,.35)}
.bottomBarStatus{flex:1 1 auto;min-width:0;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bottomBarBtn{flex:none;min-height:48px;border:0;border-radius:999px;background:#c96a3b;color:#fff;font-size:15px;font-weight:700;padding:12px 22px;cursor:pointer;white-space:nowrap}
.bottomBarBtn:disabled{opacity:.45;cursor:not-allowed}
@media (max-width:380px){.nav button{font-size:12px}.balance{font-size:60px}.grid2{gap:10px}.productName{font-size:16px}.productRow{gap:12px;padding:14px}.productMedia{width:80px}.productPhoto{width:80px;height:76px}.slotGrid{grid-template-columns:repeat(3,1fr)}}
`;
