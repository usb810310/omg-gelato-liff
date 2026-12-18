import { createHmac, randomUUID } from 'node:crypto';
import { getPaymentDisplayStatus, isOrderRefunded, isOrderRejected, isOrderTerminal } from '@/lib/order-status';
import { reverseOrderPoints } from '@/lib/member-points';
import { adminDatabaseRef } from '@/lib/firebase-admin';

type LinePayConfig = {
  channelId: string;
  channelSecret: string;
  baseUrl: string;
  merchantDeviceProfileId?: string;
};

type FirebaseOrder = {
  key: string;
  orderNo?: string | number;
  userId?: string | null;
  total?: number | string;
  status?: string;
  payment?: string;
  paymentStatus?: string;
  linePayTransactionId?: string | number | null;
  refundStatus?: string;
  refunded?: boolean;
  refundedAt?: string;
  refundCompletedAt?: string;
  paymentRefundedAt?: string;
  voided?: boolean;
  rejected?: boolean;
  cancelledBy?: string;
  items?: Array<{ name?: string; price?: number; qty?: number; flavorDisplay?: string }>;
  [key: string]: unknown;
};

export function getLinePayConfig(): LinePayConfig {
  const channelId = process.env.LINEPAY_CHANNEL_ID;
  const channelSecret = process.env.LINEPAY_CHANNEL_SECRET;
  if (!channelId || !channelSecret) {
    throw new Error('LINE Pay API 憑證尚未設定，請設定 LINEPAY_CHANNEL_ID 與 LINEPAY_CHANNEL_SECRET');
  }
  return {
    channelId,
    channelSecret,
    baseUrl: process.env.LINEPAY_API_BASE || 'https://api-pay.line.me',
    merchantDeviceProfileId: process.env.LINEPAY_MERCHANT_DEVICE_PROFILE_ID,
  };
}

export function getPublicSiteUrl() {
  // confirm/cancel 回跳網域：優先 NEXT_PUBLIC_SITE_URL（正式站應指向正式網域，
  // 只查名稱不看值）；production 未設定時用已知正式網域，不用部署專屬
  // VERCEL_URL，避免 LINE Pay 回跳落到受保護/臨時網址。Preview 未設定才用分支網域。
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '');
  if (configured) return configured;
  if (process.env.VERCEL_ENV === 'production') return 'https://omg-gelato-omg-liff.vercel.app';
  const previewHost = process.env.VERCEL_BRANCH_URL || process.env.VERCEL_URL;
  if (previewHost) return `https://${previewHost}`;
  return 'http://localhost:3000';
}

export function getLiffReturnUrl() {
  return process.env.NEXT_PUBLIC_LIFF_URL || 'https://liff.line.me/2011536222-v4OvTSup';
}

/**
 * 新版五分頁 LIFF 入口（小卡按鈕、LINE Pay 回跳共用）。
 *
 * Preview 必須直連 Preview 的 /liff-v2，絕不能用 LIFF URL：
 * 公開 LIFF 的 endpoint 目前仍指向正式站舊版，舊頁不解析 ?tab=，
 * 小卡「查看訂單／點數核銷」會被帶回舊首頁（2026-12-14 店主實測根因：
 * Preview 未設定 LIFF_V2_URL、NEXT_PUBLIC_LIFF_URL 又只在 production，
 * 按鈕因此組出 liff.line.me/...?tab=... 連到舊版）。
 * Vercel 系統變數 VERCEL_BRANCH_URL 是本分支的固定 Preview 網域，
 * 不需再手動設定 env；LIFF_V2_URL 仍可覆寫（例如切換過渡期）。
 *
 * Production 維持 LIFF URL：合併並把 LIFF endpoint 切到 /liff-v2 後，
 * ?tab=service&orderNo=... 會由新版頁面解析（同時支援 liff.state）。
 * 注意合併與切 endpoint 要同步做，否則正式小卡仍會連到舊頁。
 */
export function getLiffV2Url(params: Record<string, string | undefined> = {}) {
  const previewHost = process.env.VERCEL_BRANCH_URL || process.env.VERCEL_URL;
  const base = process.env.LIFF_V2_URL
    || (process.env.VERCEL_ENV === 'preview' && previewHost
      ? `https://${previewHost}/liff-v2`
      : getLiffReturnUrl());
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}

function encodeLargeIntegers(text: string) {
  return text.replace(/:\s*(\d{16,})(?=\s*[,}])/g, ': "$1"');
}

