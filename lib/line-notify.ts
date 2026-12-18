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
  pickupLabel?: string;
  paymentLabel?: string;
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

// 訂單小卡：只用於下單完成那一則（全系統唯一付費推播，一單一則）。
// 接單/可取餐/取消/付款等狀態不再推播，客人傳關鍵字（免費 Reply）或看 LIFF。
// 版型與取消 Flex 卡一致（店主 2026-12-18 定案）：深綠頭＋米底＋狀態膠囊＋
// 取餐號大字＋白底訂單內容＋合計，快照提醒保留；按鈕一律關鍵字
// （message action，點了送出關鍵字走免費 Reply），不用 uri 開頁。
export function buildOrderCard(order: OrderCardInput) {
  const orderNo = String(order.orderNo || '—');
  const pickupNo = String(order.pickupNo || order.pickupNumber || order.pickupCode || '待分配');
  const total = Number(order.total || 0);
  const title = order.title || '成功送出訂單';
  const itemRows: Record<string, unknown>[] = [];
  (order.items || []).slice(0, 6).forEach((item) => {
    const qty = Number(item.qty || 1);
    itemRows.push({
      type: 'box', layout: 'horizontal', margin: 'sm', contents: [
        { type: 'text', text: `${item.name || '冰淇淋'}${qty > 1 ? ` × ${qty}` : ''}`, size: 'sm', color: '#181512', wrap: true, flex: 5 },
        { type: 'text', text: `$${(Number(item.price || 0) * qty).toFixed(0)}`, size: 'sm', weight: 'bold', color: '#181512', align: 'end', wrap: false, flex: 2 },
      ],
    });
    if (item.flavorDisplay) {
      itemRows.push({ type: 'text', text: String(item.flavorDisplay).split(/\s*\+\s*/).join('＋'), size: 'xs', color: '#8A7F73', wrap: true, margin: 'xs' });
    }
  });
  const detailLines = [
    order.pickupLabel ? `取餐時間：${order.pickupLabel}` : order.subtitle || '',
    order.paymentLabel ? `付款方式：${order.paymentLabel}` : order.paymentHint || '',
  ].filter(Boolean);
  return {
    type: 'flex',
    altText: order.altText || `${title}，取餐號碼 ${pickupNo}`,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '0px', spacing: 'none',
        backgroundColor: '#FAF6EF',
        contents: [
          {
            type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'none',
            backgroundColor: '#173F35',
            contents: [
              { type: 'text', text: 'OMG! ON MY GELATO', size: 'xxs', weight: 'bold', color: '#C9A227', wrap: false },
              { type: 'text', text: '線上訂單', size: 'xs', color: '#BFD3C9', margin: 'md', wrap: false },
              { type: 'text', text: title, size: 'xl', weight: 'bold', color: '#FFFFFF', wrap: true, margin: 'xs' },
            ],
          },
          {
            type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'none',
            contents: [
              {
                type: 'box', layout: 'horizontal', alignItems: 'center', contents: [
                  {
                    type: 'box', layout: 'vertical', flex: 0, paddingAll: '6px',
                    backgroundColor: '#F7ECDF', cornerRadius: '999px',
                    contents: [{ type: 'text', text: '● 訂單已送出', size: 'xs', weight: 'bold', color: '#8F4F27', wrap: false }],
                  },
                  {
                    type: 'box', layout: 'vertical', flex: 1, contents: [
                      { type: 'text', text: '取餐號', size: 'xxs', color: '#8A7F73', align: 'end', wrap: false },
                      { type: 'text', text: pickupNo, size: 'xl', weight: 'bold', color: '#B36A3C', align: 'end', wrap: false },
                    ],
                  },
                ],
              },
              ...(detailLines.length
                ? [{ type: 'text', text: detailLines.join('\n'), size: 'sm', color: '#4A4238', wrap: true, margin: 'md', lineSpacing: '4px' }]
                : []),
              ...(itemRows.length
                ? [{
                    type: 'box', layout: 'vertical', margin: 'lg', paddingAll: '12px',
                    backgroundColor: '#FFFFFF', cornerRadius: '12px',
                    contents: [
                      { type: 'text', text: '訂單內容', size: 'xxs', weight: 'bold', color: '#8A7F73', wrap: false },
                      ...itemRows,
                      { type: 'separator', margin: 'md', color: '#ECE5DC' },
                      {
                        type: 'box', layout: 'horizontal', margin: 'md', contents: [
                          { type: 'text', text: '合計', size: 'sm', color: '#8A7F73', flex: 1 },
                          { type: 'text', text: `$${total.toFixed(0)}`, size: 'md', weight: 'bold', color: '#181512', align: 'end', flex: 1 },
                        ],
                      },
                    ],
                  }]
                : []),
              { type: 'text', text: `訂單編號 ${orderNo}`, size: 'xxs', color: '#A79B8C', margin: 'lg', wrap: false },
              {
                type: 'text',
                text: '這張卡片是下單當下的狀態，不會自動更新；點下方「查詢訂單狀態」看最新進度。',
                size: 'xxs', color: '#A79B8C', wrap: true, margin: 'sm', lineSpacing: '3px',
              },
            ],
          },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '12px', spacing: 'sm',
        backgroundColor: '#FAF6EF',
        contents: [
          { type: 'button', style: 'primary', height: 'md', color: '#173F35', action: { type: 'message', label: '查詢訂單狀態', text: '訂單狀態' } },
          { type: 'button', style: 'secondary', height: 'md', action: { type: 'message', label: '會員點數', text: '點數' } },
        ],
      },
    },
  };
}
