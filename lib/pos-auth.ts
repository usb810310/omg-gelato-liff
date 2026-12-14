import { getFirebaseAdminAuth } from '@/lib/firebase-admin';

export async function requirePosStaff(request: Request) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || token.length > 8192) throw new Error('POS 登入已失效，請重新登入');
  const decoded = await getFirebaseAdminAuth().verifyIdToken(token);
  if (decoded.posStaff === true || decoded.posAdmin === true) return decoded;
  // Google 商家登入沒有 posStaff claim，改認 STAFF_ALLOWED_EMAILS 名單
  // （與 POS server authenticateStaff 同一設定），避免集點 API 擋下已登入商家。
  const allowedEmails = (process.env.STAFF_ALLOWED_EMAILS ?? '')
    .split(',').map((email) => email.trim().toLowerCase()).filter(Boolean);
  const email = typeof decoded.email === 'string' ? decoded.email.toLowerCase() : '';
  if (decoded.email_verified && email && allowedEmails.includes(email)) return decoded;
  throw new Error('目前帳號沒有 POS 操作權限');
}
