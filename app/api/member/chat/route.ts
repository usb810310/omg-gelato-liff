import { NextResponse } from 'next/server';
import { getLineMember } from '@/lib/member-points';
import {
  appendChatMessage,
  createCancelRequest,
  listChatMessages,
  listOwnCancelRequests,
} from '@/lib/cancel-requests';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// LIFF 內建聊天窗口（服務頁）：客人傳訊息給店家，傳「取消訂單」時建立
// 取消申請等店家在 POS 同意，不直接取消、不發 LINE Push、不扣推播額度。
// 身分一律以伺服器向 LINE 驗證的 accessToken 為準，不接受前端傳入 userId；
// 客人只能讀寫自己的聊天與申請（pos/* 節點 RTDB rules 員工限定，前端不直連）。
//   action:'list' → { messages, cancelRequests }
//   action:'send', text, orderId?/orderNo? → { replyText, outcome?, cancelRequest?, messages, cancelRequests }

const MAX_TEXT_LENGTH = 500;

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const accessToken = typeof body?.accessToken === 'string' ? body.accessToken.trim() : '';
    if (!accessToken || accessToken.length > 8192) {
      return NextResponse.json({ success: false, error: '缺少有效的 LINE 登入資訊' }, { status: 401 });
    }
    const member = await getLineMember(accessToken);
    const action = typeof body?.action === 'string' ? body.action : 'list';

    if (action === 'list') {
      const [messages, cancelRequests] = await Promise.all([
        listChatMessages(member.userId),
        listOwnCancelRequests(member.userId),
      ]);
      return NextResponse.json(
        { success: true, messages, cancelRequests },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    if (action !== 'send') {
      return NextResponse.json({ success: false, error: '不支援的操作' }, { status: 400 });
    }

    const text = typeof body?.text === 'string' ? body.text.trim().slice(0, MAX_TEXT_LENGTH) : '';
    if (!text) {
      return NextResponse.json({ success: false, error: '請輸入訊息' }, { status: 400 });
    }
    const orderId = typeof body?.orderId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.orderId.trim())
      ? body.orderId.trim() : undefined;
    const orderNo = typeof body?.orderNo === 'string' || typeof body?.orderNo === 'number'
      ? String(body.orderNo).trim().slice(0, 64) || undefined : undefined;

    // 取消意圖：傳「取消訂單」；或從訂單卡按「申請取消訂單」帶 orderId 傳含「取消」的訊息。
    const isCancelIntent = text.includes('取消訂單') || (Boolean(orderId || orderNo) && text.includes('取消'));

    if (!isCancelIntent) {
      await appendChatMessage({
        userId: member.userId,
        displayName: member.displayName,
        sender: 'customer',
        text,
        source: 'liff-chat',
      });
      const replyText = '訊息已送到店家，店家會在營業時間回覆，結果會顯示在這裡。\n要取消訂單請傳「取消訂單」，我會幫你送出申請等店家確認。';
      await appendChatMessage({
        userId: member.userId,
        displayName: member.displayName,
        sender: 'system',
        text: replyText,
        source: 'liff-chat',
      });
      const [messages, cancelRequests] = await Promise.all([
        listChatMessages(member.userId),
        listOwnCancelRequests(member.userId),
      ]);
      return NextResponse.json(
        { success: true, replyText, messages, cancelRequests },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const result = await createCancelRequest({
      userId: member.userId,
      displayName: member.displayName,
      message: text,
      source: 'liff-chat',
      orderId,
      orderNo,
    });
    const orderFields = result.order
      ? {
          orderId: result.order.key,
          orderNo: String(result.order.orderNo ?? ''),
          pickupNo: String(result.order.pickupNo || result.order.orderNo || ''),
        }
      : {};
    await appendChatMessage({
      userId: member.userId,
      displayName: member.displayName,
      sender: 'customer',
      text,
      source: 'liff-chat',
      ...orderFields,
      ...(result.request ? { cancelRequestId: result.request.id } : {}),
    });
    await appendChatMessage({
      userId: member.userId,
      displayName: member.displayName,
      sender: 'system',
      text: result.replyText,
      source: 'liff-chat',
      ...orderFields,
      ...(result.request ? { cancelRequestId: result.request.id } : {}),
    });
    const [messages, cancelRequests] = await Promise.all([
      listChatMessages(member.userId),
      listOwnCancelRequests(member.userId),
    ]);
    return NextResponse.json(
      {
        success: true,
        outcome: result.outcome,
        replyText: result.replyText,
        cancelRequest: result.request,
        messages,
        cancelRequests,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('[member-chat] 聊天處理失敗', error);
    const message = error instanceof Error ? error.message : '聊天暫時無法使用，請稍後再試';
    return NextResponse.json(
      { success: false, error: message },
      { status: /Token|登入|會員/.test(message) ? 401 : 500 },
    );
  }
}
