import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { awardProfileCompletionPoints, getLineMember, getProfileRewardPoints } from '@/lib/member-points';
import { firebaseGet, firebasePut } from '@/lib/firebase-server';

export const runtime = 'nodejs';

function clean(value: unknown, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

// 個人資料必填：姓氏＋稱謂（先生/小姐）、手機、生日；Email 選填。填補完成一次性送點（後台可調，預設 20）。
// 姓名欄位 name 存「姓氏＋稱謂」（例：陳先生），POS/訂單顯示沿用；另存 surname/title 供表單還原。
// 舊資料只有全名時，登入同步不改寫 name，客人下次儲存才換成姓氏＋稱謂。
function profileFields(source: Record<string, unknown>) {
  const rawName = clean(source.name, 40);
  const titleMatch = rawName.match(/^(.+?)(先生|小姐)$/);
  const surname = (clean(source.surname, 8).replace(/\s/g, '').replace(/(先生|小姐)$/, '').slice(0, 4)) || (titleMatch ? titleMatch[1].slice(0, 4) : '');
  const title = ['先生', '小姐'].includes(clean(source.title, 4)) ? clean(source.title, 4) : (titleMatch ? titleMatch[2] : '');
  return {
    surname,
    title,
    name: surname && title ? `${surname}${title}` : rawName,
    phone: clean(source.phone, 20).replace(/[\s-]/g, ''),
    birthday: clean(source.birthday, 10),
    email: clean(source.email, 120),
  };
}
function missingFields(f: ReturnType<typeof profileFields>) {
  const missing: string[] = [];
  if (!f.surname) missing.push('姓氏');
  if (!f.title) missing.push('稱謂（先生/小姐）');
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
    const complete = missingFields(fields).length === 0 || (action !== 'save' && Boolean(existing.profileComplete));

    const profile: Record<string, unknown> = {
      ...existing,
      memberNo: clean(existing.memberNo) || `M${createHash('sha256').update(memberKey).digest('hex').slice(0, 8).toUpperCase()}`,
      memberKey,
      memberType,
      lineUserId: userId || existing.lineUserId || null,
      displayName: lineMember?.displayName || clean(body?.displayName) || existing.displayName || null,
      pictureUrl: lineMember?.pictureUrl || clean(body?.pictureUrl, 1000) || existing.pictureUrl || null,
      name: fields.name || null,
      surname: fields.surname || null,
      title: fields.title || null,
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
