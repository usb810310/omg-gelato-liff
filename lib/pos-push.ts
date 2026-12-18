import * as webpush from 'web-push';
import { adminDatabaseRef } from '@/lib/firebase-admin';

// POS 手機 Web Push（店主 2026-12-18 定案）：新訂單／取消申請推到店主
// 手機通知欄。免費 Web Push，不扣 LINE 推播額度，與既有「一單一則
// LINE 小卡」政策並存、互不影響。
//
// 訂閱由 POS 前端寫入 RTDB pos/pushSubscriptions/{subId} =
//   { endpoint, keys: { p256dh, auth }, ...其他 POS 自行記錄欄位 }
// 本檔只讀訂閱送出；push service 回 404/410（訂閱已失效）時自動刪該筆。
//
// VAPID：公鑰固定（POS 前端訂閱時用同一把），私鑰只讀 env
// VAPID_PRIVATE_KEY，subject 讀 env VAPID_SUBJECT（預設 POS 正式站）。
// env 缺失或送出失敗一律靜默跳過＋log，絕不 throw、不擋下單／取消申請。

export const VAPID_PUBLIC_KEY = 'BKUa4iIdVcxQJQabx1Wht3bJrrdNUUEkzbCVvYG1EaQiMQ8D9WdSYjuzTBgTsqRSIz4mJK1RvI3Y4O_uOwADw1s';
const DEFAULT_VAPID_SUBJECT = 'https://omg-pos-v2.vercel.app';
const DEFAULT_PUSH_URL = '/?view=orders';
// 每筆送出上限：Serverless 要 await 完成才不會被砍，但不能拖慢下單回應。
const SEND_TIMEOUT_MS = 5000;

export type PosPushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
};

export type PosPushResult = {
  configured: boolean;
  total: number;
  sent: number;
  failed: number;
  removed: number;
  error?: string;
};

type StoredSubscription = {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown } | null;
};

function vapidPrivateKey() {
  return (process.env.VAPID_PRIVATE_KEY || '').trim();
}

export function isPosPushConfigured() {
  return Boolean(vapidPrivateKey());
}

function endpointHost(endpoint: string) {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'invalid-endpoint';
  }
}

async function sendOne(
  subId: string,
  subscription: StoredSubscription,
  payload: string,
): Promise<'sent' | 'failed' | 'removed'> {
  const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint.trim() : '';
  const p256dh = typeof subscription?.keys?.p256dh === 'string' ? subscription.keys.p256dh.trim() : '';
  const auth = typeof subscription?.keys?.auth === 'string' ? subscription.keys.auth.trim() : '';
  if (!endpoint || !p256dh || !auth) {
    console.error('[pos-push] 訂閱資料不完整，略過', { subId });
    return 'failed';
  }
  try {
    // web-push 的 timeout 是 socket timeout，再加一層 race 硬上限，
    // 確保單筆最久只拖 SEND_TIMEOUT_MS。
    await Promise.race([
      webpush.sendNotification(
        { endpoint, keys: { p256dh, auth } },
        payload,
        { timeout: SEND_TIMEOUT_MS, TTL: 60 * 60, urgency: 'high' },
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`Web Push 送出逾時（${SEND_TIMEOUT_MS}ms）`)), SEND_TIMEOUT_MS);
      }),
    ]);
    return 'sent';
  } catch (error) {
    const statusCode = (error as { statusCode?: unknown })?.statusCode;
    if (statusCode === 404 || statusCode === 410) {
      // 訂閱已失效（解除安裝／取消訂閱／瀏覽器輪替），刪掉避免每次重送。
      try {
        await adminDatabaseRef(`pos/pushSubscriptions/${subId}`).remove();
      } catch (removeError) {
        console.error('[pos-push] 失效訂閱刪除失敗', { subId, removeError });
      }
      console.warn('[pos-push] 訂閱已失效，已刪除', { subId, statusCode, host: endpointHost(endpoint) });
      return 'removed';
    }
    console.error('[pos-push] 送出失敗', {
      subId,
      statusCode: typeof statusCode === 'number' ? statusCode : undefined,
      host: endpointHost(endpoint),
      message: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

// 送給全部 POS 訂閱。永不 throw：呼叫端（下單／取消申請）可直接 await。
export async function sendPosPush(input: PosPushPayload): Promise<PosPushResult> {
  const privateKey = vapidPrivateKey();
  if (!privateKey) {
    console.warn('[pos-push] VAPID_PRIVATE_KEY 未設定，略過 Web Push');
    return { configured: false, total: 0, sent: 0, failed: 0, removed: 0, error: 'VAPID_PRIVATE_KEY 未設定' };
  }
  try {
    const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim() || VAPID_PUBLIC_KEY;
    const subject = (process.env.VAPID_SUBJECT || '').trim() || DEFAULT_VAPID_SUBJECT;
    webpush.setVapidDetails(subject, publicKey, privateKey);

    const snapshot = await adminDatabaseRef('pos/pushSubscriptions').get();
    const stored = (snapshot.val() || {}) as Record<string, StoredSubscription>;
    const entries = Object.entries(stored).filter(([, value]) => value && typeof value === 'object');
    if (!entries.length) {
      console.warn('[pos-push] 尚無 POS 推播訂閱（pos/pushSubscriptions 為空），略過');
      return { configured: true, total: 0, sent: 0, failed: 0, removed: 0, error: '尚無 POS 推播訂閱' };
    }

    const payload = JSON.stringify({
      title: input.title,
      body: input.body,
      url: input.url || DEFAULT_PUSH_URL,
      tag: input.tag || '',
    });
    const outcomes = await Promise.allSettled(
      entries.map(([subId, subscription]) => sendOne(subId, subscription, payload)),
    );
    let sent = 0;
    let failed = 0;
    let removed = 0;
    for (const outcome of outcomes) {
      // sendOne 本身不 throw，rejected 只作保險計入 failed。
      if (outcome.status === 'fulfilled' && outcome.value === 'sent') sent += 1;
      else if (outcome.status === 'fulfilled' && outcome.value === 'removed') { removed += 1; failed += 1; }
      else failed += 1;
    }
    return { configured: true, total: entries.length, sent, failed, removed };
  } catch (error) {
    // 含 VAPID 金鑰格式錯誤、RTDB 讀取失敗等：一律 log 後回報，不擋主流程。
    console.error('[pos-push] Web Push 處理失敗', error);
    return {
      configured: true,
      total: 0,
      sent: 0,
      failed: 0,
      removed: 0,
      error: error instanceof Error ? error.message : 'Web Push 處理失敗',
    };
  }
}
