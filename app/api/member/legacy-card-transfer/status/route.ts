import { NextResponse } from 'next/server';
import { adminDatabaseRef } from '@/lib/firebase-admin';
import { getLineMember } from '@/lib/member-points';

export const runtime = 'nodejs';

// 舊官方集點卡轉移（客人端唯讀狀態）：
// 轉移紀錄由 POS 店員端寫入 memberPoints/{line_<userId>}/legacyCardTransfer
// = { stamps, points, transferredAt }，1 章 = 10 新點，同一 LINE 帳號只能轉一次。
// 客人只能查自己的狀態，不能自己領點、不能查別人：身分一律以伺服器端
// 向 LINE 驗證的 token 為準（與 /api/member/points 相同的 accessToken 寫法；
// 另接受 idToken，LINE_CHANNEL_ID 有設定時以 LINE verify 端點驗證），
// 不接受前端傳入的 userId。
// 另可帶 transferToken 查詢自己那張轉移 QR 是否已被 POS 掃描驗證
// （posVerifiedAt/claimExpiresAt 由 POS 掃描時寫入，claim 5 分鐘）：
// 客人端據此在店員掃描後才顯示「開始轉移」按鈕，未掃描前不顯示，
// 避免客人先知道按鈕用途。token 必須屬於呼叫者本人，否則一律回未掃描。

const LINE_VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';

async function userIdFromIdToken(idToken: string): Promise<string> {
  const channelId = process.env.LINE_CHANNEL_ID?.trim();
  if (!channelId) throw new Error('會員登入驗證尚未設定');
  const response = await fetch(LINE_VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('會員 Token 已失效，請重新開啟會員頁面');
  const claims = await response.json().catch(() => null) as
    { sub?: unknown; aud?: unknown; iss?: unknown; exp?: unknown } | null;
  const userId = typeof claims?.sub === 'string' ? claims.sub : '';
  const expiration = Number(claims?.exp);
  if (!userId || claims?.aud !== channelId || claims?.iss !== 'https://access.line.me'
    || !Number.isFinite(expiration) || expiration <= Math.floor(Date.now() / 1000)) {
    throw new Error('會員 Token 已失效，請重新開啟會員頁面');
  }
  return userId;
}

function nonNegativeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function timeMs(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const accessToken = typeof body?.accessToken === 'string' ? body.accessToken.trim() : '';
    const idToken = typeof body?.idToken === 'string' ? body.idToken.trim() : '';
    if ((!accessToken && !idToken) || accessToken.length > 8192 || idToken.length > 8192) {
      return NextResponse.json({ success: false, error: '缺少有效的 LINE 登入資訊' }, { status: 401 });
    }
    // 與現有 member route 一致：accessToken 向 LINE profile 驗證身分；
    // 只有 idToken 時改走 LINE verify 端點。兩者都只認驗證回來的 userId。
    const userId = accessToken
      ? (await getLineMember(accessToken)).userId
      : await userIdFromIdToken(idToken);
    const memberKey = `line_${userId.replace(/[^A-Za-z0-9_-]/g, '')}`;
    const transferToken = typeof body?.transferToken === 'string' ? body.transferToken.trim() : '';
    const validToken = /^[A-Za-z0-9_-]{43}$/.test(transferToken) ? transferToken : '';
    const [transferSnap, balanceSnap, qrSnap] = await Promise.all([
      adminDatabaseRef(`memberPoints/${memberKey}/legacyCardTransfer`).get(),
      adminDatabaseRef(`memberPoints/${memberKey}/balance`).get(),
      validToken
        ? adminDatabaseRef(`pos/transferQr/${validToken}`).get()
        : Promise.resolve(null),
    ]);
    // QR 掃描狀態：只認屬於本人、已被 POS 掃描驗證且 claim 未過期、未消耗者。
    const qr = qrSnap?.val() as {
      lineUserId?: unknown; memberKey?: unknown; used?: unknown; usedAt?: unknown;
      posVerifiedAt?: unknown; claimExpiresAt?: unknown;
    } | null;
    const qrOwned = Boolean(qr && (qr.lineUserId === userId || qr.memberKey === memberKey));
    const claimExpiresAt = qrOwned ? timeMs(qr?.claimExpiresAt) : 0;
    const qrUsed = qrOwned && (qr?.used === true || qr?.used === 'true' || timeMs(qr?.usedAt) > 0);
    const qrScanned = Boolean(qrOwned && !qrUsed && timeMs(qr?.posVerifiedAt) > 0
      && claimExpiresAt > Date.now());
    const qrStatus = validToken
      ? {
          qrScanned,
          qrUsed,
          qrClaimExpired: Boolean(qrOwned && !qrUsed && timeMs(qr?.posVerifiedAt) > 0
            && claimExpiresAt > 0 && claimExpiresAt <= Date.now()),
          ...(qrScanned ? { qrClaimExpiresAt: claimExpiresAt } : {}),
        }
      : {};
    const balance = nonNegativeInt(balanceSnap.val());
    const transfer = transferSnap.val() as
      { stamps?: unknown; points?: unknown; transferredAt?: unknown } | null;
    if (!transfer || typeof transfer !== 'object') {
      return NextResponse.json(
        { success: true, transferred: false, balance, ...qrStatus },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const transferredAt = typeof transfer.transferredAt === 'number'
      || typeof transfer.transferredAt === 'string'
      ? transfer.transferredAt
      : undefined;
    return NextResponse.json(
      {
        success: true,
        transferred: true,
        stamps: nonNegativeInt(transfer.stamps),
        points: nonNegativeInt(transfer.points),
        ...(transferredAt !== undefined ? { transferredAt } : {}),
        balance,
        ...qrStatus,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '舊集點卡轉移狀態查詢失敗';
    return NextResponse.json(
      { success: false, error: message },
      { status: /Token|登入|會員/.test(message) ? 401 : 500 },
    );
  }
}
