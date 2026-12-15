import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { adminDatabaseRef, firebaseDatabaseHost } from '@/lib/firebase-admin';
import { getLineMember } from '@/lib/member-points';

export const runtime = 'nodejs';

// 舊官方集點卡轉移驗證 QR（客人端產生，POS 店員端掃描核銷）：
// 客人按「產生轉移驗證碼」→ 後端驗證 LINE 身分、確認同一帳號尚未轉移，
// 在 RTDB 建立 pos/transferQr/{token}
//   = { lineUserId, memberKey, createdAt, expiresAt, used: false }
// token 為不可猜的隨機字串（32 bytes base64url），有效期 90 秒。
// QR 內容（POS 端協議，勿改）：純文字 `OMG-TRANSFER:{token}`
// POS 掃到後以 token 查 pos/transferQr，驗證未過期、未使用、
// 且該 lineUserId 尚無 legacyCardTransfer 紀錄，才開啟補點並標記 used。
// 身分一律以伺服器端向 LINE 驗證的 token 為準，不接受前端傳入的 userId。

const QR_TTL_MS = 90_000;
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

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const accessToken = typeof body?.accessToken === 'string' ? body.accessToken.trim() : '';
    const idToken = typeof body?.idToken === 'string' ? body.idToken.trim() : '';
    if ((!accessToken && !idToken) || accessToken.length > 8192 || idToken.length > 8192) {
      return NextResponse.json({ success: false, error: '缺少有效的 LINE 登入資訊' }, { status: 401 });
    }
    // 與 status route 一致：accessToken 向 LINE profile 驗證身分；
    // 只有 idToken 時改走 LINE verify 端點。兩者都只認驗證回來的 userId。
    const userId = accessToken
      ? (await getLineMember(accessToken)).userId
      : await userIdFromIdToken(idToken);
    const memberKey = `line_${userId.replace(/[^A-Za-z0-9_-]/g, '')}`;

    // 已轉移帳號不產生 QR：同一 LINE 帳號只能轉一次。
    const transferSnap = await adminDatabaseRef(
      `memberPoints/${memberKey}/legacyCardTransfer`,
    ).get();
    if (transferSnap.exists()) {
      return NextResponse.json(
        { success: false, transferred: true, error: '此 LINE 帳號已完成舊集點卡轉移' },
        { status: 409, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const createdAt = Date.now();
    const expiresAt = createdAt + QR_TTL_MS;
    let token = '';
    // token 碰撞機率極低，仍以 transaction 確認不覆寫既有紀錄，最多重試 3 次。
    for (let attempt = 0; attempt < 3 && !token; attempt += 1) {
      const candidate = randomBytes(32).toString('base64url');
      const result = await adminDatabaseRef(`pos/transferQr/${candidate}`)
        .transaction((current) => {
          if (current) return; // 已存在則中止，換一個 token
          return { lineUserId: userId, memberKey, createdAt, expiresAt, used: false };
        });
      if (result.committed) token = candidate;
    }
    if (!token) throw new Error('轉移驗證碼產生失敗，請稍後再試');

    // 寫入後 read-back：確認節點真的存在且身分一致，才回 success。
    // POS 端曾回 qr_not_found，疑 env databaseURL 指向不同 DB 或寫入未落地；
    // log 只記 DB host 與 token 前 6 碼（不 log 全 token），供與 POS 端對照。
    const dbHost = firebaseDatabaseHost();
    const tokenPrefix = token.slice(0, 6);
    const readBack = await adminDatabaseRef(`pos/transferQr/${token}`).get();
    const saved = readBack.val() as { lineUserId?: unknown; memberKey?: unknown } | null;
    if (!readBack.exists() || saved?.lineUserId !== userId || saved?.memberKey !== memberKey) {
      console.error('[legacy-card-transfer/qr] read-back failed', { dbHost, tokenPrefix, exists: readBack.exists() });
      throw new Error('轉移驗證碼寫入確認失敗，請稍後再試');
    }
    console.info('[legacy-card-transfer/qr] token written', { dbHost, tokenPrefix });

    return NextResponse.json(
      {
        success: true,
        token,
        qrContent: `OMG-TRANSFER:${token}`,
        createdAt,
        expiresAt,
        expiresInSeconds: QR_TTL_MS / 1000,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '轉移驗證碼產生失敗';
    return NextResponse.json(
      { success: false, error: message },
      { status: /Token|登入|會員/.test(message) ? 401 : 500 },
    );
  }
}
