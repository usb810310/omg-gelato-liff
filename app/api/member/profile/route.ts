import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { awardProfileCompletionPoints, getLineMember, getProfileRewardPoints } from '@/lib/member-points';
import { firebaseGet, firebasePut } from '@/lib/firebase-server';

export const runtime = 'nodejs';

function clean(value: unknown, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

// 個人資料必填：姓名、手機、生日；Email 選填。填補完成一次性送點（後台可調，預設 20）。
function profileFields(source: Record<string, unknown>) {
  return {
    name: clean(source.name, 40),
    phone: clean(source.phone, 20).replace(/[\s-]/g, ''),
    birthday: clean(source.birthday, 10),
    email: clean(source.email, 120),
  };
}
function missingFields(f: ReturnType<typeof profileFields>) {
  const missing: string[] = [];
  if (!f.name) missing.push('姓名');
  if (!/^09\d{8}$/.test(f.phone)) missing.push('手機');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.birthday) || Number.isNaN(Date.parse(f.birthday)) || Date.parse(f.birthday) > Date.now()) missing.push('生日');
  return missing;
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const accessToken = clean(body?.accessToken, 8192);
    const existingKey = clean(body?.memberKey, 120);
    const action = clean(body?.action, 20); // ''=登入同步 / 'save'=儲存個人資料
    let userId = '';
    let memberKey = existingKey;
    let memberType: 'line' | 'guest' = 'guest';
    let lineMember: { userId: string; displayName?: string; pictureUrl?: string } | null = null;
    if (accessToken) {
      lineMember = await getLineMember(accessToken);
      userId = lineMember.userId;
      memberKey = `line_${userId.replace(/[^A-Za-z0-9_-]/g, '')}`;
      memberType = 'line';
    }
    if (!memberKey || !/^(line|guest)_[A-Za-z0-9_-]+$/.test(memberKey)) return NextResponse.json({ success: false, error: '會員識別資料無效' }, { status: 400 });
    const existing = await firebaseGet<Record<string, unknown> | null>(`members/${encodeURIComponent(memberKey)}`) || {};
    if (memberType === 'guest' && existing.lineUserId) return NextResponse.json({ success: false, error: '會員識別資料不一致' }, { status: 403 });

    const saved = profileFields(existing);
    const incoming = action === 'save' ? profileFields(body || {}) : saved;
    if (action === 'save') {
      const missing = missingFields(incoming);
      if (missing.length) return NextResponse.json({ success: false, error: `請填寫正確的${missing.join('、')}` }, { status: 400 });
      if (incoming.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(incoming.email)) {
        return NextResponse.json({ success: false, error: 'Email 格式不正確' }, { status: 400 });
      }
    }
    const fields = action === 'save' ? incoming : saved;
    const complete = missingFields(fields).length === 0;

    const profile: Record<string, unknown> = {
      ...existing,
      memberNo: clean(existing.memberNo) || `M${createHash('sha256').update(memberKey).digest('hex').slice(0, 8).toUpperCase()}`,
      memberKey,
      memberType,
      lineUserId: userId || existing.lineUserId || null,
      displayName: lineMember?.displayName || clean(body?.displayName) || existing.displayName || null,
      pictureUrl: lineMember?.pictureUrl || clean(body?.pictureUrl, 1000) || existing.pictureUrl || null,
      name: fields.name || null,
      phone: fields.phone || null,
      birthday: fields.birthday || null,
      email: fields.email || null,
      profileComplete: complete,
      pointsBalance: Number(existing.pointsBalance || 0),
      createdAt: existing.createdAt || Date.now(),
      updatedAt: Date.now(),
    };

    // 填補完成送點：僅 LINE 會員、一次性、冪等帳本防重複領取
    let reward: { points: number; balance: number; alreadyProcessed: boolean } | null = null;
    const rewardPoints = await getProfileRewardPoints();
    if (action === 'save' && complete && memberType === 'line' && userId) {
      reward = await awardProfileCompletionPoints(userId);
      profile.profileRewardClaimedAt = Number(existing.profileRewardClaimedAt || Date.now());
      profile.profileRewardPoints = reward.points;
      profile.pointsBalance = reward.balance;
    }
    await firebasePut(`members/${encodeURIComponent(memberKey)}`, profile);
    return NextResponse.json({
      success: true,
      profile,
      rewardPoints,
      rewardClaimed: Boolean(profile.profileRewardClaimedAt),
      missing: missingFields(fields),
      ...(reward ? { reward } : {}),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : '會員資料更新失敗';
    return NextResponse.json({ success: false, error: message }, { status: /Token|會員/.test(message) ? 401 : 500 });
  }
}
