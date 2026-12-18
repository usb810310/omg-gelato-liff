import { NextResponse } from 'next/server';
import { callLinePay, findOrderByNo, getLiffV2Url, getPublicSiteUrl, updateOrder } from '@/lib/linepay';
import { earnOnlineOrderPointsByUserId, getLineMember } from '@/lib/member-points';
import { getPaymentDisplayStatus, isOrderTerminal } from '@/lib/order-status';
import { isLinePayEnvEnabled, isLinePayStoreEnabled } from '@/lib/online-payment';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  if (!isLinePayEnvEnabled()) {
    return NextResponse.json({ success: false, error: '線上 LINE Pay 暫停使用，請現場付款' }, { status: 503 });
  }
  // 店家線上金流開關關閉時，新付款與已建單補付都擋下（已在 LINE Pay
  // 流程中的 confirm 回跳不受影響，照常完成或退款）。
  if (!(await isLinePayStoreEnabled())) {
    return NextResponse.json({ success: false, error: '線上金流目前關閉，請到店現場付款' }, { status: 503 });
  }
  try {
    const body = await request.json();
    const { orderNo, accessToken } = body as { orderNo?: string | number; accessToken?: string };
    if (!orderNo || !accessToken) {
      return NextResponse.json({ success: false, error: '缺少 orderNo 或登入資訊' }, { status: 400 });
    }
    // 身分改伺服器驗證：不信前端 userId，以 LINE access token 查本人。
    const member = await getLineMember(accessToken).catch(() => null);
    if (!member?.userId) return NextResponse.json({ success: false, error: 'LINE 登入已失效，請重新開啟點餐頁' }, { status: 401 });
    const userId = member.userId;

    const order = await findOrderByNo(orderNo);
    if (!order) return NextResponse.json({ success: false, error: '找不到這筆訂單' }, { status: 404 });
    if (!order.userId || order.userId !== userId) {
      return NextResponse.json({ success: false, error: '無權限操作這筆訂單' }, { status: 403 });
    }
    if (isOrderTerminal(order) || getPaymentDisplayStatus(order) === '已付款') {
      return NextResponse.json({ success: false, error: '這筆訂單目前無法付款' }, { status: 409 });
    }

    const awardAfterPaid = async () => {
      try {
        await earnOnlineOrderPointsByUserId({ userId, orderNo: String(orderNo), orderId: order.key });
      } catch (awardError) {
        console.error('LINE Pay 已付款訂單補入點失敗:', awardError);
      }
    };

    // 同一筆訂單只允許一個 LINE Pay 交易。若第一次付款已建立交易，
    // 重新點擊付款時先查詢原交易，避免再次 request 觸發 LINE Pay 1172。
    const existingTransactionId = String(order.linePayTransactionId || '').trim();
    if (existingTransactionId && ['付款處理中', '付款失敗'].includes(getPaymentDisplayStatus(order))) {
      try {
        const statusResponse = await callLinePay<{ returnCode?: string | number; info?: { payInfo?: unknown[] } }>({
          method: 'GET',
          path: `/v4/payments/requests/${encodeURIComponent(existingTransactionId)}/check`,
          timeoutMs: 20000,
          acceptReturnCodes: ['0110', '0121', '0123'],
        });
        const statusCode = String(statusResponse.returnCode || '');
        if (statusCode === '0110') {
          const confirmed = await callLinePay<{ info?: { transactionId?: string | number; payInfo?: unknown[] } }>({
            method: 'POST',
            path: `/v4/payments/${encodeURIComponent(existingTransactionId)}/confirm`,
            body: { amount: Number(order.total || 0), currency: 'TWD' },
            timeoutMs: 45000,
          });
          await updateOrder(order, {
            payment: '已付款',
            paymentStatus: 'paid',
            linePayTransactionId: String(confirmed.info?.transactionId || existingTransactionId),
            linePayConfirmedAt: new Date().toISOString(),
            linePayResult: confirmed.info?.payInfo || null,
          });
          await awardAfterPaid();
          return NextResponse.json({ success: true, alreadyConfirmed: true, orderNo: String(orderNo) });
        }
        if (statusCode === '0123') {
          await updateOrder(order, {
            payment: '已付款',
            paymentStatus: 'paid',
            linePayConfirmedAt: new Date().toISOString(),
            linePayResult: statusResponse.info?.payInfo || null,
          });
          await awardAfterPaid();
          return NextResponse.json({ success: true, alreadyConfirmed: true, orderNo: String(orderNo) });
        }
        if (statusCode === '0121') {
          // 顧客取消付款或等待逾時：清掉舊交易並標付款失敗，客人下一次
          // 點付款會建立新交易，不再永遠卡在付款處理中。
          await updateOrder(order, {
            payment: '付款失敗',
            paymentStatus: 'failed',
            linePayTransactionId: null,
            linePayError: '顧客取消付款或付款等待逾時',
            paymentFailedAt: new Date().toISOString(),
          });
          return NextResponse.json({
            success: false,
            paymentFailed: true,
            error: '上一筆 LINE Pay 付款未完成（取消或逾時），請重新點付款或改現場付款。',
          }, { status: 409 });
        }
      } catch (statusError) {
        console.error('LINE Pay 既有交易狀態查詢失敗，保留付款處理中:', statusError);
        const message = statusError instanceof Error ? statusError.message : 'LINE Pay 狀態查詢失敗';
        return NextResponse.json({
          success: false,
          paymentPending: true,
          error: `這筆訂單已有付款流程，狀態查詢失敗：${message}。請稍候重新整理訂單狀態，不要重複付款。`,
        }, { status: 409 });
      }
      return NextResponse.json({
        success: false,
        paymentPending: true,
        error: '這筆訂單已有付款流程，請稍候重新整理訂單狀態，不要重複付款。',
      }, { status: 409 });
    }

    const amount = Number(order.total || 0);
    if (!Number.isInteger(amount) || amount <= 0) {
      return NextResponse.json({ success: false, error: '訂單金額不正確' }, { status: 400 });
    }

    const products = (order.items || []).map((item, index) => ({
      id: `item-${index + 1}`,
      name: item.name || 'Gelato',
      quantity: Number(item.qty || 1),
      price: Number(item.price || 0),
      ...(item.flavorDisplay ? { options: item.flavorDisplay } : {}),
    }));
    const packages = [{
      id: 'gelato-store',
      amount,
      products: products.length ? products : [{ id: 'gelato-order', name: `On My Gelato 訂單 ${orderNo}`, quantity: 1, price: amount }],
    }];
    const siteUrl = getPublicSiteUrl();
    const requestBody = {
      amount,
      currency: 'TWD',
      orderId: String(orderNo),
      packages,
      redirectUrls: {
        confirmUrl: `${siteUrl}/api/linepay/confirm`,
        cancelUrl: `${siteUrl}/api/linepay/cancel`,
      },
    };

    // Verify Firebase can record the in-flight state before creating a LINE Pay transaction.
    await updateOrder(order, {
      payment: '付款處理中',
      paymentStatus: 'processing',
      paymentProvider: 'LINE_PAY',
    });

    let linePayResponse: { info?: { paymentUrl?: { web?: string; app?: string }; transactionId?: string | number } };
    try {
      linePayResponse = await callLinePay({
        method: 'POST',
        path: '/v4/payments/request',
        body: requestBody,
        timeoutMs: 15000,
      });
    } catch (requestError) {
      const message = requestError instanceof Error ? requestError.message : 'LINE Pay 付款請求失敗';
      const returnCode = message.match(/\((\d{4})\)\s*$/)?.[1];
      if (returnCode) {
        // LINE Pay 明確回拒（如 1106 標頭驗證失敗）：交易沒有建立，
        // 把訂單改回付款失敗，客人可補付或改現場付款，不卡 processing。
        await updateOrder(order, {
          payment: '付款失敗',
          paymentStatus: 'failed',
          linePayTransactionId: null,
          linePayError: message,
          paymentFailedAt: new Date().toISOString(),
        }).catch((updateError) => console.error('LINE Pay 遭拒後回復訂單狀態失敗:', updateError));
        return NextResponse.json({
          success: false,
          paymentFailed: true,
          error: `LINE Pay 拒絕付款請求：${message}。訂單未付款，可重新點付款或改現場付款。`,
        }, { status: 502 });
      }
      // 網路/逾時等不確定結果：交易可能已建立，保留 processing 防重複付款。
      return NextResponse.json({
        success: false,
        paymentPending: true,
        error: `LINE Pay 付款結果不確定：${message}。請稍候重新整理訂單狀態，不要重複付款。`,
      }, { status: 502 });
    }
    const info = linePayResponse.info;
    const paymentUrl = info?.paymentUrl?.app || info?.paymentUrl?.web;
    if (!paymentUrl || !info?.transactionId) throw new Error('LINE Pay 未回傳付款網址或交易編號');

    try {
      await updateOrder(order, {
        linePayTransactionId: String(info.transactionId),
        paymentRequestedAt: new Date().toISOString(),
      });
    } catch (error) {
      // Keep the payment URL usable; the confirm callback can reconcile by order number.
      console.error('LINE Pay request created but transaction details were not persisted:', {
        orderNo: String(orderNo),
        transactionId: String(info.transactionId),
        error,
      });
    }

    return NextResponse.json({
      success: true,
      paymentUrl,
      webPaymentUrl: info.paymentUrl?.web || paymentUrl,
      appPaymentUrl: info.paymentUrl?.app || paymentUrl,
      transactionId: String(info.transactionId),
      orderNo: String(orderNo),
      returnUrl: getLiffV2Url({ tab: 'service', orderNo: String(orderNo) }),
    });
  } catch (error) {
    console.error('LINE Pay request failed:', error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'LINE Pay 付款請求失敗' }, { status: 500 });
  }
}
