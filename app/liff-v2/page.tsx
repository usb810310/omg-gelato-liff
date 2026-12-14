'use client';

// OMG LIFF v2：五分頁膠囊導航（首頁/點數兌換/付款碼/服務/會員中心），接現有後端 API。
// 資料來源：RTDB todayFlavors/businessHours/announcements（公開讀）＋ /api/*（LINE token 驗證）。
// LINE Pay 目前後端回 503 暫停，介面先顯示現場付款；啟用後再接 /api/linepay/request。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import liff from '@line/liff';
import QRCode from 'qrcode';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getDatabase, onValue, ref } from 'firebase/database';
import { getShopStatus, type BusinessHours } from '@/lib/business-hours';
import { MEMBER_REWARD_OPTIONS } from '@/lib/member-rewards';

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
// 已註冊 LINE Login Callback URL 的網域：外部瀏覽器也可自動登入。
// 其他 Preview 網域未註冊，自動登入會被 LINE 回 400，維持訪客瀏覽＋手動按鈕。
const AUTO_LOGIN_ORIGINS = new Set([
  'https://omg-gelato-omg-liff.vercel.app',
  'https://omg-gelato-git-feat-liff-v2-five-tab-omg-liff.vercel.app',
]);
const PRODUCTS = [
  { name: 'OMG獨享杯', price: 100, flavorCount: 1, points: 1, allowDuplicate: false, desc: '任選 1 種口味' },
  { name: 'OMG雙重奏', price: 120, flavorCount: 2, points: 1, allowDuplicate: true, desc: '任選 2 種口味，可同口味' },
  { name: 'OMG分享盒', price: 420, flavorCount: 3, points: 0, allowDuplicate: false, desc: '任選 3 種口味' },
] as const;

type Tab = 'home' | 'points' | 'qr' | 'service' | 'member';
type Flavor = { id: string; name: string; soldOut: boolean; sortOrder: number };
type CartItem = { name: string; price: number; qty: number; flavors: string[]; points: number };
type Order = Record<string, unknown> & { id?: string; orderNo?: string; pickupNo?: string; status?: string; total?: number; items?: Array<{ name?: string; qty?: number; flavorDisplay?: string }> };
type Points = { balance?: number; entries?: Record<string, { delta?: number; type?: string; sourceLabel?: string; createdAt?: number; orderNo?: string }>; rewardVouchers?: Record<string, { id?: string; title?: string; pointsCost?: number; status?: string; issuedAt?: number }> };

const STATUS_LABEL: Record<string, string> = {
  waiting_accept: '待接單', pending: '待接單', accepted: '已接單', preparing: '製作中',
  ready: '可取餐', completed: '已完成', cancelled: '已取消', rejected: '已拒單', voided: '已作廢',
};

const PAGE_HEAD: Record<Tab, { kicker: string; title: string; desc: string }> = {
  home: { kicker: 'OMG! ON MY GELATO', title: '今天想吃什麼口味？', desc: '今日口味每日新鮮上架，線上點餐到店取餐。' },
  points: { kicker: 'POINTS', title: '點數兌換', desc: '獨享杯、雙重奏各集 1 點，分享盒不集點。' },
  qr: { kicker: 'PAYMENT CODE', title: '付款碼', desc: '結帳時出示給店員掃描，快速集點。' },
  service: { kicker: 'SERVICE', title: '服務', desc: '訂單狀態、許願池與門市資訊。' },
  member: { kicker: 'MEMBER CENTER', title: '會員中心', desc: '你的點數、兌換券與集點規則。' },
};

