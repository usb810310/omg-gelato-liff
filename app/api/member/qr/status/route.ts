import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getLineMember } from '@/lib/member-points';
import { adminDatabaseRef } from '@/lib/firebase-admin';

export const runtime = 'nodejs';

// 客人端查詢自己這張會員碼是否已被店員掃描（POS 驗證時在 claim 節點寫
// posVerifiedAt／claimExpiresAt，結帳入點後寫 usedAt）。只認屬於呼叫者本人
// 的 token：別人的 token 一律回未掃描，不洩漏店員資訊。
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const accessToken = typeof body?.accessToken === 'string' ? body.accessToken.trim() : '';
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!accessToken || accessToken.length > 8192) {
      return NextResponse.json({ success: false, error: '缺少有效的 LINE 登入資訊' }, { status: 401 });
    }
    const match = token.match(/^gelato-member-claim:(member|legacy):([A-Za-z0-9_-]+)$/);
    if (!match) {
      return NextResponse.json({ success: true, scanned: false, used: false }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const member = await getLineMember(accessToken);
    const claimHash = createHash('sha256').update(match[2]).digest('hex');
    const snapshot = await adminDatabaseRef(`memberQrClaims/${claimHash}`).get();
    const claim = snapshot.val() as {
      userId?: unknown; posVerifiedAt?: unknown; claimExpiresAt?: unknown; usedAt?: unknown; expiresAt?: unknown;
    } | null;
    if (!claim || String(claim.userId || '') !== String(member.userId)) {
      return NextResponse.json({ success: true, scanned: false, used: false }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const scannedAt = Number(claim.posVerifiedAt || 0) || 0;
    const usedAt = Number(claim.usedAt || 0) || 0;
    return NextResponse.json({
      success: true,
      scanned: scannedAt > 0,
      scannedAt: scannedAt || null,
      claimExpiresAt: Number(claim.claimExpiresAt || 0) || null,
      used: usedAt > 0,
      usedAt: usedAt || null,
      expiresAt: Number(claim.expiresAt || 0) || null,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : '掃描狀態查詢失敗';
    return NextResponse.json({ success: false, error: message }, { status: /Token|登入|會員/.test(message) ? 401 : 500 });
  }
}
