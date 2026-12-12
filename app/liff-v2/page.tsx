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
const PRODUCTS = [
  { name: 'OMG獨享杯', price: 100, flavorCount: 1, points: 1, allowDuplicate: false, desc: '任選 1 種口味' },
  { name: 'OMG雙重奏', price: 120, flavorCount: 2, points: 1, allowDuplicate: true, desc: '任選 2 種口味，可同口味' },
  { name: 'OMG分享盒', price: 420, flavorCount: 3, points: 3, allowDuplicate: false, desc: '任選 3 種口味' },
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

function db() {
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  return getDatabase(app);
}
async function postJson(path: string, body: unknown) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) throw new Error(result.error || '連線失敗，請稍後再試');
  return result;
}

export default function LiffV2() {
  const [tab, setTab] = useState<Tab>('points');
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
  const balance = points?.balance ?? 0;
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
      const val = (snap.val() || {}) as Record<string, { name?: string; soldOut?: boolean; sortOrder?: number }>;
      setFlavors(Object.entries(val).map(([id, v]) => ({ id, name: String(v?.name || ''), soldOut: Boolean(v?.soldOut), sortOrder: Number(v?.sortOrder || 0) }))
        .filter((f) => f.name).sort((a, b) => a.sortOrder - b.sortOrder));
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
          // 從 LINE 聊天點連結是外部瀏覽器（非 LIFF 瀏覽器）：自動 liff.login 會帶
          // redirectUri=目前網址，未註冊 Callback URL 的網域（Preview）會被 LINE 回 400。
          // LIFF 瀏覽器內才自動登入；外部先以訪客瀏覽，由使用者按鈕手動登入。
          if (liff.isInClient()) { liff.login({ redirectUri: `${window.location.origin}/liff-v2` }); return; }
          if (!cancelled) { setNeedsLogin(true); setStatus('尚未登入 LINE，可先瀏覽今日口味與點餐；點數、付款碼需登入。'); }
          return;
        }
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
    } catch (e) { showToast(e instanceof Error ? e.message : '付款碼產生失敗'); }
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
      showToast(`下單成功，取餐號 ${r.pickupNo || ''}，現場付款後集 ${cartPoints} 點`);
      setTab('service');
      void refreshMember();
    } catch (e) { showToast(e instanceof Error ? e.message : '下單失敗'); }
    finally { setBusy(false); }
  };

  const redeem = async (rewardType: string, title: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await postJson('/api/member/rewards/redeem', { accessToken: tokenRef.current, rewardType, idempotencyKey: window.crypto.randomUUID() });
      showToast(`已兌換${title}，到店出示兌換券`);
      void refreshMember();
    } catch (e) { showToast(e instanceof Error ? e.message : '兌換失敗'); }
    finally { setBusy(false); }
  };

  const cancelOrder = async (order: Order) => {
    if (busy) return;
    setBusy(true);
    try {
      await postJson('/api/cancel-order', { orderNo: order.orderNo, orderId: order.id, accessToken: tokenRef.current });
      showToast('訂單已取消');
      void refreshMember();
    } catch (e) { showToast(e instanceof Error ? e.message : '取消失敗'); }
    finally { setBusy(false); }
  };

  const submitWish = async () => {
    if (!wish.trim() || busy) return;
    setBusy(true);
    try {
      await postJson('/api/wishlist', { accessToken: tokenRef.current, wishText: wish.trim() });
      setWish(''); showToast('許願已送出');
    } catch (e) { showToast(e instanceof Error ? e.message : '許願失敗'); }
    finally { setBusy(false); }
  };

  const entries = Object.entries(points?.entries || {}).sort((a, b) => Number(b[1].createdAt || 0) - Number(a[1].createdAt || 0)).slice(0, 20);
  const vouchers = Object.entries(points?.rewardVouchers || {}).filter(([, v]) => v.status === 'issued');
  const qrLeft = qr ? Math.max(0, Math.ceil((qr.expiresAt - now) / 1000)) : 0;

  return (
    <main className="liffv2">
      <style>{CSS}</style>
      <header className="top">
        <div><p className="kicker">OMG! ON MY GELATO</p><h1>{profile ? `${profile.displayName}，你好` : 'OMG 會員'}</h1></div>
        <span className={`shop ${shop.isOpen ? 'open' : 'closed'}`}>{shop.isOpen ? '營業中' : '休息中'}</span>
      </header>
      {status && <div className="notice"><p>{status}</p>{needsLogin && <button className="loginBtn" onClick={manualLogin}>使用 LINE 登入</button>}</div>}
      {toast && <div className="toast">{toast}</div>}

      {tab === 'home' && (
        <section>
          <h2>今日口味</h2>
          <div className="chips">{flavors.length ? flavors.map((f) => (
            <span key={f.id} className={`chip ${f.soldOut ? 'soldout' : ''}`}>{f.name}{f.soldOut ? '・售完' : ''}</span>
          )) : <p className="muted">今日口味尚未上架</p>}</div>
          <h2>線上點餐</h2>
          {PRODUCTS.map((p) => (
            <article key={p.name} className="card product">
              <strong className="productName">{p.name}</strong>
              <p className="muted productDesc">{p.desc}・集 {p.points} 點</p>
              <div className="productFoot"><span className="price">${p.price}</span>
              <button className="btn pickBtn" onClick={() => { setPicking(p); setPicked([]); }}>選口味</button></div>
            </article>
          ))}
          {cart.length > 0 && (
            <article className="card">
              <h3>購物車</h3>
              {cart.map((i, idx) => <p key={idx} className="row"><span>{i.name}（{i.flavors.join(' / ')}）×{i.qty}</span><strong>${i.price * i.qty}</strong></p>)}
              <label className="muted">取餐時間 <input type="time" value={pickupTime} onChange={(e) => setPickupTime(e.target.value)} /></label>
              <p className="muted">現場付款・完成付款後集 {cartPoints} 點</p>
              <button className="btn primary big" disabled={busy} onClick={submitOrder}>送出訂單・${cartTotal}</button>
            </article>
          )}
        </section>
      )}

      {tab === 'points' && (
        <section>
          <article className="card center"><p className="muted">目前點數</p><div className="balance">{balance}</div>
            <div className="progress"><span style={{ width: `${Math.min(100, (balance % 10) * 10)}%` }} /></div>
            <p className="muted">集滿 10 點換一杯</p></article>
          <h2>點數兌換</h2>
          {MEMBER_REWARD_OPTIONS.map((r) => (
            <article key={r.type} className="card row"><div><strong>{r.title}</strong><p className="muted">{r.pointsCost} 點</p></div>
              <button className="btn" disabled={busy || balance < r.pointsCost} onClick={() => redeem(r.type, r.title)}>兌換</button></article>
          ))}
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
          <h2>付款碼</h2>
          <article className="card center">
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
          <article className="card"><p>集點規則</p><p className="muted">獨享杯、雙重奏各集 1 點，分享盒集 3 點；10 點換一杯。生日與活動倍率不疊加，取較高者。</p></article>
        </section>
      )}

      {picking && (
        <div className="sheetWrap" onClick={() => setPicking(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2>{picking.name}</h2><p className="muted">選 {picking.flavorCount} 種口味（已選 {picked.length}）</p>
            <div className="chips">{flavors.map((f) => (
              <button key={f.id} disabled={f.soldOut} className={`chip btnChip ${picked.includes(f.name) ? 'sel' : ''}`} onClick={() => toggleFlavor(f.name)}>
                {f.name}{picked.filter((x) => x === f.name).length > 1 ? ` ×${picked.filter((x) => x === f.name).length}` : ''}{f.soldOut ? '・售完' : ''}
              </button>))}</div>
            <button className="btn primary big" disabled={picked.length !== picking.flavorCount}
              onClick={() => { setCart((c) => [...c, { name: picking.name, price: picking.price, qty: 1, flavors: picked, points: picking.points }]); setPicking(null); }}>
              加入購物車・${picking.price}</button>
          </div>
        </div>
      )}

      <nav className="nav">
        {([['home', '首頁'], ['points', '點數兌換'], ['qr', '付款碼'], ['service', '服務'], ['member', '會員中心']] as [Tab, string][]).map(([key, label]) => (
          <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>
            {key === 'points' ? <span className="pIcon">P</span> : <span className="navSpacer" aria-hidden="true" />}<span className="navLabel">{label}</span>
          </button>
        ))}
      </nav>
    </main>
  );
}

const CSS = `
.liffv2{box-sizing:border-box;max-width:430px;margin:0 auto;padding:20px 16px calc(128px + env(safe-area-inset-bottom));background:#FAF8F5;color:#181512;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Noto Sans TC",sans-serif;min-height:100dvh}
.liffv2 *{box-sizing:border-box}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px}.top>div{min-width:0}.kicker{font-size:11px;letter-spacing:.14em;color:#B36A3C;font-weight:700;margin:0;white-space:nowrap}
h1{font-size:26px;margin:4px 0;line-height:1.2}h2{font-size:20px;margin:24px 0 10px;line-height:1.25}h3{margin:0 0 8px}
.shop{flex:none;padding:6px 12px;border-radius:999px;font-weight:700;font-size:14px;white-space:nowrap}.shop.open{background:#E3F2E6;color:#2F7A3E}.shop.closed{background:#FBE7E2;color:#D64533}
.card{background:#fff;border-radius:20px;padding:16px;margin:10px 0;box-shadow:0 2px 14px rgba(24,21,18,.06)}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}.row>*{min-width:0}.muted{color:#8A7F73;font-size:14px;line-height:1.45}
.product{display:flex;flex-direction:column;gap:4px}.productName{font-size:18px;line-height:1.3}.productDesc{margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.productFoot{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:10px}
.price{font-size:24px;font-weight:800;color:#B36A3C;white-space:nowrap}
.btn{flex:none;border:0;border-radius:999px;padding:10px 18px;background:#F3EFE9;color:#8F4F27;font-weight:700;font-size:15px;white-space:nowrap}
.pickBtn{min-width:96px;padding:12px 20px}
.btn.primary{background:#B36A3C;color:#fff}.btn.big{width:100%;padding:15px;font-size:17px;margin-top:12px}.btn.danger{background:#FBE7E2;color:#D64533}
.btn:disabled{opacity:.45}.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{background:#fff;border:1px solid #ECE5DC;border-radius:999px;padding:8px 14px;font-size:15px;white-space:nowrap;line-height:1.3}.chip.soldout{color:#B9AEA1;text-decoration:line-through}
.btnChip.sel{background:#B36A3C;color:#fff;border-color:#B36A3C}
.center{text-align:center}.balance{font-size:56px;font-weight:800;color:#8F4F27;line-height:1.1}
.progress{height:10px;background:#F3EFE9;border-radius:999px;overflow:hidden;margin:10px 0}.progress span{display:block;height:100%;background:#B36A3C;border-radius:999px}
.plus{color:#2F7A3E;white-space:nowrap}.minus{color:#D64533;white-space:nowrap}.input{width:100%;padding:14px;border-radius:14px;border:1px solid #ECE5DC;font-size:16px}
.avatar{border-radius:50%}
.notice{background:#F7ECDF;padding:16px;border-radius:18px;margin:14px 0}.notice p{margin:0;line-height:1.55;font-size:15px}
.loginBtn{display:block;width:100%;margin-top:12px;padding:13px 18px;border:0;border-radius:999px;background:#B36A3C;color:#fff;font-weight:700;font-size:16px;white-space:nowrap}
.toast{position:fixed;left:50%;bottom:calc(112px + env(safe-area-inset-bottom));transform:translateX(-50%);background:#181512;color:#fff;padding:12px 18px;border-radius:999px;z-index:30;max-width:88vw;text-align:center}
.sheetWrap{position:fixed;inset:0;background:rgba(24,21,18,.4);z-index:20;display:flex;align-items:flex-end;justify-content:center}
.sheet{background:#FAF8F5;width:100%;max-width:430px;border-radius:26px 26px 0 0;padding:22px 18px calc(22px + env(safe-area-inset-bottom));max-height:88dvh;overflow-y:auto}
.nav{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(12px + env(safe-area-inset-bottom));width:min(430px,calc(100vw - 24px));display:flex;background:rgba(255,255,255,.94);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-radius:999px;padding:6px;box-shadow:0 8px 30px rgba(24,21,18,.14);z-index:25}
.nav button{flex:1 1 0;min-width:0;height:56px;border:0;background:transparent;padding:6px 2px;border-radius:999px;font-size:13px;font-weight:600;color:#8A7F73;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px}
.nav button.active{background:#B36A3C;color:#fff}
.navLabel{white-space:nowrap;line-height:1.1}
.navSpacer{width:20px;height:20px;flex:none}
.pIcon{width:20px;height:20px;flex:none;border:2px solid currentColor;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:800;line-height:1}
@media (max-width:380px){.nav button{font-size:12px}.productDesc{font-size:13px}}
`;