function NavIcon({ tab, active }: { tab: Tab; active: boolean }) {
  const common = { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (tab === 'home') return <svg {...common}><path d="M3 11.5 12 4l9 7.5" /><path d="M5.5 10v9h13v-9" /><path d="M9.5 19v-5h5v5" /></svg>;
  if (tab === 'points') return active
    ? <span className="pIcon pActive"><span className="pRing">P</span></span>
    : <span className="pIcon">P</span>;
  if (tab === 'qr') return <svg {...common}><circle cx="12" cy="12" r="8.5" /><path d="M12 7v10M15 9.2c-.6-.8-1.7-1.2-3-1.2-1.7 0-3 .9-3 2.1 0 2.9 6 1.5 6 4 0 1.2-1.3 2.1-3 2.1-1.3 0-2.4-.5-3-1.3" /></svg>;
  if (tab === 'service') return <svg {...common}><path d="M4 16a8 8 0 0 1 16 0" /><path d="M2.5 16h19" /><path d="M12 8V6.5" /></svg>;
  return <svg {...common}><circle cx="12" cy="8" r="3.6" /><path d="M5 20c1.4-3.2 4-4.8 7-4.8s5.6 1.6 7 4.8" /></svg>;
}

function db() {
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  return getDatabase(app);
}
const TECHNICAL_ERROR = /SDK|FIREBASE|_JSON|PRIVATE_KEY|SERVICE_ACCOUNT|process\.env|stack|undefined|null|TypeError|ReferenceError/i;
function friendlyError(message: unknown, fallback = '連線失敗，請稍後再試') {
  const text = typeof message === 'string' ? message : '';
  if (!text || TECHNICAL_ERROR.test(text) || text.length > 60) {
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
  const [tab, setTab] = useState<Tab>(() => {
    if (typeof window !== 'undefined') {
      const q = new URLSearchParams(window.location.search).get('tab');
      if (q === 'home' || q === 'points' || q === 'qr' || q === 'service' || q === 'member') return q;
    }
    return 'points';
  });
  const [profile, setProfile] = useState<{ userId: string; displayName: string; pictureUrl?: string; memberNo?: string } | null>(null);
  const [status, setStatus] = useState('載入中…');
  const [flavors, setFlavors] = useState<Flavor[]>([]);
  const [hours, setHours] = useState<BusinessHours | null>(null);
  const [points, setPoints] = useState<Points | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [picking, setPicking] = useState<(typeof PRODUCTS)[number] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [pickupTime, setPickupTime] = useState('');
  const [qr, setQr] = useState<{ dataUrl: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [toast, setToast] = useState('');
  const [wish, setWish] = useState('');
  const tokenRef = useRef('');

  const shop = useMemo(() => getShopStatus(hours, new Date(now)), [hours, now]);
  const balance = Math.max(0, points?.balance ?? 0);
  // 點數可累積超過 10 點：每 10 點為一段，進度顯示目前段（餘數/10）。
  const redeemableSets = Math.floor(balance / 10);
  const segmentPoints = balance % 10;
  const segmentFilled = segmentPoints === 0 && balance > 0 ? 10 : segmentPoints;
  const cartTotal = cart.reduce((s, i) => s + i.price * i.qty, 0);
  const cartPoints = cart.reduce((s, i) => s + i.points * i.qty, 0);

  const showToast = (msg: string) => { setToast(msg); window.setTimeout(() => setToast(''), 3200); };

  const refreshMember = useCallback(async () => {
    const accessToken = tokenRef.current;
    if (!accessToken) return;
    const [p, o] = await Promise.allSettled([
      postJson('/api/member/points', { accessToken }),
      postJson('/api/orders', { accessToken }),
    ]);
    if (p.status === 'fulfilled') setPoints(p.value.points || {});
    if (o.status === 'fulfilled') setOrders(o.value.orders || []);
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
    });
    const off2 = onValue(ref(db(), 'businessHours'), (snap) => setHours(snap.val() as BusinessHours | null));
    return () => { off1(); off2(); };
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
            if (!cancelled) setStatus('正在自動登入 LINE…');
            liff.login({ redirectUri: `${window.location.origin}/liff-v2` });
            return;
          }
          if (!cancelled) { setNeedsLogin(true); setStatus('尚未登入 LINE，可先瀏覽今日口味與點餐；點數、付款碼需登入。'); }
          return;
        }
        sessionStorage.removeItem('omg-liff-auto-login-at');
        tokenRef.current = liff.getAccessToken() || '';
        const p = await liff.getProfile();
        let memberNo = '';
        try {
          const r = await postJson('/api/member/profile', { accessToken: tokenRef.current });
          memberNo = String(r.profile?.memberNo || '');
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

  // 付款碼：90 秒短效 token，60 秒自動刷新
  const loadQr = useCallback(async () => {
    if (!tokenRef.current) return;
    try {
      const r = await postJson('/api/member/qr', { accessToken: tokenRef.current, mode: 'member' });
      const dataUrl = await QRCode.toDataURL(r.token, { errorCorrectionLevel: 'M', margin: 2, width: 280, color: { dark: '#181512', light: '#ffffff' } });
      setQr({ dataUrl, expiresAt: Number(r.expiresAt || Date.now() + 90_000) });
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '付款碼暫時無法產生，請稍後再試')); }
  }, []);
  useEffect(() => {
    if (tab !== 'qr') return;
    void loadQr();
    const t = window.setInterval(() => void loadQr(), 60_000);
    return () => window.clearInterval(t);
  }, [tab, loadQr]);
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, []);

  const manualLogin = () => {
    // redirectUri 必須與 LINE Login channel 已註冊的 Callback URL 完全一致，
    // 未註冊的網域（新 Preview）按下去仍會 400，需先在 LINE Developers 加入。
    liff.login({ redirectUri: `${window.location.origin}/liff-v2` });
  };

  const toggleFlavor = (name: string) => {
    if (!picking) return;
    setPicked((prev) => {
      const count = prev.filter((f) => f === name).length;
      if (count > 0 && (!picking.allowDuplicate || prev.length >= picking.flavorCount)) return prev.filter((f) => f !== name);
      if (prev.length >= picking.flavorCount) return prev;
      return [...prev, name];
    });
  };

  const submitOrder = async () => {
    if (!cart.length || busy) return;
    setBusy(true);
    try {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
      const r = await postJson('/api/orders/create', {
        accessToken: tokenRef.current,
        order: {
          source: profile ? 'LIFF' : 'WEB_GUEST',
          userId: profile?.userId || null,
          pickupDate: today,
          pickupTime: pickupTime || new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(Date.now() + 15 * 60000)),
          payment: '現場付款', paymentMethod: 'ONSITE_CASH',
          items: cart.map((i) => ({ name: i.name, qty: i.qty, flavorDisplay: i.flavors.join(' / ') })),
        },
      });
      setCart([]);
      showToast(`下單成功，取餐號 ${r.pickupNo || ''}${cartPoints > 0 ? `，現場付款後集 ${cartPoints} 點` : ''}`);
      setTab('service');
      void refreshMember();
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '下單失敗，請稍後再試')); }
    finally { setBusy(false); }
  };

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

  const cancelOrder = async (order: Order) => {
    if (busy) return;
    setBusy(true);
    try {
      await postJson('/api/cancel-order', { orderNo: order.orderNo, orderId: order.id, accessToken: tokenRef.current });
      showToast('訂單已取消');
      void refreshMember();
    } catch (e) { showToast(friendlyError(e instanceof Error ? e.message : '', '取消失敗，請稍後再試')); }
    finally { setBusy(false); }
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

  const entries = Object.entries(points?.entries || {}).sort((a, b) => Number(b[1].createdAt || 0) - Number(a[1].createdAt || 0)).slice(0, 20);
  const vouchers = Object.entries(points?.rewardVouchers || {}).filter(([, v]) => v.status === 'issued');
  const qrLeft = qr ? Math.max(0, Math.ceil((qr.expiresAt - now) / 1000)) : 0;

  return (
    <main className="liffv2">
      <style>{CSS}</style>
      <header className="pageHead">
        <div className="pageHeadRow">
          <p className="kicker">{PAGE_HEAD[tab].kicker}</p>
          <span className={`shop ${shop.isOpen ? 'open' : 'closed'}`}>{shop.isOpen ? '營業中' : '休息中'}</span>
        </div>
        <h1>{tab === 'home' && profile ? `${profile.displayName}，今天想吃什麼？` : PAGE_HEAD[tab].title}</h1>
        <p className="pageDesc">{PAGE_HEAD[tab].desc}</p>
      </header>
      {status && <div className="notice"><p>{status}</p>{needsLogin && <button className="loginBtn" onClick={manualLogin}>使用 LINE 登入</button>}</div>}
      {toast && <div className="toast">{toast}</div>}

      {tab === 'home' && (
        <section>
          <h2>今日口味</h2>
          <div className="chips">{flavors.length ? flavors.map((f) => (
            <span key={f.id} className={`chip ${f.soldOut ? 'soldout' : ''}`}>{f.name}{f.soldOut ? '・售完' : ''}</span>
          )) : <p className="muted">今日口味尚未上架</p>}</div>
          <div className="sectionRow"><h2>線上點餐</h2><span className="sectionNote">現場付款</span></div>
          <div className="grid2">
          {PRODUCTS.map((p) => (
            <article key={p.name} className="card product">
              <span className="iconTile" aria-hidden="true">{p.flavorCount === 1 ? '🍨' : p.flavorCount === 2 ? '🍦' : '🎁'}</span>
              <strong className="productName">{p.name}</strong>
              <p className="muted productDesc">{p.desc}{p.points > 0 ? `・集 ${p.points} 點` : '・不集點'}</p>
              <span className="price">${p.price}</span>
              <button className="btn primary cardBtn" onClick={() => { setPicking(p); setPicked([]); }}>選口味</button>
            </article>
          ))}
          </div>
          {cart.length > 0 && (
            <article className="card">
              <h3>購物車</h3>
              {cart.map((i, idx) => <p key={idx} className="row"><span>{i.name}（{i.flavors.join(' / ')}）×{i.qty}</span><strong>${i.price * i.qty}</strong></p>)}
              <label className="muted">取餐時間 <input type="time" value={pickupTime} onChange={(e) => setPickupTime(e.target.value)} /></label>
              <p className="muted">現場付款{cartPoints > 0 ? `・完成付款後集 ${cartPoints} 點` : ''}</p>
              <button className="btn primary big" disabled={busy} onClick={submitOrder}>送出訂單・${cartTotal}</button>
            </article>
          )}
        </section>
      )}

      {tab === 'points' && (
        <section>
          <article className="pointsCard">
            <p className="pointsKicker">MY POINTS</p>
            <div className="balanceRow"><span className="balance">{balance}</span><span className="balanceUnit">點</span></div>
            <div className="progress" role="img" aria-label={`目前進度 ${segmentFilled} / 10 點`}><span style={{ width: `${segmentFilled * 10}%` }} /></div>
            <p className="pointsHint">{redeemableSets > 0
              ? `已可兌換 ${redeemableSets} 次（每 10 點）・目前進度 ${segmentPoints} / 10 點${segmentPoints > 0 ? `，再集 ${10 - segmentPoints} 點多兌換 1 次` : ''}`
              : `目前進度 ${segmentPoints} / 10 點，再集 ${10 - segmentPoints} 點可兌換好禮`}</p>
            <p className="pointsSubHint">點數可持續累積，不以 10 點為上限</p>
          </article>
          <div className="sectionRow"><h2>兌換好禮</h2><span className="sectionNote">兌換後發券至下方</span></div>
          <div className="grid2">
          {MEMBER_REWARD_OPTIONS.map((r) => (
            <article key={r.type} className="card product">
              <span className="iconTile" aria-hidden="true">{r.type.includes('duet') ? '🍨' : '🍦'}</span>
              <strong className="productName">{r.title}</strong>
              <p className="muted productDesc">{r.description}</p>
              <span className="price">{r.pointsCost} 點</span>
              <button className="btn primary cardBtn" disabled={busy || balance < r.pointsCost} onClick={() => redeem(r.type, r.title)}>立即兌換</button>
            </article>
          ))}
          </div>
          {vouchers.length > 0 && <><h2>我的兌換券</h2>{vouchers.map(([id, v]) => (
            <article key={id} className="card row"><strong>{v.title}</strong><span className="muted">到店出示核銷</span></article>))}</>}
          <h2>點數紀錄</h2>
          {entries.length ? entries.map(([id, e]) => (
            <article key={id} className="card row"><span>{e.sourceLabel || e.type || '點數異動'}{e.orderNo ? `・${e.orderNo}` : ''}</span>
              <strong className={Number(e.delta) >= 0 ? 'plus' : 'minus'}>{Number(e.delta) >= 0 ? '+' : ''}{e.delta}</strong></article>
          )) : <p className="muted">尚無點數紀錄</p>}
        </section>
      )}

      {tab === 'qr' && (
        <section className="center">
          <article className="card center qrCard">
            {qr ? <img src={qr.dataUrl} alt="會員付款碼" width={240} height={240} /> : <p className="muted">產生中…</p>}
            <p className="muted">{profile?.memberNo ? `會員編號 ${profile.memberNo}・` : ''}{qrLeft} 秒後自動刷新</p>
            <p><strong>{balance} 點</strong></p>
            <button className="btn" onClick={() => void loadQr()}>立即刷新</button>
          </article>
          <p className="muted">結帳時出示給店員掃描集點</p>
        </section>
      )}

      {tab === 'service' && (
        <section>
          <h2>我的訂單</h2>
          {orders.length ? orders.slice(0, 10).map((o) => (
            <article key={String(o.id || o.orderNo)} className="card">
              <p className="row"><strong>取餐號 {o.pickupNo || o.orderNo}</strong><span className="chip">{STATUS_LABEL[String(o.status || '')] || o.status}</span></p>
              {(o.items || []).map((i, idx) => <p key={idx} className="muted">{i.name}（{i.flavorDisplay}）×{i.qty}</p>)}
              <p className="row"><span className="muted">現場付款</span><strong>${o.total}</strong></p>
              {['waiting_accept', 'pending'].includes(String(o.status)) && (
                <button className="btn danger" disabled={busy} onClick={() => cancelOrder(o)}>免費取消訂單</button>)}
            </article>
          )) : <p className="muted">尚無訂單</p>}
          <h2>許願池</h2>
          <article className="card">
            <input className="input" value={wish} onChange={(e) => setWish(e.target.value)} placeholder="想吃什麼口味？" maxLength={40} />
            <button className="btn primary big" disabled={busy || !wish.trim()} onClick={submitWish}>送出許願</button>
          </article>
          <h2>門市資訊</h2>
          <article className="card"><p>宜蘭縣羅東鎮大新里和平路 79 號</p><p className="muted">{shop.isOpen ? '營業中' : '休息中'}・手工義式冰淇淋</p></article>
        </section>
      )}

      {tab === 'member' && (
        <section>
          <article className="card center">
            {profile?.pictureUrl && <img className="avatar" src={profile.pictureUrl} alt="" width={72} height={72} />}
            <h2>{profile?.displayName || '會員'}</h2>
            <p className="muted">{profile?.memberNo ? `會員編號 ${profile.memberNo}` : ''}</p>
            <p><strong>{balance} 點</strong>・兌換券 {vouchers.length} 張・訂單 {orders.length} 筆</p>
          </article>
          <article className="card"><p>集點規則</p><p className="muted">獨享杯、雙重奏各集 1 點，分享盒不集點。生日與活動倍率不疊加，取較高者。</p></article>
        </section>
      )}

      {picking && (
        <div className="sheetWrap" onClick={() => setPicking(null)}>
          <div className="sheet" role="dialog" aria-modal="true" aria-label={`選擇${picking.name}口味`} onClick={(e) => e.stopPropagation()}>
            <div className="sheetHandle" aria-hidden="true" />
            <h2>{picking.name}</h2><p className="muted">選 {picking.flavorCount} 種口味（已選 {picked.length}）</p>
            <div className="sheetBody">
              {flavors.length ? (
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
              {flavors.length > 0 && flavors.every((f) => f.soldOut) && (
                <p className="muted sheetSoldOutNote">今日口味已全數售完，請稍後再試。</p>
              )}
            </div>
            <div className="sheetFooter">
              <button className="btn primary big" disabled={!flavors.some((f) => !f.soldOut) || picked.length !== picking.flavorCount}
                onClick={() => { setCart((c) => [...c, { name: picking.name, price: picking.price, qty: 1, flavors: picked, points: picking.points }]); setPicking(null); }}>
                {flavors.length ? `加入購物車・$${picking.price}` : '今日口味尚未上架，請稍後再試'}</button>
              <button className="btn big sheetCancel" onClick={() => setPicking(null)}>取消</button>
            </div>
          </div>
        </div>
      )}

      <div style={{ textAlign: 'center', color: '#AEAEB2', fontSize: 11, marginTop: 28 }}>Preview 2026-12-14 · LIFF SDK {typeof liff.getVersion === 'function' ? liff.getVersion() : '2.32.1'}</div>
      {!picking && <nav className="nav">
        {([['home', '首頁'], ['points', '點數兌換'], ['qr', '付款碼'], ['service', '服務'], ['member', '會員中心']] as [Tab, string][]).map(([key, label]) => (
          <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>
            <NavIcon tab={key} active={tab === key} /><span className="navLabel">{label}</span>
          </button>
        ))}
      </nav>}
    </main>
  );
}

const CSS = `
.liffv2{box-sizing:border-box;max-width:430px;margin:0 auto;padding:26px 18px calc(132px + env(safe-area-inset-bottom));background:#F5F5F7;color:#1D1D1F;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Noto Sans TC",sans-serif;min-height:100dvh}
.liffv2 *{box-sizing:border-box}
.pageHead{margin-bottom:18px}.pageHeadRow{display:flex;justify-content:space-between;align-items:center;gap:12px}
.kicker{font-size:13px;letter-spacing:.18em;color:#0071E3;font-weight:700;margin:0;white-space:nowrap}
h1{font-size:34px;margin:8px 0 6px;line-height:1.2;letter-spacing:-.01em}h2{font-size:22px;margin:26px 0 12px;line-height:1.25}h3{margin:0 0 8px}
.pageDesc{color:#86868B;font-size:15px;line-height:1.6;margin:0}
.shop{flex:none;padding:6px 12px;border-radius:999px;font-weight:700;font-size:13px;white-space:nowrap}.shop.open{background:#E3F2E6;color:#248A3D}.shop.closed{background:#FFE9E7;color:#D70015}
.sectionRow{display:flex;justify-content:space-between;align-items:baseline;gap:12px}.sectionRow h2{margin-bottom:12px}.sectionNote{color:#86868B;font-size:13px;white-space:nowrap}
.card{background:#fff;border:1px solid rgba(0,0,0,.04);border-radius:20px;padding:18px;margin:10px 0;box-shadow:0 2px 12px rgba(0,0,0,.06)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}.grid2 .card{margin:0}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}.row>*{min-width:0}.muted{color:#86868B;font-size:14px;line-height:1.5}
.product{display:flex;flex-direction:column;align-items:flex-start;gap:6px}
.iconTile{width:52px;height:52px;border-radius:16px;background:#F5F5F7;display:grid;place-items:center;font-size:27px;margin-bottom:6px}
.productName{font-size:17px;line-height:1.35}.productDesc{margin:0}
.price{font-size:21px;font-weight:800;color:#1D1D1F;white-space:nowrap;margin-top:4px}
.btn{flex:none;border:0;border-radius:999px;padding:10px 18px;background:#E8E8ED;color:#0071E3;font-weight:700;font-size:15px;white-space:nowrap;cursor:pointer}
.btn.primary{background:#0071E3;color:#fff}.btn.big{width:100%;padding:15px;font-size:17px;margin-top:12px}.btn.danger{background:#FFE9E7;color:#D70015}
.cardBtn{width:100%;padding:13px;margin-top:10px;font-size:16px}
.btn:disabled{opacity:.45}.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{background:#fff;border:1px solid #D2D2D7;border-radius:999px;padding:9px 15px;font-size:15px;white-space:nowrap;line-height:1.3}.chip.soldout{color:#AEAEB2;text-decoration:line-through}
.btnChip.sel{background:#0071E3;color:#fff;border-color:#0071E3}
.center{text-align:center}
.pointsCard{background:linear-gradient(135deg,#1D1D1F,#3A3A3C);border-radius:30px;padding:26px 24px;color:#fff;box-shadow:0 16px 36px rgba(0,0,0,.22);margin:6px 0 4px}
.pointsKicker{letter-spacing:.2em;font-weight:800;font-size:13px;margin:0;opacity:.92}
.balanceRow{display:flex;align-items:baseline;gap:8px;margin:6px 0 4px}.balance{font-size:72px;font-weight:800;line-height:1.05;letter-spacing:-.02em}.balanceUnit{font-size:20px;font-weight:700}
.progress{height:12px;background:rgba(255,255,255,.35);border-radius:999px;overflow:hidden;margin:14px 0 12px}.progress span{display:block;height:100%;background:#fff;border-radius:999px;transition:width .4s ease}
.pointsHint{margin:0;font-size:15px;line-height:1.55}.pointsSubHint{margin:6px 0 0;font-size:13px;opacity:.75;white-space:nowrap}
.qrCard{padding:26px 18px}.qrCard img{max-width:100%;height:auto}
.plus{color:#248A3D;white-space:nowrap}.minus{color:#D70015;white-space:nowrap}.input{width:100%;padding:14px;border-radius:16px;border:1px solid #D2D2D7;font-size:16px;background:#fff}
.avatar{border-radius:50%}
.notice{background:#F5F5F7;padding:16px;border-radius:20px;margin:0 0 16px}.notice p{margin:0;line-height:1.55;font-size:15px}
.loginBtn{display:block;width:100%;margin-top:12px;padding:13px 18px;border:0;border-radius:999px;background:#0071E3;color:#fff;font-weight:700;font-size:16px;white-space:nowrap;cursor:pointer}
.toast{position:fixed;left:50%;bottom:calc(118px + env(safe-area-inset-bottom));transform:translateX(-50%);background:rgba(29,29,31,.92);color:#fff;padding:12px 18px;border-radius:999px;z-index:30;max-width:88vw;text-align:center}
.sheetWrap{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:60;display:flex;align-items:flex-end;justify-content:center}
.sheet{background:#F5F5F7;width:100%;max-width:430px;border-radius:28px 28px 0 0;padding:14px 18px 0;max-height:88dvh;display:flex;flex-direction:column;box-shadow:0 -12px 40px rgba(0,0,0,.18)}
.sheetHandle{width:40px;height:5px;border-radius:999px;background:#C7C7CC;margin:2px auto 14px;flex:none}
.sheet h2{margin-top:0}
.sheetBody{overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 0 16px;min-height:96px}
.sheetEmpty{background:#fff;border-radius:20px;padding:28px 18px;text-align:center}
.sheetEmpty strong{font-size:18px}
.sheetEmpty p{margin:8px 0 0}
.sheetSoldOutNote{text-align:center;margin:14px 0 0}
.sheetFooter{flex:none;background:#F5F5F7;padding:12px 0 calc(16px + env(safe-area-inset-bottom));border-top:1px solid rgba(0,0,0,.06)}
.sheetCancel{margin-top:8px}
.nav{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom));width:min(430px,calc(100vw - 28px));display:flex;background:rgba(255,255,255,.96);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border:1px solid rgba(0,0,0,.08);border-radius:999px;padding:7px;box-shadow:0 10px 32px rgba(0,0,0,.14);z-index:25}
.nav button{flex:1 1 0;min-width:0;height:60px;border:0;background:transparent;padding:7px 2px;border-radius:999px;font-size:13px;font-weight:600;color:#6E6E73;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;cursor:pointer;transition:background .25s ease}
.nav button.active{background:#E8E8ED;color:#0071E3;font-weight:700}
.navLabel{white-space:nowrap;line-height:1.1}
.pIcon{width:25px;height:25px;flex:none;border:2px solid #6E6E73;border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:800;line-height:1;color:#6E6E73}
.pIcon.pActive{background:#0071E3;border-color:#0071E3;color:#fff}
.pRing{width:19px;height:19px;border:1.6px solid #fff;border-radius:50%;display:grid;place-items:center;font-size:11px}
@media (max-width:380px){.nav button{font-size:12px}h1{font-size:30px}.balance{font-size:60px}}
`;