export async function callLinePay<T>({
  method,
  path,
  body,
  timeoutMs = 40000,
  acceptReturnCodes = [],
}: {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  timeoutMs?: number;
  acceptReturnCodes?: string[];
}) {
  const config = getLinePayConfig();
  const nonce = randomUUID();
  const rawBody = body ? JSON.stringify(body) : '';
  const signature = createHmac('sha256', config.channelSecret)
    .update(config.channelSecret + path + rawBody + nonce)
    .digest('base64');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-LINE-Authorization': signature,
    'X-LINE-Authorization-Nonce': nonce,
    'X-LINE-ChannelId': config.channelId,
  };
  if (config.merchantDeviceProfileId) {
    headers['X-LINE-MerchantDeviceProfileId'] = config.merchantDeviceProfileId;
  }

  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers,
    body: method === 'POST' ? rawBody : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  });
  const rawResponse = await response.text();
  let data: T & { returnCode?: string; resultCode?: string | number; returnMessage?: string; statusMessage?: string };
  try {
    data = JSON.parse(encodeLargeIntegers(rawResponse));
  } catch {
    throw new Error(`LINE Pay 回應格式錯誤（HTTP ${response.status}）`);
  }
  const returnCode = String(data.returnCode ?? data.resultCode ?? '');
  if (!response.ok || (returnCode !== '0000' && !acceptReturnCodes.includes(returnCode))) {
    const message = data.returnMessage || data.statusMessage || 'LINE Pay API 錯誤';
    throw new Error(`${message} (${returnCode || `HTTP ${response.status}`})`);
  }
  return data;
}

export async function findOrderByNo(orderNo: string | number) {
  const data = (await adminDatabaseRef('orders').get()).val() as Record<string, Omit<FirebaseOrder, 'key'>> | null;
  const matches = Object.entries(data || {}).filter(([, order]) => String(order?.orderNo) === String(orderNo));
  if (matches.length > 1) throw new Error('訂單編號對應多筆訂單，為避免操作錯單已停止處理');
  const match = matches[0];
  return match ? ({ ...match[1], key: match[0] } as FirebaseOrder) : null;
}

export async function updateOrder(order: FirebaseOrder, patch: Record<string, unknown>) {
  await adminDatabaseRef(`orders/${order.key}`).update(patch);
}

async function refundLinePayOrder(order: FirebaseOrder) {
  const transactionId = String(order.linePayTransactionId || '').trim();
  if (!transactionId) throw new Error('找不到 LINE Pay 交易編號，無法自動退款');
  await callLinePay({
    method: 'POST',
    path: `/v4/payments/${encodeURIComponent(transactionId)}/refund`,
    body: {},
    timeoutMs: 45000,
  });
}

