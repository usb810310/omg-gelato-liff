import { NextResponse } from 'next/server';
import { requirePosStaff } from '@/lib/pos-auth';
import { isPosPushConfigured, sendPosPush } from '@/lib/pos-push';

export const runtime = 'nodejs';

/**
 * POS 推播測試：店主在 POS 按「測試推播」驗證 Web Push 真的送到手機。
 * 商家登入 token 驗證（posStaff claim 或 STAFF_ALLOWED_EMAILS），
 * 與 /api/pos/orders/cancel-request 同一套；CORS 只反射 POS 正式站
 * 與 Preview（omg-pos-v2(-…)）網域，不反射任意 *.vercel.app。
 * 回 { ok, sent, failed, configured }（另附 total/removed/error 供診斷）；
 * 未設定 VAPID_PRIVATE_KEY 回 configured:false＋明確錯誤（503）。
 */
function corsHeaders(request: Request) {
  const origin = request.headers.get('origin') || '';
  const allowed = /^https:\/\/(omg-pos-v2(-[a-z0-9-]+)?\.vercel\.app|omg-pos-systems\.pages\.dev|main\.omg-pos-systems\.pages\.dev)$/.test(origin)
    ? origin : 'https://omg-pos-v2.vercel.app';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  };
}
export function OPTIONS(request: Request) { return new Response(null, { status: 204, headers: corsHeaders(request) }); }
export async function POST(request: Request) {
  const headers = corsHeaders(request);
  try {
    await requirePosStaff(request);
    if (!isPosPushConfigured()) {
      return NextResponse.json(
        {
          ok: false,
          sent: 0,
          failed: 0,
          configured: false,
          error: 'VAPID_PRIVATE_KEY 未設定，Web Push 尚未啟用，請先在 Vercel 設定環境變數後重新部署',
        },
        { status: 503, headers },
      );
    }
    const result = await sendPosPush({
      title: 'OMG POS 推播測試',
      body: 'Web Push 已連通，新訂單與取消申請會推到這支手機。',
      url: 'https://omg-pos-v2.vercel.app',
      tag: 'pos-push-test',
    });
    return NextResponse.json(
      {
        ok: result.sent > 0,
        sent: result.sent,
        failed: result.failed,
        configured: result.configured,
        total: result.total,
        removed: result.removed,
        ...(result.error ? { error: result.error } : {}),
        ...(result.sent === 0 && !result.error ? { error: '推播未送達任何裝置，請確認 POS 已開啟通知並完成訂閱' } : {}),
      },
      { headers },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '推播測試失敗';
    const status = /登入|權限|Token/.test(message) ? 401 : 500;
    console.error('[pos-push-test] 推播測試失敗', { status, message });
    return NextResponse.json(
      { ok: false, sent: 0, failed: 0, configured: isPosPushConfigured(), error: message },
      { status, headers },
    );
  }
}
