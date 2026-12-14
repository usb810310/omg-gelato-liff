import { getLiffReturnUrl } from '@/lib/linepay';

export type OrderCardInput = {
  userId?: string | null;
  orderNo?: string | number;
  pickupNo?: string | number;
  pickupNumber?: string | number;
  pickupCode?: string | number;
  total?: number | string;
  items?: Array<{ name?: string; qty?: number; price?: number; flavorDisplay?: string }>;
  title?: string;
  subtitle?: string;
  paymentHint?: string;
  altText?: string;
};

export async function pushLineMessage(userId: string, message: Record<string, unknown>) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) throw new Error('LINE_CHANNEL_ACCESS_TOKEN 未設定');
  const response = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to: userId, messages: [message] }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `LINE 推送失敗（HTTP ${response.status}）`);
  }
}

function liffTabUrl(tab: string, orderNo?: string) {
  const url = new URL(getLiffReturnUrl());
  url.searchParams.set('tab', tab);
  if (orderNo) url.searchParams.set('orderNo', orderNo);
  return url.toString();
}

// 統一訂單小卡：成功送出訂單／接單／完成／取消／付款成功共用
export function buildOrderCard(order: OrderCardInput) {
  const orderNo = String(order.orderNo || '—');
  const pickupNo = String(order.pickupNo || order.pickupNumber || order.pickupCode || '待分配');
  const total = Number(order.total || 0);
  const title = order.title || '成功送出訂單';
  const itemRows: Record<string, unknown>[] = [];
  let itemCount = 0;
  (order.items || []).forEach((item, index) => {
    if (index > 0) itemRows.push({ type: 'separator', margin: 'md', color: '#ECE5DC' });
    const qty = Number(item.qty || 1);
    itemCount += qty;
    itemRows.push({
      type: 'box', layout: 'horizontal', margin: 'md', contents: [
        { type: 'text', text: `${item.name || '冰淇淋'}${qty > 1 ? ` × ${qty}` : ''}`, size: 'md', weight: 'bold', color: '#181512', wrap: true, flex: 5 },
        { type: 'text', text: `$${(Number(item.price || 0) * qty).toFixed(0)}`, size: 'md', weight: 'bold', color: '#181512', align: 'end', gravity: 'center', flex: 2 },
      ],
    });
    if (item.flavorDisplay) itemRows.push({ type: 'text', text: String(item.flavorDisplay).split(/\s*\+\s*/).join('＋'), size: 'sm', color: '#8A7F73', wrap: true, margin: 'xs' });
  });
  return {
    type: 'flex',
    altText: order.altText || `${title}，取餐號碼 ${pickupNo}`,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '20px', spacing: 'none', backgroundColor: '#FFFFFF',
        contents: [
          { type: 'box', layout: 'vertical', paddingAll: '14px', backgroundColor: '#F7ECDF', cornerRadius: '12px', contents: [
            { type: 'text', text: 'OMG! ON MY GELATO', size: 'xs', weight: 'bold', color: '#B36A3C', wrap: false },
            { type: 'text', text: title, size: 'xl', weight: 'bold', color: '#181512', wrap: true, margin: 'sm' },
            ...(order.subtitle ? [{ type: 'text', text: order.subtitle, size: 'md', weight: 'bold', color: '#8F4F27', wrap: true, margin: 'sm' }] : []),
          ] },
          { type: 'box', layout: 'horizontal', margin: 'lg', alignItems: 'center', contents: [
            { type: 'text', text: '取餐號碼：', size: 'md', weight: 'bold', color: '#8A7F73', wrap: false, flex: 2 },
            { type: 'text', text: pickupNo, size: '3xl', weight: 'bold', color: '#B36A3C', align: 'end', wrap: false, flex: 3 },
          ] },
          { type: 'text', text: `訂單編號：${orderNo}`, size: 'xs', color: '#8A7F73', wrap: false, margin: 'md' },
          ...(itemRows.length ? [{ type: 'separator', margin: 'lg', color: '#ECE5DC' }, ...itemRows] : []),
          { type: 'separator', margin: 'lg', color: '#ECE5DC' },
          { type: 'box', layout: 'horizontal', margin: 'lg', alignItems: 'center', contents: [
            { type: 'text', text: itemCount ? `共 ${itemCount} 項` : '合計', size: 'sm', color: '#8A7F73', wrap: false, flex: 1 },
            { type: 'text', text: `$${total.toFixed(0)}`, size: 'xl', weight: 'bold', color: '#181512', align: 'end', wrap: false, flex: 1 },
          ] },
          ...(order.paymentHint ? [{ type: 'text', text: order.paymentHint, size: 'sm', color: '#8F4F27', wrap: true, margin: 'md' }] : []),
        ],
      },
      footer: {
        type: 'box', layout: 'horizontal', paddingAll: '12px', spacing: 'sm', contents: [
          { type: 'button', style: 'primary', height: 'md', color: '#0071E3', flex: 1, action: { type: 'uri', label: '查看訂單', uri: liffTabUrl('service', orderNo) } },
          { type: 'button', style: 'secondary', height: 'md', flex: 1, action: { type: 'uri', label: '點數核銷', uri: liffTabUrl('points') } },
        ],
      },
    },
  };
}

export function buildPaymentSuccessCard(order: OrderCardInput) {
  return buildOrderCard({ ...order, title: '付款成功', subtitle: 'LINE Pay 已完成付款', paymentHint: '到店出示取餐號碼即可取餐' });
}

export async function pushLineTextSafe(userId: string, text: string) {
  try { await pushLineMessage(userId, { type: 'text', text }); } catch (e) { console.error('LINE 推播失敗', e); }
}
export function orderCancelledText(orderNo?: string | number) {
  return `訂單 ${orderNo || ''} 已取消，點數如已入帳將自動撤銷。`;
}