export async function completeLinePayRefund(order: FirebaseOrder, transactionId?: string) {
  const refundOrder = transactionId ? { ...order, linePayTransactionId: transactionId } : order;
  const orderRef = adminDatabaseRef(`orders/${order.key}`);
  const attemptStartedAt = Date.now();
  let alreadyRefunded = false;
  let anotherRefundIsInProgress = false;
  const claim = await orderRef.transaction((current) => {
    alreadyRefunded = false;
    anotherRefundIsInProgress = false;
    // RTDB transaction 首次 callback 可能拿到本機 cache 的 null（節點其實存在，
    // serverless 無 cache 時尤其如此）：回傳 null 讓 SDK 以 server 最新值重跑；
    // 回傳 undefined 會直接 abort，LINE Pay 退款 API 永遠不會被呼叫
    // （2026-12-18 取餐號 911 兩次同意都卡在「退款狀態更新失敗」、未退刷的根因；
    // POS claimCancelRequest 早已註記同一坑）。真的不存在時會 commit null，
    // 由下方 snapshot 判讀，不會誤呼叫退款。
    if (current === null || current === undefined) return null;
    const latest = current as FirebaseOrder;
    if (isOrderRefunded(latest)) {
      alreadyRefunded = true;
      return;
    }
    const previousAttemptAt = Number(latest.refundAttemptStartedAt || 0);
    if (String(latest.refundStatus || '').toLowerCase() === 'pending'
      && previousAttemptAt > 0 && attemptStartedAt - previousAttemptAt < REFUND_RETRY_DELAY_MS) {
      anotherRefundIsInProgress = true;
      return;
    }
    return {
      ...latest,
      linePayTransactionId: transactionId || latest.linePayTransactionId || refundOrder.linePayTransactionId || null,
      paymentStatus: 'refund_pending',
      refundStatus: 'pending',
      refundAttemptStartedAt: attemptStartedAt,
      refundError: null,
    };
  });
  const claimSnapshot = claim.snapshot.val() as FirebaseOrder | null;
  if (!claimSnapshot) {
    throw new Error('找不到這筆訂單，無法退款，請重新整理確認訂單是否已被清除');
  }
  if (alreadyRefunded || isOrderRefunded(claimSnapshot)) {
    // 已退款（或先前退款成功但狀態只寫一半）：不重複呼叫 LINE Pay，
    // 只冪等補寫完整退款狀態，補寫失敗就丟錯讓店員再按同意補寫。
    if (String(claimSnapshot.paymentStatus || '').toLowerCase() !== 'refunded'
      || String(claimSnapshot.refundStatus || '').toLowerCase() !== 'refunded'
      || claimSnapshot.refunded !== true) {
      const repairedAt = new Date().toISOString();
      await updateOrder({ ...claimSnapshot, key: order.key }, {
        payment: '已退款',
        paymentStatus: 'refunded',
        refundStatus: 'refunded',
        refunded: true,
        refundedAt: claimSnapshot.refundedAt || repairedAt,
        refundCompletedAt: claimSnapshot.refundCompletedAt || repairedAt,
        paymentRefundedAt: claimSnapshot.paymentRefundedAt || repairedAt,
        refundAttemptStartedAt: null,
        refundError: null,
      });
    }
    return { refunded: true, pending: false };
  }
  if (!claim.committed) {
    const snapshotAttemptAt = Number(claimSnapshot.refundAttemptStartedAt || 0);
    const pendingBySnapshot = String(claimSnapshot.refundStatus || '').toLowerCase() === 'pending'
      && snapshotAttemptAt > 0 && snapshotAttemptAt !== attemptStartedAt
      && attemptStartedAt - snapshotAttemptAt < REFUND_RETRY_DELAY_MS;
    if (anotherRefundIsInProgress || pendingBySnapshot) return { refunded: false, pending: true };
    throw new Error('退款狀態更新失敗，請稍後重試');
  }
  const claimedOrder = { ...refundOrder, ...(claim.snapshot.val() || {}), key: order.key } as FirebaseOrder;
  try {
    await refundLinePayOrder(claimedOrder);
  } catch (error) {
    // LINE Pay code 1165 means this transaction has already been refunded.
    if (!(error instanceof Error) || !error.message.includes('(1165)')) throw error;
  }
  // 到這裡 LINE Pay 已退款（或 1165 已退款）：狀態寫入失敗不能假裝退款失敗，
  // 先自動重試補寫；仍失敗就回明確訊息，店員再按同意時會走 1165／已退款
  // 補寫路徑，不會重複退款。
  const now = new Date().toISOString();
  let statusWriteError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await updateOrder(claimedOrder, {
        linePayTransactionId: claimedOrder.linePayTransactionId || null,
        payment: '已退款',
        paymentStatus: 'refunded',
        refundStatus: 'refunded',
        refunded: true,
        refundedAt: now,
        refundCompletedAt: now,
        paymentRefundedAt: now,
        refundAttemptStartedAt: null,
        refundError: null,
      });
      statusWriteError = null;
      break;
    } catch (error) {
      statusWriteError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
  if (statusWriteError) {
    console.error('[linepay-refund] LINE Pay 已退款但訂單狀態補寫失敗', {
      orderNo: String(order.orderNo ?? ''),
      message: sanitizeRefundErrorMessage(statusWriteError instanceof Error ? statusWriteError.message : 'unknown'),
    });
    throw new Error('LINE Pay 已退款，但訂單退款狀態更新失敗；請稍後再按同意補寫狀態（不會重複退款）');
  }
  return { refunded: true, pending: false };
}

const REFUND_RETRY_DELAY_MS = 5 * 60 * 1000;

export class OrderCancellationError extends Error {
  readonly code?: string;
  readonly orderNo?: string;
  constructor(message: string, readonly statusCode: number, detail?: { code?: string; orderNo?: string }) {
    super(message);
    this.name = 'OrderCancellationError';
    this.code = detail?.code;
    this.orderNo = detail?.orderNo;
  }
}

/**
 * 退款錯誤紀錄（2026-12-18）：POS 同意取消後退款失敗的提示消失太快，
 * 把錯誤碼＋訊息＋時間留在取消申請上，POS 可持續顯示、事後可查。
 * 只記錯誤碼/訊息/時間與訂單編號，絕不記 secret/token/客人個資；
 * 訊息先遮蔽疑似憑證字串並截斷，避免上游錯誤夾帶敏感值。
 */
export type RefundErrorRecord = { code: string; message: string; at: string };

