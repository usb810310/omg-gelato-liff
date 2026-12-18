import { NextResponse } from 'next/server';
import { firebaseGet } from '@/lib/firebase-server';
import { resolveOnlineProducts } from '@/lib/online-products';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// 線上商品清單：pos 節點 staff-only，前端不可直讀 RTDB pos/products，
// 由後端以 Firebase Admin 讀取，只回 onlineEnabled && active 商品的安全欄位
// （不含成本/門市專用設定；imageUrl 為 POS 上傳照片，正規化已驗證 https）。
// 讀不到或無上架商品時 fallback 現有三商品，客人照常下單；
// source 標示來源方便排查（fallback 時前端行為不變）。
export async function GET() {
  const raw = await firebaseGet<unknown>('pos/products').catch(() => null);
  const { products, source } = resolveOnlineProducts(raw);
  return NextResponse.json(
    {
      success: true,
      source,
      products: products.map((p) => ({
        id: p.id,
        name: p.name,
        price: p.price,
        desc: p.desc,
        label: p.label,
        rewardPoints: p.rewardPoints,
        weightGrams: p.weightGrams,
        flavorMinSelect: p.flavorMinSelect,
        flavorMaxSelect: p.flavorMaxSelect,
        allowDuplicate: p.allowDuplicate,
        sortOrder: p.sortOrder,
        imageUrl: p.imageUrl,
      })),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
