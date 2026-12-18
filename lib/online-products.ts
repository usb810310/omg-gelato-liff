// 線上商品共用 schema（POS 邊同步實作）：RTDB pos/products 每商品擴充
// onlineEnabled?:boolean、onlineLabel?:string（經典/人氣/超值/自訂/空）、
// rewardPoints?:number、weightGrams?:number、imageUrl?:string（POS 上傳照片，
// 僅接受 https URL）；既有 name/price/flavorMaxSelect/
// flavorLimit/allowDuplicate/active/sortOrder/desc（相容舊欄位 points/grams、
// flavorMinSelect）。pos 節點 staff-only，前端不可直讀：一律經後端 API
// （/api/products）與訂單後端（orders/create）共用本檔正規化，確保前後端
// 看到同一份價格/點數/口味數量。讀不到或無上架商品時 fallback 現有三商品。

export type OnlineProduct = {
  id: string;
  name: string;
  price: number;
  desc: string;
  label: string;
  rewardPoints: number;
  weightGrams: number; // 0 = 不標示克數
  flavorMinSelect: number;
  flavorMaxSelect: number | null; // null = 不限（仍受今日口味數量限制）
  allowDuplicate: boolean;
  sortOrder: number;
  imageUrl: string; // POS 上傳照片 https URL；'' = 無，前端退回去背圖/佔位
};

// fallback 現有三商品（店主定案）：獨享100/10點/100g經典、雙重120/12/140人氣、
// 分享420/0/500超值。POS 尚未上架任何線上商品或讀取失敗時用這份，客人照常下單。
export const FALLBACK_ONLINE_PRODUCTS: OnlineProduct[] = [
  { id: 'fallback-solo', name: 'OMG獨享杯', price: 100, desc: '任選 1 種口味', label: '經典', rewardPoints: 10, weightGrams: 100, flavorMinSelect: 1, flavorMaxSelect: 1, allowDuplicate: false, sortOrder: 0, imageUrl: '' },
  { id: 'fallback-duo', name: 'OMG雙重奏', price: 120, desc: '任選 2 種口味，可同口味', label: '人氣', rewardPoints: 12, weightGrams: 140, flavorMinSelect: 2, flavorMaxSelect: 2, allowDuplicate: true, sortOrder: 1, imageUrl: '' },
  { id: 'fallback-share', name: 'OMG分享盒', price: 420, desc: '任選 3 種口味', label: '超值', rewardPoints: 0, weightGrams: 500, flavorMinSelect: 3, flavorMaxSelect: 3, allowDuplicate: false, sortOrder: 2, imageUrl: '' },
];

function text(value: unknown, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function nonNegInt(value: unknown, max = 999999) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : 0;
}
function posIntOrNull(value: unknown, max = 20) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : null;
}
// POS 上傳照片：只接受 https URL 字串，異常值（http/data:/javascript:/
// 帶帳密/空白控制字元/過長）一律視為無圖，前端退回去背圖，不破版。
function httpsImageUrl(value: unknown) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return '';
    return raw;
  } catch {
    return '';
  }
}

// 口味數量：flavorMinSelect 明確存在時為 min–max 區間；否則以
// flavorMaxSelect（或舊 flavorLimit）為「必選數量」精確值，與現行
// 獨享1/雙重2/分享3 行為一致。兩者皆無/0 = 免選口味。
function flavorRange(row: Record<string, unknown>) {
  const max = posIntOrNull(row.flavorMaxSelect) ?? posIntOrNull(row.flavorLimit);
  const minRaw = posIntOrNull(row.flavorMinSelect);
  if (minRaw !== null) return { min: minRaw, max: max !== null && max >= minRaw ? max : null };
  if (max !== null) return { min: max, max };
  return { min: 0, max: 0 as number | null };
}

function normalizeOne(id: string, raw: unknown): OnlineProduct | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  // 只回 onlineEnabled && active；active 缺欄位視為啟用（舊商品相容），
  // 明確 false 才下架。onlineEnabled 必須明確 true 才上架線上。
  if (row.onlineEnabled !== true || row.active === false) return null;
  const name = text(row.name, 40);
  const price = nonNegInt(row.price, 999999);
  if (!name || price <= 0) return null;
  const range = flavorRange(row);
  return {
    id: text(row.id, 80) || id,
    name,
    price,
    desc: text(row.desc, 120),
    label: text(row.onlineLabel, 12),
    rewardPoints: nonNegInt(row.rewardPoints ?? row.points, 9999),
    weightGrams: nonNegInt(row.weightGrams ?? row.grams, 99999),
    flavorMinSelect: range.min,
    flavorMaxSelect: range.max,
    allowDuplicate: row.allowDuplicate === true,
    sortOrder: Number.isFinite(Number(row.onlineSortOrder)) && row.onlineSortOrder != null && row.onlineSortOrder !== '' ? Number(row.onlineSortOrder) : (Number.isFinite(Number(row.sortOrder)) ? Number(row.sortOrder) : 9999),
    imageUrl: httpsImageUrl(row.imageUrl),
  };
}