export function sanitizeRefundErrorMessage(message: string) {
  return message
    .replace(/(bearer\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/((?:secret|token|authorization|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .slice(0, 300);
}

export function refundErrorRecord(error: unknown, fallbackCode = 'refund_failed'): RefundErrorRecord {
  const raw = error instanceof Error ? error.message : 'LINE Pay 自動退款失敗';
  // callLinePay 錯誤格式「訊息 (1106)」或「訊息 (HTTP 500)」，取尾端括號為錯誤碼。
  const matched = raw.match(/\((\d{3,}|HTTP \d{3})\)\s*$/);
  const code = (error instanceof OrderCancellationError && error.code) || matched?.[1] || fallbackCode;
  return { code, message: sanitizeRefundErrorMessage(raw), at: new Date().toISOString() };
}

/** 直接取消（無 requestId）時，找這筆訂單對應的 pending 取消申請。 */
async function findPendingCancelRequestId(order: FirebaseOrder): Promise<string | null> {
  const snapshot = await adminDatabaseRef('pos/cancelRequests').get();
  const all = (snapshot.val() || {}) as Record<string, Record<string, unknown>>;
  const matches = Object.entries(all).filter(([, request]) => {
    if (!request || typeof request !== 'object') return false;
    const status = String(request.status || 'pending').trim().toLowerCase();
    if (!['', 'pending', 'waiting', 'requested'].includes(status)) return false;
    const requestOrderId = [request.orderId, request.order_id, request.orderKey]
      .find((v) => typeof v === 'string' && v.trim()) as string | undefined;
    return requestOrderId === order.key
      || (request.orderNo != null && String(request.orderNo) === String(order.orderNo ?? ''));
  });
  matches.sort((a, b) => Number(b[1].createdAt || 0) - Number(a[1].createdAt || 0));
  return matches[0]?.[0] || null;
}

async function writeCancelRequestRefundError(
  order: FirebaseOrder, cancelRequestId: string | undefined, record: RefundErrorRecord | null,
) {
  try {
    const requestId = cancelRequestId || await findPendingCancelRequestId(order);
    if (!requestId || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) return;
    // transaction append 歷史，避免併發覆寫；成功清最新 refundError 但保留
    // refundErrorHistory 供 POS 設定/錯誤紀錄頁查詢（保留最近 20 筆）。
    await adminDatabaseRef(`pos/cancelRequests/${requestId}`).transaction((current) => {
      if (!current || typeof current !== 'object') return current;
      const history = Array.isArray(current.refundErrorHistory) ? current.refundErrorHistory : [];
      return {
        ...current,
        refundError: record,
        refundErrorCode: record?.code ?? null,
        refundErrorMessage: record?.message ?? null,
        refundErrorAt: record?.at ?? null,
        refundErrorHistory: record
          ? [...history, { ...record, orderNo: String(order.orderNo ?? '') }].slice(-20)
          : history,
      };
    });
  } catch (writeError) {
    // 紀錄寫入失敗不能蓋掉原本的退款結果；只留錯誤碼與訂單編號。
    console.error('[linepay-refund] 取消申請 refundError 寫入失敗', {
      orderNo: String(order.orderNo ?? ''),
      at: new Date().toISOString(),
      code: record?.code ?? 'clear_refund_error',
      message: sanitizeRefundErrorMessage(writeError instanceof Error ? writeError.message : 'unknown'),
    });
  }
}

export async function cancelWaitingOrder(orderNo: string, orderId: string | undefined, userId: string) {
  let resolvedOrderId = orderId;
  if (resolvedOrderId && !/^[A-Za-z0-9_-]{1,128}$/.test(resolvedOrderId)) {
    throw new OrderCancellationError('雲端訂單 key 格式錯誤', 400);
  }
  if (!resolvedOrderId) {
    const snapshot = await adminDatabaseRef('orders').orderByChild('userId').equalTo(userId).get();
    const matches: string[] = [];
    snapshot.forEach((child) => {
      const candidate = child.val() as FirebaseOrder | null;
      if (candidate && String(candidate.orderNo) === orderNo && child.key) matches.push(child.key);
      return false;
    });
    if (matches.length > 1) throw new OrderCancellationError('此訂單編號對應多筆會員訂單，請重新整理後重試', 409);
    resolvedOrderId = matches[0];
  }
  if (!resolvedOrderId) throw new OrderCancellationError('找不到這筆訂單', 404);
  const orderRef = adminDatabaseRef(`orders/${resolvedOrderId}`);
  const snapshot = await orderRef.get();
  const orderData = snapshot.val() as Omit<FirebaseOrder, 'key'> | null;
  const order = orderData ? { ...orderData, key: resolvedOrderId } as FirebaseOrder : null;
  if (!order || order.userId !== userId || String(order.orderNo) !== orderNo) {
    throw new OrderCancellationError('找不到這筆訂單', 404);
  }
  const existingRefundStatus = String(order.refundStatus || '').toLowerCase();
  if (isOrderTerminal(order)) {
    let pointsReversalPending = false;
    const reversalStatus = String(order.pointsReversalStatus || '').toLowerCase();
    const shouldRetryPointsReversal = !['reversed', 'not_required'].includes(reversalStatus);
    if (shouldRetryPointsReversal) {
      try {
        await reverseOrderPoints(orderNo, order.key);
      } catch (error) {
        pointsReversalPending = true;
        console.error('重試已取消訂單點數回收失敗:', error);
      }
    }
    if (order.cancelledBy === 'customer' && ['failed', 'pending'].includes(existingRefundStatus)) {
      try {
        const refundResult = await completeLinePayRefund(order);
        return { refunded: refundResult.refunded, refundPending: refundResult.pending, retried: true, pointsReversalPending };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'LINE Pay 自動退款失敗';
        await updateOrder(order, { refundStatus: 'failed', refundError: message, refundFailedAt: new Date().toISOString() });
        throw new OrderCancellationError(`訂單已取消，但自動退款仍未完成：${message}`, 502);
      }
    }
    if (order.cancelledBy === 'customer' || shouldRetryPointsReversal) {
      return {
        refunded: existingRefundStatus === 'refunded' || order.refunded === true,
        refundPending: existingRefundStatus === 'pending',
        retried: true,
        pointsReversalPending,
      };
    }
    throw new OrderCancellationError('訂單已處理，無需再次取消', 409);
  }
  const status = String(order.status || '').trim();
  if (isOrderTerminal(order) || !['', 'waiting', 'pending', 'waiting_accept', '等待接單', '等待店家接單'].includes(status)) {
    throw new OrderCancellationError('店家已接單或訂單已處理，請洽客服人員協助取消', 409);
  }
  const paymentStatus = getPaymentDisplayStatus(order);
  if (paymentStatus === '付款處理中') throw new OrderCancellationError('此訂單付款處理中，請洽客服人員協助取消', 409);
  const isPaidAtRead = paymentStatus === '已付款';
  if (isPaidAtRead && String(order.refundStatus || '').toLowerCase() === 'pending') {
    throw new OrderCancellationError('此訂單退款處理中，請稍後重新整理確認', 409);
  }
  if (isPaidAtRead && String(order.refundStatus || '').toLowerCase() === 'refunded') {
    throw new OrderCancellationError('此訂單已取消並完成退款', 409);
  }

  let isPaid = false;
  let paymentProcessingAtCancellation = false;
  const result = await orderRef.transaction((current) => {
    isPaid = false;
    paymentProcessingAtCancellation = false;
    // 首次 callback 的 cache null 回傳 null 讓 SDK 以 server 值重跑，勿 abort。
    if (current === null || current === undefined) return null;
    const latest = current as FirebaseOrder;
    if (latest.userId !== userId || String(latest.orderNo) !== orderNo) return;
    const latestStatus = String(latest.status || '').trim();
    if (isOrderTerminal(latest) || !['', 'waiting', 'pending', 'waiting_accept', '等待接單', '等待店家接單'].includes(latestStatus)) return;
    const latestPaymentStatus = getPaymentDisplayStatus(latest);
    if (latestPaymentStatus === '付款處理中') {
      paymentProcessingAtCancellation = true;
      return;
    }
    isPaid = latestPaymentStatus === '已付款';
    return {
      ...latest,
      status: 'cancelled',
      voided: true,
      cancelledBy: 'customer',
      cancelledAt: new Date().toISOString(),
      paymentStatus: isPaid ? 'refund_pending' : 'cancelled',
      refundStatus: isPaid ? 'pending' : null,
      pointsReversalStatus: 'pending',
      pointsReversalError: null,
    };
  });
  if (!result.snapshot.val()) throw new OrderCancellationError('找不到這筆訂單', 404);
  if (!result.committed) {
    if (paymentProcessingAtCancellation) throw new OrderCancellationError('此訂單付款處理中，請洽客服人員協助取消', 409);
    throw new OrderCancellationError('訂單狀態已更新，請重新整理後確認；如店家已接單，請洽客服人員', 409);
  }
  let pointsReversalPending = false;
  try {
    await reverseOrderPoints(orderNo, order.key);
  } catch (error) {
    pointsReversalPending = true;
    console.error('顧客取消後撤銷點數失敗:', error);
  }
  if (isPaid) {
    const cancelledOrder = { key: order.key, ...(result.snapshot.val() || {}) } as FirebaseOrder;
    try {
      const refundResult = await completeLinePayRefund(cancelledOrder);
      if (refundResult.pending) return { refunded: false, refundPending: true, retried: false, pointsReversalPending };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'LINE Pay 自動退款失敗';
      await updateOrder(order, {
        paymentStatus: 'refund_failed',
        refundStatus: 'failed',
        refundError: message,
        refundFailedAt: new Date().toISOString(),
      });
      throw new OrderCancellationError(`訂單已取消，但自動退款尚未完成：${message}`, 502);
    }
  }
  return { refunded: isPaid, retried: false, pointsReversalPending };
}

export async function rejectOrderByStaff(orderNo: string, orderId: string | undefined, operator: string) {
  let order: FirebaseOrder | null = null;
  if (orderId) {
    const snapshot = await adminDatabaseRef(`orders/${orderId}`).get();
    const value = snapshot.val() as Omit<FirebaseOrder, 'key'> | null;
    if (value && String(value.orderNo) === String(orderNo)) order = { ...value, key: orderId } as FirebaseOrder;
  } else {
    order = await findOrderByNo(orderNo);
  }
  if (!order) throw new OrderCancellationError('找不到這筆訂單', 404);
  if (isOrderRejected(order)) {
    const refundStatus = String(order.refundStatus || '').trim().toLowerCase();
    const paymentStatus = String(order.paymentStatus || '').trim().toLowerCase();
    const needsRefundRetry = Boolean(order.linePayTransactionId)
      && !isOrderRefunded(order)
      && (['', 'failed', 'pending'].includes(refundStatus) || ['paid', '已付款', '已確認'].includes(paymentStatus));
    if (!needsRefundRetry) throw new OrderCancellationError('此訂單已處理，不能重複拒單', 409);
    try {
      const refundResult = await completeLinePayRefund(order);
      return { rejected: true, refunded: refundResult.refunded, refundPending: refundResult.pending, retried: true, pointsReversalPending: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'LINE Pay 自動退款失敗';
      await updateOrder(order, { paymentStatus: 'refund_failed', refundStatus: 'failed', refundError: message, refundFailedAt: new Date().toISOString() });
      throw new OrderCancellationError(`訂單已拒絕，但自動退款尚未完成：${message}`, 502);
    }
  }
  if (isOrderTerminal(order)) throw new OrderCancellationError('此訂單已處理，不能重複拒單', 409);
  const currentStatus = String(order.status || '').trim();
  if (!['', 'waiting', 'pending', 'waiting_accept', '等待接單', '等待店家接單'].includes(currentStatus)) {
    throw new OrderCancellationError('此訂單已接單或正在處理，不能拒單', 409);
  }
  const now = new Date().toISOString();
  let isPaid = false;
  let processingPayment = false;
  const orderRef = adminDatabaseRef(`orders/${order.key}`);
  const transition = await orderRef.transaction((current) => {
    isPaid = false;
    processingPayment = false;
    // 首次 callback 的 cache null 回傳 null 讓 SDK 以 server 值重跑，勿 abort。
    if (current === null || current === undefined) return null;
    const latest = current as FirebaseOrder;
    if (String(latest.orderNo) !== String(orderNo) || isOrderTerminal(latest)) return;
    const status = String(latest.status || '').trim();
    if (!['', 'waiting', 'pending', 'waiting_accept', '等待接單', '等待店家接單'].includes(status)) return;
    if (getPaymentDisplayStatus(latest) === '付款處理中') { processingPayment = true; return; }
    isPaid = getPaymentDisplayStatus(latest) === '已付款';
    return {
      ...latest,
      channel: latest.channel || 'online',
      status: 'rejected', rejected: true, processed: true,
      rejectedAt: now, rejectedBy: operator || 'POS',
      voided: true, paymentStatus: isPaid ? 'refund_pending' : 'cancelled',
      refundStatus: isPaid ? 'pending' : null,
      pointsReversalStatus: 'pending', pointsReversalError: null,
    };
  });
  if (!transition.snapshot.val()) throw new OrderCancellationError('找不到這筆訂單', 404);
  if (!transition.committed) {
    if (processingPayment) throw new OrderCancellationError('此訂單付款處理中，請稍後再拒單', 409);
    throw new OrderCancellationError('訂單狀態已變更，請重新整理後確認', 409);
  }
  const rejectedOrder = { key: order.key, ...(transition.snapshot.val() || {}) } as FirebaseOrder;
  let pointsReversalPending = false;
  try { await reverseOrderPoints(orderNo, order.key); }
  catch (error) { pointsReversalPending = true; console.error('店家拒單後點數回收失敗:', error); }
  if (!isPaid) return { rejected: true, refunded: false, refundPending: false, pointsReversalPending };
  try {
    const refundResult = await completeLinePayRefund(rejectedOrder);
    return { rejected: true, refunded: refundResult.refunded, refundPending: refundResult.pending, pointsReversalPending };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'LINE Pay 自動退款失敗';
    await updateOrder(rejectedOrder, { paymentStatus: 'refund_failed', refundStatus: 'failed', refundError: message, refundFailedAt: new Date().toISOString() });
    throw new OrderCancellationError(`訂單已拒絕，但自動退款尚未完成：${message}`, 502);
  }
}

/**
 * POS 同意客人取消申請（已付款自動退款，2026-12-18）。
 * 順序：先 LINE Pay 退款成功，才取消訂單＋回收點數＋申請核准；
 * 退款失敗/處理中一律不取消、申請維持 pending，回真實錯誤供 POS 顯示，
 * 店員修正後可再按同意（completeLinePayRefund 冪等、1165 已退款視為成功）。
 * 未付款單也走同一函式（不退款、直接取消扣點），POS 只需一個入口。
 */
const STAFF_CANCELLABLE_STATUSES = new Set(['', 'waiting', 'pending', 'waiting_accept', 'accepted', 'preparing', '等待接單', '等待店家接單', '已接單', '製作中']);

async function refundThenCancelOrder(order: FirebaseOrder, operator: string, reason: string, cancelRequestId?: string) {
  const status = String(order.status || '').trim();
  if (status === 'ready' || status === '可取餐') {
    throw new OrderCancellationError('這筆訂單已可取餐，不能同意取消申請；取消申請先保留，請按「拒絕申請」回覆客人', 409);
  }
  if (!STAFF_CANCELLABLE_STATUSES.has(status)) {
    throw new OrderCancellationError('這筆訂單目前的狀態不能取消，請重新整理後再操作；取消申請先保留', 409);
  }
  const paymentStatus = getPaymentDisplayStatus(order);
  if (paymentStatus === '付款處理中') {
    throw new OrderCancellationError('此訂單付款處理中，付款結果確定後再同意取消；取消申請先保留', 409);
  }
  const isPaid = paymentStatus === '已付款';
  let refunded = isOrderRefunded(order);
  if (isPaid && !refunded) {
    try {
      const refundResult = await completeLinePayRefund(order);
      if (refundResult.pending) {
        const message = 'LINE Pay 退款處理中，訂單尚未取消；取消申請先保留，請稍後再按同意確認結果';
        await writeCancelRequestRefundError(order, cancelRequestId, {
          code: 'refund_pending', message, at: new Date().toISOString(),
        });
        throw new OrderCancellationError(message, 409, { code: 'refund_pending', orderNo: String(order.orderNo ?? '') });
      }
      refunded = refundResult.refunded;
    } catch (error) {
      if (error instanceof OrderCancellationError) throw error;
      const record = refundErrorRecord(error);
      const message = record.message;
      // 只記錯誤碼＋訂單編號＋訊息，不記 secret/token/個資。
      console.error('[linepay-refund] 自動退款失敗', {
        orderNo: String(order.orderNo ?? ''), code: record.code, message, at: record.at,
      });
      // LINE Pay 已退款、只是狀態補寫失敗：不能標 refund_failed 誤導店員以為沒退，
      // 保留 refund_pending＋failed 讓再按同意立即走 1165／已退款補寫（不重複退）。
      const refundDoneStatusPending = message.startsWith('LINE Pay 已退款');
      await updateOrder(order, {
        paymentStatus: refundDoneStatusPending ? 'refund_pending' : 'refund_failed',
        refundStatus: 'failed',
        refundError: message, refundFailedAt: record.at, refundAttemptStartedAt: null,
      }).catch(() => undefined);
      await writeCancelRequestRefundError(order, cancelRequestId, record);
      throw new OrderCancellationError(
        refundDoneStatusPending
          ? `${message}，訂單尚未取消，取消申請先保留`
          : `LINE Pay 自動退款失敗，訂單尚未取消，取消申請先保留：${message}`, 502,
        { code: record.code, orderNo: String(order.orderNo ?? '') },
      );
    }
  }
  // 退款成功（或未付款）才取消；transaction 重驗狀態，避免退款期間訂單被完成。
  const now = new Date().toISOString();
  let stateChanged = false;
  const transition = await adminDatabaseRef(`orders/${order.key}`).transaction((current) => {
    stateChanged = false;
    // 首次 callback 的 cache null 回傳 null 讓 SDK 以 server 值重跑，勿 abort；
    // 否則退款成功後取消這步會同樣卡死（911 根因的同型坑）。
    if (current === null || current === undefined) return null;
    const latest = current as FirebaseOrder;
    const latestStatus = String(latest.status || '').trim();
    if (latestStatus === 'cancelled' || latestStatus === '已取消') return latest;
    if (!STAFF_CANCELLABLE_STATUSES.has(latestStatus)) { stateChanged = true; return; }
    return {
      ...latest, status: 'cancelled', voided: true,
      cancelledAt: now, cancelledBy: 'store', cancelReason: reason,
      cancelledByOperator: operator || 'POS', updatedAt: Date.now(),
      ...(refunded ? { payment: '已退款', paymentStatus: 'refunded', refundStatus: 'refunded', refunded: true } : { paymentStatus: 'cancelled' }),
      pointsReversalStatus: 'pending', pointsReversalError: null,
    };
  });
  if (!transition.snapshot.val()) {
    throw new OrderCancellationError('退款已完成，但訂單已不存在，請重新整理確認後再處理取消申請', 409);
  }
  if (!transition.committed) {
    throw new OrderCancellationError(stateChanged
      ? '退款已完成，但訂單狀態已變更，請重新整理確認後再處理取消申請'
      : '訂單狀態更新失敗，取消申請先保留，請稍後再試', 409);
  }
  // 退款＋取消成功：清掉取消申請上先前失敗留下的 refundError。
  await writeCancelRequestRefundError(order, cancelRequestId, null);
  let pointsReversalPending = false;
  try { await reverseOrderPoints(String(order.orderNo ?? ''), order.key); }
  catch (error) { pointsReversalPending = true; console.error('同意取消後點數回收失敗:', error); }
  return { refunded, pointsReversalPending };
}

export async function approveCancelRequestByStaff(requestId: string, operator: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new OrderCancellationError('取消申請資料不完整，請重新整理後再操作', 400);
  const requestRef = adminDatabaseRef(`pos/cancelRequests/${requestId}`);
  const request = (await requestRef.get()).val() as Record<string, unknown> | null;
  if (!request || typeof request !== 'object') throw new OrderCancellationError('找不到這筆取消申請，可能已被處理或清除', 404);
  const requestStatus = String(request.status || 'pending').trim().toLowerCase();
  if (!['', 'pending', 'waiting', 'requested'].includes(requestStatus)) {
    throw new OrderCancellationError('這筆取消申請已被處理，不能重複操作', 409);
  }
  const orderId = [request.orderId, request.order_id, request.orderKey].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  const orderNo = request.orderNo != null ? String(request.orderNo) : '';
  let order: FirebaseOrder | null = null;
  if (orderId && /^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    const value = (await adminDatabaseRef(`orders/${orderId}`).get()).val() as Omit<FirebaseOrder, 'key'> | null;
    if (value) order = { ...value, key: orderId } as FirebaseOrder;
  }
  if (!order && orderNo) order = await findOrderByNo(orderNo);
  if (!order) throw new OrderCancellationError('申請的訂單已不存在，無法同意取消；請按「拒絕申請」回覆客人', 404);

  const alreadyCancelled = ['cancelled', '已取消'].includes(String(order.status || '').trim());
  const result = alreadyCancelled
    ? { refunded: isOrderRefunded(order), pointsReversalPending: false }
    : await refundThenCancelOrder(order, operator, '客人申請取消，門市同意', requestId);
  const now = Date.now();
  await requestRef.update({
    status: 'approved', handledAt: now, handledBy: operator || 'POS',
    decidedAt: now, decidedBy: operator || 'POS',
    refunded: result.refunded, refundError: null,
    refundErrorCode: null, refundErrorMessage: null, refundErrorAt: null,
  });
  await adminDatabaseRef(`pos/cancelRequestClaims/${order.key}`).update({
    status: 'approved', updatedAt: now,
  }).catch(() => undefined);
  return {
    decision: 'approved' as const, requestId, orderId: order.key,
    orderCancelled: true, refunded: result.refunded,
    pointsReversalPending: result.pointsReversalPending, alreadyProcessed: alreadyCancelled,
  };
}

/** POS 直接取消已付款訂單：同樣先自動退款成功才取消＋回收點數。 */
export async function cancelOrderByStaff(orderNo: string, orderId: string | undefined, operator: string, reason = '門市取消') {
  let order: FirebaseOrder | null = null;
  if (orderId && /^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    const value = (await adminDatabaseRef(`orders/${orderId}`).get()).val() as Omit<FirebaseOrder, 'key'> | null;
    if (value && String(value.orderNo) === String(orderNo)) order = { ...value, key: orderId } as FirebaseOrder;
  }
  if (!order) order = await findOrderByNo(orderNo);
  if (!order) throw new OrderCancellationError('這筆訂單已不存在或已處理', 404);
  if (['cancelled', '已取消'].includes(String(order.status || '').trim())) {
    return { refunded: isOrderRefunded(order), alreadyProcessed: true, pointsReversalPending: false };
  }
  const result = await refundThenCancelOrder(order, operator, reason);
  return { refunded: result.refunded, alreadyProcessed: false, pointsReversalPending: result.pointsReversalPending };
}


export type { FirebaseOrder };
