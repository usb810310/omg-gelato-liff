import { NextResponse } from 'next/server';
import { requirePosStaff } from '@/lib/pos-auth';
import {
  applyLegacyPointsConversion,
  previewLegacyPointsConversion,
} from '@/lib/points-legacy-conversion';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 舊點數乘 10 換算（商家後台，Preview 先預覽）：
 * POST { mode: 'preview' } → 預覽清單（會員數、換算前後總點數、遮罩清單），不改資料。
 * POST { mode: 'apply', confirm: '舊點數乘10' } → 正式執行；
 *   另需環境變數 POINTS_LEGACY_CONVERSION_ENABLED=true 才放行，防誤觸與重複執行。
 */
export async function POST(request: Request) {
  try {
    await requirePosStaff(request);
    const body = await request.json().catch(() => ({}));
    const mode = body?.mode === 'apply' ? 'apply' : 'preview';
    if (mode === 'preview') {
      const preview = await previewLegacyPointsConversion();
      return NextResponse.json({ success: true, mode, ...preview }, {
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (body?.confirm !== '舊點數乘10') {
      return NextResponse.json(
        { success: false, error: '請先看預覽清單，確認後再執行換算' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const result = await applyLegacyPointsConversion();
    return NextResponse.json({ success: true, mode, ...result }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '舊點數換算失敗';
    const status = /登入|權限/.test(message) ? 401
      : /尚未開放|已執行/.test(message) ? 409 : 500;
    return NextResponse.json({ success: false, error: message }, {
      status,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}
