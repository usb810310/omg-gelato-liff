import { NextResponse } from 'next/server';

const allowedOrigins = new Set([
  'https://my-liff-app-xi.vercel.app',
  'https://omg-gelato-omg-liff.vercel.app',
  'https://omg-gelato-git-main-omg-liff.vercel.app',
  'https://omg-gelato79.pages.dev',
]);

function getCorsHeaders(request: Request) {
  const origin = request.headers.get('origin');
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  });
  if (origin && allowedOrigins.has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }
  return headers;
}

export function OPTIONS(request: Request) {
  const headers = getCorsHeaders(request);
  const origin = request.headers.get('origin');
  const status = origin && !allowedOrigins.has(origin) ? 403 : 204;
  return new NextResponse(null, { status, headers });
}

// 店主 2026-12-16 決定：推播只留下單完成小卡一則（LIFF /api/orders/create）。
// 舊菜單頁的這支通知端點不再發 LINE Push，避免重複小卡與額外扣額度；
// 保留端點與 CORS 相容舊頁面呼叫，一律回成功但不推播。
export async function POST(request: Request) {
  const corsHeaders = getCorsHeaders(request);
  const origin = request.headers.get('origin');
  if (origin && !allowedOrigins.has(origin)) {
    return NextResponse.json(
      { success: false, error: '不允許的網站來源' },
      { status: 403, headers: corsHeaders },
    );
  }
  return NextResponse.json(
    { success: true, notified: false, reason: 'push-disabled-only-order-card' },
    { headers: corsHeaders },
  );
}