// pos/products 可能是物件（id -> 商品）或陣列；正規化後依 onlineSortOrder（無值退回 sortOrder）排序。
// 無上架商品（空清單/格式不符）回空陣列，由呼叫端決定 fallback。
export function normalizeOnlineProducts(raw: unknown): OnlineProduct[] {
  const entries: Array<[string, unknown]> = Array.isArray(raw)
    ? raw.map((row, i) => [String((row as Record<string, unknown>)?.id ?? i), row])
    : raw && typeof raw === 'object'
      ? Object.entries(raw as Record<string, unknown>)
      : [];
  const seen = new Set<string>();
  const products: OnlineProduct[] = [];
  for (const [id, row] of entries) {
    const product = normalizeOne(id, row);
    if (!product || seen.has(product.id)) continue;
    seen.add(product.id);
    products.push(product);
  }
  return products.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-Hant'));
}

// 讀不到（null/例外由呼叫端傳 null）或空清單 -> fallback 三商品。
export function resolveOnlineProducts(raw: unknown): { products: OnlineProduct[]; source: 'pos' | 'fallback' } {
  const products = normalizeOnlineProducts(raw);
  return products.length
    ? { products, source: 'pos' }
    : { products: FALLBACK_ONLINE_PRODUCTS, source: 'fallback' };
}

// 名稱對應：POS 名稱（獨享杯）與舊 LIFF 名稱（OMG獨享杯）視為同一商品，
// 確保舊購物車/舊訂單品項仍能對應；productId 優先。
function normalizeName(name: string) {
  return name.replace(/^OMG/i, '').replace(/[\s　]/g, '').toLowerCase();
}
export function findOnlineProduct(
  products: OnlineProduct[],
  ref: { productId?: unknown; name?: unknown },
): OnlineProduct | null {
  const productId = text(ref.productId, 80);
  if (productId) {
    const byId = products.find((p) => p.id === productId);
    if (byId) return byId;
  }
  const name = text(ref.name, 40);
  if (!name) return null;
  return products.find((p) => p.name === name)
    || products.find((p) => normalizeName(p.name) === normalizeName(name))
    || null;
}

export type ValidatedOrderItem = {
  productId: string;
  name: string;
  price: number;
  qty: number;
  points: number;
  rewardPoints: number;
  flavorDisplay: string;
  flavorMinSelect: number;
  flavorMaxSelect: number | null;
  allowDuplicate: boolean;
};

// 訂單品項驗證：價格/點數一律以 catalog 為準，不信前端；前端有傳 price
// 且與 catalog 不符（改價或價格剛更新）直接拒絕，請客人重新整理確認。
export function validateOrderItems(value: unknown, products: OnlineProduct[]): ValidatedOrderItem[] {
  if (!Array.isArray(value) || !value.length || value.length > 30) throw new Error('訂單品項無效');
  const items = value.map((raw) => {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const product = findOnlineProduct(products, { productId: item.productId, name: item.name });
    if (!product) throw new Error(`「${text(item.name, 40) || '商品'}」目前未上架線上訂購，請重新整理頁面`);
    if (item.price !== undefined && item.price !== null && Number(item.price) !== product.price) {
      throw new Error(`${product.name} 價格已更新為 $${product.price}，請重新整理頁面確認後再下單`);
    }
    const qty = Number(item.qty ?? item.quantity ?? 0);
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error('訂單品項或數量無效');
    return {
      productId: product.id,
      name: product.name,
      price: product.price,
      qty,
      points: product.rewardPoints,
      rewardPoints: product.rewardPoints,
      flavorDisplay: text(item.flavorDisplay, 240),
      flavorMinSelect: product.flavorMinSelect,
      flavorMaxSelect: product.flavorMaxSelect,
      allowDuplicate: product.allowDuplicate,
    };
  });
  const totalQty = items.reduce((sum, item) => sum + item.qty, 0);
  // 單筆總數量上限：正常客人（含多盒分享盒）遠低於此，擋的是腳本灌單。
  if (totalQty > 30) throw new Error('單筆訂單最多 30 份，大量訂購請直接聯絡門市');
  return items;
}

// 口味數量驗證（今日口味/售完由呼叫端另查）：數量須落在 min–max，
// 不可重複選味的商品出現重複口味直接拒絕。
export function validateFlavorCounts(items: ValidatedOrderItem[]) {
  for (const item of items) {
    const picked = item.flavorDisplay.split('+').map((f) => f.trim()).filter(Boolean);
    if (picked.length < item.flavorMinSelect
      || (item.flavorMaxSelect !== null && picked.length > item.flavorMaxSelect)) {
      const need = item.flavorMaxSelect === null
        ? `至少選 ${item.flavorMinSelect} 種口味`
        : item.flavorMinSelect === item.flavorMaxSelect
          ? item.flavorMinSelect === 0 ? '不需選口味' : `需要選 ${item.flavorMinSelect} 種口味`
          : `需要選 ${item.flavorMinSelect}–${item.flavorMaxSelect} 種口味`;
      throw new Error(`${item.name} ${need}，請重新選擇`);
    }
    if (!item.allowDuplicate && new Set(picked).size !== picked.length) {
      throw new Error(`${item.name} 不可重複選同一種口味，請重新選擇`);
    }
  }
}
