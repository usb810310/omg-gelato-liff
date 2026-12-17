import { createHash, randomUUID } from 'node:crypto';
import { adminDatabaseRef } from '@/lib/firebase-admin';

export async function firebaseGet<T>(path: string) {
  return await adminDatabaseRef(path).get().then(snapshot => snapshot.val() as T);
}

export async function firebasePost<T>(path: string, value: unknown) {
  const result = await adminDatabaseRef(path).push(value);
  return { name: result.key } as T;
}

export async function firebasePut<T>(path: string, value: unknown) {
  await adminDatabaseRef(path).set(value);
  return value as T;
}

export async function firebasePatch<T>(path: string, value: unknown) {
  await adminDatabaseRef(path).update(value as Record<string, unknown>);
  return value as T;
}

export async function reservePickupCode(dateKey: string) {
  const parent = adminDatabaseRef(`dailyPickupCodes/${dateKey}`);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const code = String(Math.floor(100 + Math.random() * 900));
    const candidate = parent.child(code);
    // 已被佔用就 abort（回傳 undefined）：回傳既有值時 transaction 仍算 committed，
    // 舊寫法因此永遠判定搶到、撞號不重抽。abort 後 committed=false，迴圈重抽新號。
    const result = await candidate.transaction(current => current ? undefined : {
      createdAt: new Date().toISOString(),
      reservationId: randomUUID(),
    });
    if (result.committed) return code;
  }
  throw new Error('今日可用取餐號碼不足');
}

export async function firebaseDelete(path: string) {
  await adminDatabaseRef(path).remove();
}

// 冪等鍵佔位：只有第一個請求 committed，其餘 abort 並拿到既有值（processing/completed）。
export async function firebaseClaim<T>(path: string, value: T) {
  const result = await adminDatabaseRef(path).transaction(current => current ? undefined : value);
  return { committed: result.committed, value: result.snapshot.val() as T };
}

// 固定視窗限流：同一 key 在 windowMs 內最多 limit 次，超過回 false。
// key 只存雜湊不存原始 IP。transaction 內判定+遞增原子完成，並發也擋得住。
export async function firebaseRateLimit(rawKey: string, limit: number, windowMs: number) {
  const key = createHash('sha256').update(rawKey).digest('hex').slice(0, 32);
  const now = Date.now();
  const result = await adminDatabaseRef(`orderRateLimit/${key}`).transaction(current => {
    const row = current && typeof current === 'object' ? current as { count?: number; windowStart?: number } : null;
    if (!row || !row.windowStart || now - row.windowStart >= windowMs) {
      return { count: 1, windowStart: now };
    }
    if ((row.count || 0) >= limit) return undefined; // 超限 abort
    return { count: (row.count || 0) + 1, windowStart: row.windowStart };
  });
  return result.committed;
}
