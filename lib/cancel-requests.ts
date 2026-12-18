import { adminDatabaseRef } from '@/lib/firebase-admin';
import { getPaymentDisplayStatus, isOrderCancelled, isOrderTerminal } from '@/lib/order-status';
import { callLinePay } from '@/lib/linepay';
import { earnOnlineOrderPointsByUserId } from '@/lib/member-points';
import { isLinePayEnvEnabled } from '@/lib/online-payment';
import { sendPosPush } from '@/lib/pos-push';

// 客人取消訂單申請（店主 2026-12-15 定案）：客人不能直接取消，可在
// LIFF 指定訂單卡內申請，或在 LINE 傳「取消訂單」由系統自動找最近一筆
// 可申請訂單建立申請；店家在 POS 同意後才取消，客人傳「取消結果」查詢。
// 全程 LIFF 內／Reply API，不發 LINE Push、不扣推播額度。
//
// RTDB 節點（POS 端對接格式）：
//   pos/cancelRequests/{requestId} = {
//     id, orderId, orderNo, pickupNo, memberKey, lineUserId, displayName,
//     message, source: 'liff-chat' | 'line-keyword' | 'cancel-order-api',
//     status: 'pending' | 'approved' | 'rejected',
//     createdAt（ms）, createdAtIso, orderStatusAtRequest, orderTotal,
//     payment, paymentStatus, paymentMethod, refundRequired（已付款需退款）,
//     pickupDate, pickupTime,
//     items: [{ name, qty, price, flavorDisplay }],
//     decidedAt?, decidedBy?, decisionNote?   // POS 決定時寫入
//     refundError?: { code, message, at } | null  // 同意後退款失敗紀錄，成功清掉
//     refundErrorCode?/refundErrorMessage?/refundErrorAt?  // 同上攤平欄位供 POS 顯示
//     refundErrorHistory?: [{ code, message, at, orderNo }]  // 失敗歷史，成功不清
//   }
//   pos/cancelRequestClaims/{orderId} = { requestId, lineUserId, status, createdAt, updatedAt }
//     同一訂單防重複申請的原子佔位；POS 只更新 cancelRequests 的 status 也可，
//     客人再次申請時會先核對舊申請狀態，已決定（approved/rejected）才允許新申請。
//   pos/chatMessages/{memberKey}/{messageId} = {
//     id, memberKey, lineUserId, displayName,
//     sender: 'customer' | 'system' | 'store', text, source,
//     orderId?, orderNo?, pickupNo?, cancelRequestId?, createdAt（ms）
//   }
//     POS 讀 pos/chatMessages 即可看到客人訊息；店家回覆寫 sender:'store' 同節點，
//     客人端輪詢 /api/member/chat 就看得到（不需 LINE Push）。
//
// 可申請範圍（店主 2026-12-15 放寬）：未付款、還沒可取餐前都可以申請，
// 含自動接單的 accepted／preparing；ready（可取餐）後與已完成不可申請。
// 已付款：關鍵字不建立申請、引導到 LIFF 訂單卡申請（同意後退款）；
// 付款處理中：先向 LINE Pay 查詢原交易對帳（已付款/已逾時取消就更新訂單
// 再依新狀態處理），結果仍未確定才擋下且不建立申請——回覆必須明說
// 「尚未建立申請、店家不會收到」，並給下一步，避免客人以為已通知店家
// （2026-12-18 取餐號 357 實測：客人收到卡、POS 沒反應）。
//
// 自動配對（LINE 關鍵字，沒指定訂單）只看「今天」的訂單（Asia/Taipei
// 當日，另給跨午夜 2 小時寬限：昨晚深夜剛下的單過午夜仍可申請）。
// 2026-12-16 店主實測：舊的付款處理中訂單（非當日、狀態一直沒被清掉）
// 被當成「最近一筆」回覆擋住客人。舊單一律不配對、也不拿來解釋回覆，
// 沒有今天的單就回找不到可以申請取消的訂單。指定訂單（LIFF 訂單卡）
// 不受此窗口限制，照舊逐項驗狀態。

export const CANCELLABLE_STATUSES = new Set([
  '', 'waiting', 'pending', 'waiting_accept', 'accepted', 'preparing',
  '等待接單', '等待店家接單', '已接單', '製作中',
]);

