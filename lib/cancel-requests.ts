import { adminDatabaseRef } from '@/lib/firebase-admin';
import { getPaymentDisplayStatus, isOrderCancelled, isOrderTerminal } from '@/lib/order-status';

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
//     items: [{ name, qty, flavorDisplay }],
//     decidedAt?, decidedBy?, decisionNote?   // POS 決定時寫入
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
// 已付款（需退款）或付款處理中不建立申請，回覆請聯絡店家。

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
  total?: number | string;
  items?: Array<{ name?: string; qty?: number; flavorDisplay?: string }>;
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
  items: Array<{ name: string; qty: number; flavorDisplay: string }>;
  decidedAt?: number | string;
  decidedBy?: string;
  decisionNote?: string;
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
  const parsed = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isCancellableUnpaid(order: CancelOrderRecord) {
  const status = String(order.status || '').trim();
  if (isOrderTerminal(order) || !CANCELLABLE_STATUSES.has(status)) return false;
  const payment = getPaymentDisplayStatus(order);
  return payment !== '已付款' && payment !== '付款處理中';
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
    target = orders.find(isCancellableUnpaid) || null;
    if (!target) {
      const active = orders.find((order) => !isOrderTerminal(order) && String(order.status || '').trim() !== 'completed');
      if (active && getPaymentDisplayStatus(active) === '已付款') {
        return {
          outcome: 'paid', request: null, order: active,
          replyText: `你最近一筆訂單（${pickupLabel(active)}）已經付款，無法在這裡取消。\n需要取消請聯絡店家協助退款處理。`,
        };
      }
      if (active && getPaymentDisplayStatus(active) === '付款處理中') {
        return {
          outcome: 'processing', request: null, order: active,
          replyText: `你最近一筆訂單（${pickupLabel(active)}）付款處理中，暫時無法申請取消，請稍後再試或聯絡店家。`,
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
        replyText: '找不到可以申請取消的訂單。\n只有尚未付款、還沒可取餐的訂單可以申請取消；如果剛下單，請稍等幾秒再試一次。',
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
  const payment = getPaymentDisplayStatus(target);
  if (payment === '已付款') {
    return {
      outcome: 'paid', request: null, order: target,
      replyText: `這筆訂單（${pickupLabel(target)}）已經付款，無法在這裡取消。\n需要取消請聯絡店家協助退款處理。`,
    };
  }
  if (payment === '付款處理中') {
    return {
      outcome: 'processing', request: null, order: target,
      replyText: `這筆訂單（${pickupLabel(target)}）付款處理中，暫時無法申請取消，請稍後再試或聯絡店家。`,
    };
  }
  if (!isCancellableUnpaid(target)) {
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
    items: (target.items || []).map((item) => ({
      name: String(item.name || '商品'),
      qty: Number(item.qty || 1),
      flavorDisplay: String(item.flavorDisplay || ''),
    })),
  };
  await requestRef.set(request);

  return {
    outcome: 'created',
    request,
    order: target,
    replyText: `已收到你的取消申請（${pickupLabel(target)}），已通知店家，請等店家確認。\n店家確認前訂單還沒有取消；結果會顯示在 LIFF 訂單卡，在 LINE 傳「取消結果」也可以查詢。`,
  };
}