export type CancelOrderRecord = {
  key: string;
  orderNo?: string | number;
  pickupNo?: string | number;
  userId?: string | null;
  status?: string;
  payment?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  paymentProvider?: string;
  paymentRequestedAt?: string | number;
  linePayTransactionId?: string | number | null;
  pickupDate?: string;
  pickupTime?: string;
  total?: number | string;
  items?: Array<{ name?: string; qty?: number; price?: number; flavorDisplay?: string }>;
  createdAt?: string | number;
  time?: string | number;
  [key: string]: unknown;
};

export type CancelRequest = {
  id: string;
  orderId: string;
  orderNo: string;
  pickupNo: string;
  memberKey: string;
  lineUserId: string;
  displayName: string;
  message: string;
  source: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: number;
  createdAtIso: string;
  orderStatusAtRequest: string;
  orderTotal: number | string;
  payment: string;
  paymentStatus: string;
  paymentMethod: string;
  refundRequired: boolean;
  pickupDate: string;
  pickupTime: string;
  items: Array<{ name: string; qty: number; price: number; flavorDisplay: string }>;
  decidedAt?: number | string;
  decidedBy?: string;
  decisionNote?: string;
  refundError?: { code: string; message: string; at: string } | null;
  refundErrorCode?: string | null;
  refundErrorMessage?: string | null;
  refundErrorAt?: string | null;
  refundErrorHistory?: Array<{ code: string; message: string; at: string; orderNo: string }>;
};

export type ChatMessage = {
  id: string;
  memberKey: string;
  lineUserId: string;
  displayName: string;
  sender: 'customer' | 'system' | 'store';
  text: string;
  source: string;
  orderId?: string;
  orderNo?: string;
  pickupNo?: string;
  cancelRequestId?: string;
  createdAt: number;
};

export function memberKeyFor(userId: string) {
  return `line_${userId.replace(/[^A-Za-z0-9_-]/g, '')}`;
}

function orderTime(order: CancelOrderRecord) {
  const raw = order.createdAt ?? order.time;
  // 新單 createdAt 是 ISO 字串；舊單可能是秒或毫秒的數字（或數字字串）。
  const numeric = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim())
      ? Number(raw)
      : NaN;
  if (Number.isFinite(numeric) && numeric > 0) {
    // 1e11 以下視為秒（毫秒的現在約 1.7e12），換算成毫秒。
    return numeric < 1e11 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(String(raw || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

// Asia/Taipei 無日光節約，固定 UTC+8 即可算當地日期序號。
function taipeiDayNumber(timestampMs: number) {
  return Math.floor((timestampMs + 8 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000));
}

const AUTO_CANCEL_CROSS_MIDNIGHT_GRACE_MS = 2 * 60 * 60 * 1000;
const AUTO_CANCEL_CLOCK_SKEW_MS = 5 * 60 * 1000;

// 自動配對的新鮮度：台北當日的訂單，或 2 小時內下的單（跨午夜寬限）。
// 時間缺失／無法解析（orderTime 為 0）的舊單視為不新鮮，不配對也不回覆。
export function isRecentAutoCancelOrder(order: CancelOrderRecord, now = Date.now()) {
  const created = orderTime(order);
  if (!created || created > now + AUTO_CANCEL_CLOCK_SKEW_MS) return false;
  return taipeiDayNumber(created) === taipeiDayNumber(now)
    || now - created <= AUTO_CANCEL_CROSS_MIDNIGHT_GRACE_MS;
}

export function isCancellableUnpaid(order: CancelOrderRecord) {
  const status = String(order.status || '').trim();
  if (isOrderTerminal(order) || !CANCELLABLE_STATUSES.has(status)) return false;
  const payment = getPaymentDisplayStatus(order);
  return payment !== '已付款' && payment !== '付款處理中';
}

// LINE 關鍵字自動配對（orders 需已依時間新到舊排序）：
// - target：今天最近一筆可申請（未付款、未可取餐）的訂單；
// - blocking：沒有可申請訂單時，今天最近一筆還沒結束的訂單，
//   用來解釋為什麼不能申請（已付款／付款處理中／已可取餐）。
// 兩者都只看今天的單：舊單既不會被配對建立申請，也不會被當成
// 「最近一筆」回覆擋住客人；今天有可申請的單時，舊的付款處理中
// 訂單更不會擋住它。
export function pickAutoCancelOrder(
  orders: CancelOrderRecord[],
  now = Date.now(),
): { target: CancelOrderRecord | null; blocking: CancelOrderRecord | null } {
  const recent = orders.filter((order) => isRecentAutoCancelOrder(order, now));
  const target = recent.find(isCancellableUnpaid) || null;
  if (target) return { target, blocking: null };
  const blocking = recent.find(
    (order) => !isOrderTerminal(order) && String(order.status || '').trim() !== 'completed',
  ) || null;
  return { target: null, blocking };
}

export async function findOwnOrders(userId: string): Promise<CancelOrderRecord[]> {
  const snapshot = await adminDatabaseRef('orders').orderByChild('userId').equalTo(userId).get();
  const orders: CancelOrderRecord[] = [];
  snapshot.forEach((child) => {
    const value = child.val() as Omit<CancelOrderRecord, 'key'> | null;
    if (value && child.key) orders.push({ ...value, key: child.key });
    return false;
  });
  return orders.sort((a, b) => orderTime(b) - orderTime(a));
}

export async function appendChatMessage(input: {
  userId: string;
  displayName?: string;
  sender: ChatMessage['sender'];
  text: string;
  source: string;
  orderId?: string;
  orderNo?: string;
  pickupNo?: string;
  cancelRequestId?: string;
}): Promise<ChatMessage> {
  const memberKey = memberKeyFor(input.userId);
  const ref = adminDatabaseRef(`pos/chatMessages/${memberKey}`).push();
  const message: ChatMessage = {
    id: ref.key || '',
    memberKey,
    lineUserId: input.userId,
    displayName: input.displayName || '',
    sender: input.sender,
    text: input.text,
    source: input.source,
    ...(input.orderId ? { orderId: input.orderId } : {}),
    ...(input.orderNo ? { orderNo: input.orderNo } : {}),
    ...(input.pickupNo ? { pickupNo: input.pickupNo } : {}),
    ...(input.cancelRequestId ? { cancelRequestId: input.cancelRequestId } : {}),
    createdAt: Date.now(),
  };
  await ref.set(message);
  return message;
}

// 注意：pos/* 節點在 RTDB rules 沒有 .indexOn，orderByChild 查詢會直接
// 丟 "Index not defined" 讓聊天連線失敗（2026-12-15 店主實測）。這兩個
// list 一律整節點讀回來在伺服器排序/過濾，不依賴 rules 索引，店主不需改 rules。
export async function listChatMessages(userId: string, limit = 50): Promise<ChatMessage[]> {
  const memberKey = memberKeyFor(userId);
  const snapshot = await adminDatabaseRef(`pos/chatMessages/${memberKey}`).get();
  const messages: ChatMessage[] = [];
  snapshot.forEach((child) => {
    const value = child.val() as ChatMessage | null;
    if (value && typeof value.text === 'string') messages.push({ ...value, id: child.key || value.id || '' });
    return false;
  });
  return messages
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
    .slice(-limit);
}

export async function listOwnCancelRequests(userId: string, limit = 10): Promise<CancelRequest[]> {
  const snapshot = await adminDatabaseRef('pos/cancelRequests').get();
  const requests: CancelRequest[] = [];
  snapshot.forEach((child) => {
    const value = child.val() as CancelRequest | null;
    if (value && value.lineUserId === userId) requests.push({ ...value, id: child.key || value.id || '' });
    return false;
  });
  return requests
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, limit);
}

export type CancelRequestOutcome =
  | 'created'        // 已建立申請，等店家確認
  | 'duplicate'      // 同一訂單已有 pending 申請
  | 'paid'           // 已付款，請聯絡店家退款
  | 'processing'     // 付款處理中
  | 'accepted'       // 已可取餐／已完成（名稱沿用舊版，語意為不可申請）
  | 'already_cancelled'
  | 'not_found';     // 找不到可申請訂單（非本人或無訂單）

export type CancelRequestResult = {
  outcome: CancelRequestOutcome;
  replyText: string;
  request: CancelRequest | null;
  order: CancelOrderRecord | null;
};

function pickupLabel(order: CancelOrderRecord) {
  return `取餐號 ${order.pickupNo || order.orderNo}`;
}

const PROCESSING_STALE_MS = 15 * 60 * 1000;

// 付款處理中擋下時的回覆：明說原因、尚未建立申請（店家不會收到）、下一步。
function processingReplyText(order: CancelOrderRecord) {
  const requestedAt = Date.parse(String(order.paymentRequestedAt || ''));
  const startedAt = Number.isFinite(requestedAt) ? requestedAt : orderTime(order);
  const stale = startedAt > 0 && Date.now() - startedAt >= PROCESSING_STALE_MS;
  return [
    `這筆訂單（${pickupLabel(order)}）的 LINE Pay 付款結果還沒確定，暫時無法申請取消，這次尚未建立申請，店家不會收到通知。`,
    '請等訂單卡的付款狀態確定後再申請：變成「已付款」就到 LIFF「服務」頁點該筆訂單卡申請取消，店家同意後會退款；變成未付款／付款失敗，再傳「取消訂單」或到訂單卡申請都可以。',
    stale
      ? '這筆付款已處理一段時間還沒確定，請不要重複付款，直接聯絡店家協助查詢付款結果。'
      : '請不要重複付款；若等了一段時間狀態都沒變，請直接聯絡店家協助查詢。',
  ].join('\n');
}

// 付款處理中先向 LINE Pay 查詢原交易對帳（與補付/confirm 相同的 check）：
// - 0123 已付款完成 → 更新訂單為已付款（補入點，冪等帳本）；
// - 0121 顧客取消付款或等待逾時 → 更新訂單為付款失敗，之後可照未付款申請；
// - 0110 已授權待確認或其他/查詢失敗 → 維持處理中，不在此確認收款
//   （客人正要取消，不先扣款再退款），由原 confirm 流程或店家查詢處理。
// 沒有交易編號（request 建立前就中斷）或 LINE Pay 未啟用時無法查詢，維持原狀。
async function reconcileProcessingPayment(order: CancelOrderRecord): Promise<CancelOrderRecord> {
  const transactionId = String(order.linePayTransactionId || '').trim();
  if (!transactionId || !isLinePayEnvEnabled()) return order;
  try {
    const statusResponse = await callLinePay<{ returnCode?: string | number; info?: { payInfo?: unknown[] } }>({
      method: 'GET',
      path: `/v4/payments/requests/${encodeURIComponent(transactionId)}/check`,
      timeoutMs: 20000,
      acceptReturnCodes: ['0110', '0121', '0123'],
    });
    const statusCode = String(statusResponse.returnCode || '');
    if (statusCode === '0123') {
      const patch = {
        payment: '已付款',
        paymentStatus: 'paid',
        linePayConfirmedAt: new Date().toISOString(),
        linePayResult: statusResponse.info?.payInfo || null,
        linePayError: null,
      };
      await adminDatabaseRef(`orders/${order.key}`).update(patch);
      if (order.userId) {
        try {
          await earnOnlineOrderPointsByUserId({ userId: order.userId, orderNo: String(order.orderNo || ''), orderId: order.key });
        } catch (awardError) {
          console.error('[cancel-requests] LINE Pay 對帳已付款補入點失敗:', awardError);
        }
      }
      return { ...order, ...patch };
    }
    if (statusCode === '0121') {
      const patch = {
        payment: '付款失敗',
        paymentStatus: 'failed',
        linePayError: '顧客取消付款或付款等待逾時',
        paymentFailedAt: new Date().toISOString(),
      };
      await adminDatabaseRef(`orders/${order.key}`).update(patch);
      return { ...order, ...patch };
    }
  } catch (error) {
    console.error('[cancel-requests] LINE Pay 付款狀態查詢失敗，維持付款處理中:', error);
  }
  return order;
}

// 建立取消申請（不直接取消訂單）。orderId 有給就綁該筆（仍驗本人），
// 沒給就綁該 LINE 帳號最近一筆可申請的未付款、未可取餐訂單（LINE 關鍵字用）。
export async function createCancelRequest(input: {
  userId: string;
  displayName?: string;
  message: string;
  source: 'liff-chat' | 'line-keyword' | 'cancel-order-api';
  orderId?: string;
  orderNo?: string;
}): Promise<CancelRequestResult> {
  const orders = await findOwnOrders(input.userId);
  let target: CancelOrderRecord | null = null;

  if (input.orderId || input.orderNo) {
    // 指定訂單：只認本人訂單，非本人／不存在一律友善回覆，不洩漏他人訂單。
    target = orders.find((order) =>
      (input.orderId && order.key === input.orderId)
      || (!input.orderId && input.orderNo && String(order.orderNo) === input.orderNo)) || null;
    if (!target) {
      return {
        outcome: 'not_found', request: null, order: null,
        replyText: '找不到這筆訂單，可能不是這個 LINE 帳號下的單，或已經處理完畢。需要協助請直接聯絡店家。',
      };
    }
  } else {
    // 只配對今天的訂單；舊單（例如一直沒清掉的付款處理中訂單）
    // 不建立申請、也不拿來回覆，沒有今天的單就回找不到。
    const picked = pickAutoCancelOrder(orders);
    target = picked.target;
    if (!target && picked.blocking && getPaymentDisplayStatus(picked.blocking) === '付款處理中') {
      // 先對帳：付款已逾時取消就變未付款，可直接照關鍵字流程建申請；
      // 已付款則走下方 paid 引導；仍處理中才擋下。
      const reconciled = await reconcileProcessingPayment(picked.blocking);
      if (isCancellableUnpaid(reconciled)) target = reconciled;
      else picked.blocking = reconciled;
    }
    if (!target) {
      const active = picked.blocking;
      if (active && getPaymentDisplayStatus(active) === '已付款') {
        return {
          outcome: 'paid', request: null, order: active,
          replyText: `你最近一筆訂單（${pickupLabel(active)}）已經付款。\n請到 LIFF「服務」頁點該筆訂單卡申請取消，店家同意後會退款處理。`,
        };
      }
      if (active && getPaymentDisplayStatus(active) === '付款處理中') {
        return {
          outcome: 'processing', request: null, order: active,
          replyText: processingReplyText(active),
        };
      }
      if (active) {
        return {
          outcome: 'accepted', request: null, order: active,
          replyText: `你最近一筆訂單（${pickupLabel(active)}）已經可取餐，無法申請取消。\n需要協助請直接聯絡店家。`,
        };
      }
      return {
        outcome: 'not_found', request: null, order: null,
        replyText: '找不到可以申請取消的訂單。\n關鍵字只配對尚未付款、還沒可取餐的訂單；已付款請到 LIFF「服務」頁訂單卡申請。如果剛下單，請稍等幾秒再試一次。',
      };
    }
  }

  // 指定訂單時逐項重驗狀態（與自動綁定同一套規則）。
  if (isOrderCancelled(target)) {
    return {
      outcome: 'already_cancelled', request: null, order: target,
      replyText: `這筆訂單（${pickupLabel(target)}）已經取消了，不用再處理。`,
    };
  }
  if (getPaymentDisplayStatus(target) === '付款處理中') {
    target = await reconcileProcessingPayment(target);
  }
  const payment = getPaymentDisplayStatus(target);
  // 已付款：關鍵字自動配對不處理（上面已擋），但 LIFF 指定訂單卡可申請，
  // 店家在 POS 同意後走既有退款＋撤點流程，不直接取消。
  const explicitPaidRequest = payment === '已付款' && Boolean(input.orderId || input.orderNo) && input.source !== 'line-keyword';
  if (payment === '付款處理中') {
    return {
      outcome: 'processing', request: null, order: target,
      replyText: processingReplyText(target),
    };
  }
  const cancellableStatus = !isOrderTerminal(target) && CANCELLABLE_STATUSES.has(String(target.status || '').trim());
  if (!isCancellableUnpaid(target) && !(explicitPaidRequest && cancellableStatus)) {
    return {
      outcome: 'accepted', request: null, order: target,
      replyText: `這筆訂單（${pickupLabel(target)}）已經可取餐或已完成，無法申請取消。\n需要協助請直接聯絡店家。`,
    };
  }

  // 防重複：先看佔位指向的申請是否還 pending；已決定才允許換新申請。
  const claimRef = adminDatabaseRef(`pos/cancelRequestClaims/${target.key}`);
  const claimSnap = await claimRef.get();
  const claim = claimSnap.val() as { requestId?: string } | null;
  if (claim?.requestId) {
    const existingSnap = await adminDatabaseRef(`pos/cancelRequests/${claim.requestId}`).get();
    const existing = existingSnap.val() as CancelRequest | null;
    if (existing && existing.status === 'pending') {
      return {
        outcome: 'duplicate',
        request: { ...existing, id: claim.requestId },
        order: target,
        replyText: `這筆訂單（${pickupLabel(target)}）已經送出取消申請，正在等店家確認，不用重複申請。\n結果會顯示在 LIFF 訂單卡，在 LINE 傳「取消結果」也可以查詢。`,
      };
    }
  }

  const now = Date.now();
  const requestRef = adminDatabaseRef('pos/cancelRequests').push();
  const requestId = requestRef.key || '';
  // 原子佔位：只有佔位不存在、或仍指向剛核對過的舊申請時才換成新申請，
  // 避免兩次同時送出建出兩筆 pending。注意 RTDB transaction 首次 callback
  // 可能拿到 cached null（舊卡轉移踩過），null 時先回傳 null 讓 SDK 用
  // server 值重跑，不能直接當「沒佔位」寫入。
  const claimState: { value: 'claimed' | 'duplicate' } = { value: 'duplicate' };
  const claimResult = await claimRef.transaction((current) => {
    claimState.value = 'duplicate';
    const existingClaim = current as { requestId?: string } | null;
    if (existingClaim?.requestId && existingClaim.requestId !== claim?.requestId) return;
    claimState.value = 'claimed';
    return {
      requestId,
      lineUserId: input.userId,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
  });
  if (!claimResult.committed || claimState.value !== 'claimed') {
    const latestSnap = await claimRef.get();
    const latestClaim = latestSnap.val() as { requestId?: string } | null;
    let existing: CancelRequest | null = null;
    if (latestClaim?.requestId) {
      const snap = await adminDatabaseRef(`pos/cancelRequests/${latestClaim.requestId}`).get();
      const value = snap.val() as CancelRequest | null;
      if (value) existing = { ...value, id: latestClaim.requestId };
    }
    return {
      outcome: 'duplicate',
      request: existing,
      order: target,
      replyText: `這筆訂單（${pickupLabel(target)}）已經送出取消申請，正在等店家確認，不用重複申請。\n結果會顯示在 LIFF 訂單卡，在 LINE 傳「取消結果」也可以查詢。`,
    };
  }

  const request: CancelRequest = {
    id: requestId,
    orderId: target.key,
    orderNo: String(target.orderNo ?? ''),
    pickupNo: String(target.pickupNo || target.orderNo || ''),
    memberKey: memberKeyFor(input.userId),
    lineUserId: input.userId,
    displayName: input.displayName || '',
    message: input.message,
    source: input.source,
    status: 'pending',
    createdAt: now,
    createdAtIso: new Date(now).toISOString(),
    orderStatusAtRequest: String(target.status || ''),
    orderTotal: target.total ?? '',
    payment,
    paymentStatus: String(target.paymentStatus || ''),
    paymentMethod: String(target.paymentMethod || target.paymentProvider || ''),
    refundRequired: payment === '已付款',
    pickupDate: String(target.pickupDate || ''),
    pickupTime: String(target.pickupTime || ''),
    items: (target.items || []).map((item) => ({
      name: String(item.name || '商品'),
      qty: Number(item.qty || 1),
      price: Number(item.price || 0),
      flavorDisplay: String(item.flavorDisplay || ''),
    })),
  };
  await requestRef.set(request);

  // 取消申請真的新建才推店主 POS 手機（免費 Web Push，不扣 LINE 額度）。
  // 三條入口（LINE 關鍵字／LIFF 訂單卡／cancel-order-api）都經本函式，
  // duplicate 在上面已 return，所以只推一次；sendPosPush 永不 throw，
  // 推播失敗不影響申請建立與回覆客人。
  await sendPosPush({
    title: '取消申請',
    body: `取餐號 ${request.pickupNo || request.orderNo} 申請取消，請到 POS 確認`,
    url: '/?view=orders',
    tag: `cancel-request-${requestId}`,
  });

  return {
    outcome: 'created',
    request,
    order: target,
    replyText: `已收到你的取消申請（${pickupLabel(target)}），已通知店家，請等店家確認。\n店家確認前訂單還沒有取消${payment === '已付款' ? '，同意後會退款處理' : ''}；結果會顯示在 LIFF 訂單卡，在 LINE 傳「取消結果」也可以查詢。`,
  };
}
