export type DayHours = { open?: boolean; start?: string; end?: string };
export type SpecialDayHours = {
  open: boolean;
  start?: string;
  end?: string;
  reason?: string;
  sourceAnnouncementId?: string;
  updatedAt?: number;
};
// POS 寫陣列 [{date, mode:'closed'|'custom', start, end, reason}]，
// 舊系統／公告同步寫物件 {'YYYY-MM-DD': {open, start, end, reason}}，
// RTDB 也可能把陣列存成數字 key 物件；讀取端一律正規化後再判讀。
export type SpecialDateEntry = {
  date?: string;
  mode?: 'closed' | 'custom' | string;
  open?: boolean;
  start?: string;
  end?: string;
  reason?: string;
  sourceAnnouncementId?: string;
  updatedAt?: number;
};
export type BusinessHours = Partial<Record<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun', DayHours>> & {
  shopMode?: 'auto' | 'open' | 'closed' | 'off';
  shopClosed?: boolean;
  hoursAnnouncement?: string;
  specialDates?: Record<string, SpecialDayHours | SpecialDateEntry> | SpecialDateEntry[];
};

export function specialDayFor(hours: BusinessHours | null | undefined, dateKey: string): SpecialDayHours | undefined {
  const raw = hours?.specialDates;
  if (!raw || typeof raw !== 'object') return undefined;
  let entry: SpecialDateEntry | undefined;
  if (Array.isArray(raw)) {
    entry = raw.find((item) => item && typeof item === 'object' && item.date === dateKey);
  } else if (raw[dateKey] && typeof raw[dateKey] === 'object') {
    entry = raw[dateKey] as SpecialDateEntry;
  } else {
    // RTDB 陣列可能變成 {'0': {date: ...}} 數字 key 物件。
    entry = Object.values(raw).find(
      (item): item is SpecialDateEntry => Boolean(item) && typeof item === 'object' && (item as SpecialDateEntry).date === dateKey,
    );
  }
  if (!entry) return undefined;
  const open = typeof entry.open === 'boolean' ? entry.open : entry.mode !== 'closed';
  return {
    open,
    ...(entry.start ? { start: entry.start } : {}),
    ...(entry.end ? { end: entry.end } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.sourceAnnouncementId ? { sourceAnnouncementId: entry.sourceAnnouncementId } : {}),
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
  };
}

// 統一文案表（2026-12-17）：LIFF、LINE 關鍵字「營業時間」、POS 燈號
// 共用同一組 label（標題）/ detail（說明一行）/ ctaLabel（主按鈕），
// 不再各寫各的。原則：字面屬實、時間只出現一次、店休事由只出現一次、
// 還沒開店不寫「供應中／休息中」含糊帶過。
// kind 供各介面切換按鈕與標籤；label/detail/ctaLabel 是表上的客人文案。
export type ShopStatusKind =
  | 'open' // 營業中
  | 'before-open' // 今日 HH:MM 開始營業，可預訂今日取餐
  | 'after-close' // 今日已打烊（明日口味當天現做公布，不能預訂明日）
  | 'regular-closed' // 今日公休（固定公休）
  | 'special-closed' // 今日臨時店休（＋事由）
  | 'paused' // 暫停接單中（＋事由）
  | 'unknown'; // 查不到營業設定（webhook 無「載入中」狀態，以此代替）

export type ShopStatus = {
  isOpen: boolean;
  canOrder: boolean;
  canOrderToday: boolean;
  canOrderTomorrow: boolean;
  yesterdayWasBusinessDay: boolean;
  todayIsBusinessDay: boolean;
  tomorrowIsBusinessDay: boolean;
  label: string;
  detail: string;
  kind: ShopStatusKind;
  ctaLabel: string;
  todayIsSpecialClosed?: boolean;
  tomorrowIsSpecialClosed?: boolean;
};

const DEFAULT_HOURS = { open: true, start: '13:00', end: '20:00' };
const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type DayKey = (typeof DAY_KEYS)[number];

function toMinutes(time: string) {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

function taipeiParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';
  return {
    dayKey: get('weekday').toLowerCase().slice(0, 3) as DayKey,
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

function addCalendarDays(dateKey: string, days: number) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days, 12));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function dayKeyForDate(dateKey: string): DayKey {
  const date = new Date(`${dateKey}T12:00:00+08:00`);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', weekday: 'short' }).format(date).toLowerCase().slice(0, 3);
  return DAY_KEYS.includes(weekday as DayKey) ? (weekday as DayKey) : 'mon';
}

function dayHours(hours: BusinessHours, dateKey: string) {
  const key = dayKeyForDate(dateKey);
  const weekly = { ...DEFAULT_HOURS, ...(hours[key] || {}) };
  const special = specialDayFor(hours, dateKey);
  return special ? { ...weekly, ...special, isSpecial: true } : { ...weekly, isSpecial: false };
}

// 公告店休解析（與 public/business-hours-rules.js 同規則）：公告沒有日期
// 欄位，日期寫在文字裡。口味／營業頁一直有算公告店休，首頁與後端以前
// 沒算，才會出現兩頁「今日臨時店休」、首頁「暫停接單中」的不一致。
// 統一在這裡解析，三處與關鍵字、建單驗證共用同一份判定。
export type Announcement = {
  title?: string;
  content?: string;
  timestamp?: number;
  active?: boolean;
};
const CLOSURE_WORDS = /店休|公休|休息|休假|不營業|歇業|停止營業|暫停營業/;
const CLOSURE_CONTEXT = /有事|因事|臨時|店休|公休|休息|休假|不營業|歇業|停止營業|暫停營業/;
const NEGATION_WORDS = /取消|撤銷|不店休|不是店休|非店休|恢復營業|恢復正常|照常營業|正常營業|如常營業/;

function parseAnnouncementDates(text: string, now: Date): string[] {
  const nowParts = taipeiParts(now);
  const todayKey = nowParts.dateKey;
  const dateRegex = /(^|[^\d])(?:(20\d{2})\s*[/.年-]\s*(\d{1,2})\s*[/.月-]\s*(\d{1,2})\s*日?|([0-9]{1,2})\s*月\s*([0-9]{1,2})\s*日?|([0-9]{1,2})\s*[/.]\s*([0-9]{1,2})|([0-9]{1,2})\s*-\s*([0-9]{1,2}))/g;
  const tokens: Array<{ key: string; start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = dateRegex.exec(text))) {
    let year: number | null = null; let month: number; let day: number;
    if (match[2]) { year = Number(match[2]); month = Number(match[3]); day = Number(match[4]); }
    else if (match[5]) { month = Number(match[5]); day = Number(match[6]); }
    else if (match[7]) { month = Number(match[7]); day = Number(match[8]); }
    else { month = Number(match[9]); day = Number(match[10]); }
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    let actualYear = year == null ? Number(todayKey.slice(0, 4)) : year;
    const pad = (v: number) => String(v).padStart(2, '0');
    let key = `${actualYear}-${pad(month)}-${pad(day)}`;
    if (year == null && key < todayKey && Number(todayKey.slice(5, 7)) - month >= 6) {
      actualYear += 1;
      key = `${actualYear}-${pad(month)}-${pad(day)}`;
    }
    const check = new Date(Date.UTC(actualYear, month - 1, day, 12));
    if (check.getUTCFullYear() !== actualYear || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) continue;
    if (key < addCalendarDays(todayKey, -1)) continue; // 保留昨日供店休隔天判定
    if (!tokens.some((t) => t.key === key)) tokens.push({ key, start: match.index + match[1].length, end: dateRegex.lastIndex });
  }
  if (tokens.length === 2) {
    const between = text.slice(tokens[0].end, tokens[1].start);
    if (/^\s*(?:至|到|~|～|–|—|-)+\s*$/.test(between)) {
      const gap = Math.round((Date.parse(`${tokens[1].key}T12:00:00+08:00`) - Date.parse(`${tokens[0].key}T12:00:00+08:00`)) / 86400000);
      if (gap >= 0 && gap <= 30) {
        const range: string[] = [];
        for (let offset = 0; offset <= gap; offset += 1) range.push(addCalendarDays(tokens[0].key, offset));
        return range;
      }
    }
  }
  return tokens.map((t) => t.key);
}

export function findClosureAnnouncement(
  announcements: Announcement[] | Record<string, Announcement> | null | undefined,
  dateKey: string,
  now = new Date(),
): Announcement | null {
  const items = Array.isArray(announcements) ? announcements : Object.values(announcements || {});
  const candidates = items.filter((item) => {
    if (!item || typeof item !== 'object' || item.active === false) return false;
    const text = `${item.title || ''} ${item.content || ''}`.replace(/\s+/g, ' ').trim();
    if (!text || NEGATION_WORDS.test(text)) return false;
    if (!CLOSURE_WORDS.test(text) || !CLOSURE_CONTEXT.test(text)) return false;
    return parseAnnouncementDates(text, now).includes(dateKey);
  });
  candidates.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
  return candidates[0] || null;
}

// 店主 2026-12-18 拍板預訂邏輯：
// - 昨天有營業，今天開店前才可預訂今日（隔夜冰淇淋繼續賣）；
//   昨天店休/公休，今天冰淇淋當天製作，開店前不可預訂、開店後可訂今日。
// - 今天有營業且今日批次已存在（營業中/已打烊，或開店前但昨天有營業）
//   才可預訂明天；今天店休/公休不可預訂明天，明天店休/公休也不可訂。
export const TOMORROW_FRESH_NOTE = '明日口味當天現做、當天公布';
export const TODAY_MAKING_NOTE = '今日口味製作中，開店後開放訂購';

export type PickupSlotValidation = { ok: true } | { ok: false; error: string };

function isBusinessDay(hours: BusinessHours, dateKey: string, now: Date, announcements?: Announcement[] | Record<string, Announcement> | null) {
  const schedule = dayHours(hours, dateKey);
  if ((schedule.isSpecial && schedule.open === false) || findClosureAnnouncement(announcements, dateKey, now)) return false;
  return Boolean(schedule.open);
}

export function getPreorderEligibility(hours: BusinessHours | null, now = new Date(), announcements?: Announcement[] | Record<string, Announcement> | null) {
  if (!hours) return { canOrderToday: false, canOrderTomorrow: false, yesterdayWasBusinessDay: false, todayIsBusinessDay: false, tomorrowIsBusinessDay: false };
  const parts = taipeiParts(now);
  const yesterdayKey = addCalendarDays(parts.dateKey, -1);
  const tomorrowKey = addCalendarDays(parts.dateKey, 1);
  const mode = hours.shopMode || (hours.shopClosed ? 'off' : 'auto');
  const today = dayHours(hours, parts.dateKey);
  const forcedOpenToday = mode === 'open' && !today.isSpecial && !findClosureAnnouncement(announcements, parts.dateKey, now);
  const yesterdayWasBusinessDay = isBusinessDay(hours, yesterdayKey, now, announcements);
  const todayIsBusinessDay = isBusinessDay(hours, parts.dateKey, now, announcements) || forcedOpenToday;
  const tomorrowIsBusinessDay = isBusinessDay(hours, tomorrowKey, now, announcements);
  const start0 = toMinutes(today.start || DEFAULT_HOURS.start);
  const end0 = toMinutes(today.end || DEFAULT_HOURS.end);
  const paused = mode === 'off' || (mode === 'closed' && parts.minutes < end0);
  const start = toMinutes(today.start || DEFAULT_HOURS.start);
  const end = toMinutes(today.end || DEFAULT_HOURS.end);
  const canOrderToday = Boolean(todayIsBusinessDay && !paused && parts.minutes < end && (parts.minutes >= start || yesterdayWasBusinessDay || mode === 'open'));
  const canOrderTomorrow = Boolean(todayIsBusinessDay && tomorrowIsBusinessDay && !paused && (parts.minutes >= start || yesterdayWasBusinessDay || mode === 'open'));
  return { canOrderToday, canOrderTomorrow, yesterdayWasBusinessDay, todayIsBusinessDay, tomorrowIsBusinessDay };
}

export function validatePickupSlot(hours: BusinessHours | null, dateKey: string, pickupTime: string, now = new Date(), announcements?: Announcement[] | Record<string, Announcement> | null): PickupSlotValidation {
  if (!hours || typeof hours !== 'object' || !DAY_KEYS.some((key) => hours[key] && typeof hours[key] === 'object')) {
    return { ok: false, error: '目前無法確認店家營業設定，暫停線上點餐。' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return { ok: false, error: '取餐日期格式無效，請重新選擇時段。' };
  const requestedDate = new Date(`${dateKey}T12:00:00+08:00`);
  if (Number.isNaN(requestedDate.getTime()) || taipeiParts(requestedDate).dateKey !== dateKey) {
    return { ok: false, error: '取餐日期無效，請重新選擇時段。' };
  }
  const nowParts = taipeiParts(now);
  const tomorrowKey = addCalendarDays(nowParts.dateKey, 1);
  const isToday = dateKey === nowParts.dateKey;
  const isTomorrow = dateKey === tomorrowKey;
  if (!isToday && !isTomorrow) return { ok: false, error: '目前只能訂今日或明日取餐，請重新選擇時段。' };
  const mode = hours.shopMode || (hours.shopClosed ? 'off' : 'auto');
  const schedule = dayHours(hours, dateKey);
  const eligibility = getPreorderEligibility(hours, now, announcements);
  const todayScheduleForPause = dayHours(hours, nowParts.dateKey);
  if (mode === 'off' || (mode === 'closed' && nowParts.minutes < toMinutes(todayScheduleForPause.end || DEFAULT_HOURS.end))) return { ok: false, error: '店家目前暫停接單，無法線上訂購。' };
  if (isToday) {
    if ((schedule.isSpecial && schedule.open === false) || findClosureAnnouncement(announcements, dateKey, now)) return { ok: false, error: '今日臨時店休，無法線上訂購。' };
    const forcedOpenToday = mode === 'open' && !schedule.isSpecial;
    if (!schedule.open && !forcedOpenToday) return { ok: false, error: '今日公休，無法線上訂購。' };
    if (!eligibility.canOrderToday) {
      const start = toMinutes(schedule.start || DEFAULT_HOURS.start);
      if (nowParts.minutes < start && !eligibility.yesterdayWasBusinessDay) return { ok: false, error: `${TODAY_MAKING_NOTE}。` };
      return { ok: false, error: '今日已打烊，無法訂今日取餐。' };
    }
  } else {
    if (!eligibility.todayIsBusinessDay) return { ok: false, error: `${TOMORROW_FRESH_NOTE}，今天店休不能預訂明天。` };
    if ((schedule.isSpecial && schedule.open === false) || findClosureAnnouncement(announcements, dateKey, now)) return { ok: false, error: '明日臨時店休，無法預訂明日取餐。' };
    if (!schedule.open) return { ok: false, error: '明日公休，無法預訂明日取餐。' };
    if (!eligibility.canOrderTomorrow) return { ok: false, error: `${TODAY_MAKING_NOTE}，開店後才能預訂。` };
  }
  const start = toMinutes(schedule.start || DEFAULT_HOURS.start);
  const end = toMinutes(schedule.end || DEFAULT_HOURS.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return { ok: false, error: '店家營業時段設定無效，暫時無法受理。' };
  if (pickupTime === 'immediate') {
    if (!isToday) return { ok: false, error: '立即取餐只適用今天，請重新選擇時段。' };
    if (nowParts.minutes < start || nowParts.minutes >= end) return { ok: false, error: '目前不在可立即取餐時段，請選擇其他時段。' };
    return { ok: true };
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(pickupTime);
  if (!match) return { ok: false, error: '取餐時間格式無效，請重新選擇時段。' };
  const hour = Number(match[1]); const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return { ok: false, error: '取餐時間格式無效，請重新選擇時段。' };
  const slotMinutes = hour * 60 + minute;
  if (slotMinutes < start || slotMinutes > end || (slotMinutes - start) % 30 !== 0) return { ok: false, error: '所選取餐時段不在店家營業時間內，請重新選擇。' };
  if (isToday && slotMinutes <= nowParts.minutes) return { ok: false, error: '所選取餐時段已過，請重新選擇。' };
  return { ok: true };
}

function isOpenNow(schedule: ReturnType<typeof dayHours>, minutes: number) {
  return Boolean(schedule.open && minutes >= toMinutes(schedule.start || DEFAULT_HOURS.start) && minutes < toMinutes(schedule.end || DEFAULT_HOURS.end));
}

// 週排程描述店面通常營業時間；specialDates 對指定台灣日期覆蓋週排程。
// shopMode 僅控制線上接單，不代表實體店面開／關：
//   'closed' = 今日暫停接單（明日照常），'off' = 線上點餐全暫停。
// 暫停接單的事由目前只有 specialDates 的 reason 可帶（hoursAnnouncement
// 是未使用的舊欄位，不拿來顯示以免掛到過期文案）；沒有事由就不編造，
// 改顯示今日營業時間。
// isOpen / canOrder 的判定與舊版完全相同，只換 label/detail 文案並
// 新增 kind/ctaLabel，既有 page.tsx 用法（shop.isOpen）不受影響。

function formatTime(time: string | undefined, fallback: string) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim());
  if (!match) return fallback;
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

const WEEKDAY_LABEL: Record<DayKey, string> = {
  mon: '一', tue: '二', wed: '三', thu: '四', fri: '五', sat: '六', sun: '日',
};

// 下次營業日：從明天起往後找第一個有開的日子（週排程＋特殊日期）。
// 找不到（例如整月店休）回 null，文案改寫「尚未公布」，不編造時間。
function nextOpening(hours: BusinessHours, todayKey: string) {
  for (let offset = 1; offset <= 30; offset += 1) {
    const dateKey = addCalendarDays(todayKey, offset);
    const schedule = dayHours(hours, dateKey);
    if (schedule.open) return { dateKey, offset, schedule };
  }
  return null;
}

function nextOpeningDetail(hours: BusinessHours, todayKey: string) {
  const next = nextOpening(hours, todayKey);
  if (!next) return '下次營業時間尚未公布';
  const [, month, day] = next.dateKey.split('-').map(Number);
  const start = formatTime(next.schedule.start, DEFAULT_HOURS.start);
  const end = formatTime(next.schedule.end, DEFAULT_HOURS.end);
  return `下次營業：${month}月${day}日（${WEEKDAY_LABEL[dayKeyForDate(next.dateKey)]}）${start}–${end}`;
}

export function getShopStatus(hours: BusinessHours | null, now = new Date(), announcements?: Announcement[] | Record<string, Announcement> | null): ShopStatus {
  if (!hours) {
    return {
      isOpen: false, canOrder: false, canOrderToday: false, canOrderTomorrow: false, yesterdayWasBusinessDay: false, todayIsBusinessDay: false, tomorrowIsBusinessDay: false, kind: 'unknown',
      label: '營業資訊待同步', detail: '目前無法確認店家最新營業設定。',
      ctaLabel: '查看營業時間',
    };
  }

  const mode = hours.shopMode || (hours.shopClosed ? 'off' : 'auto');
  const todayParts = taipeiParts(now);
  const today = dayHours(hours, todayParts.dateKey);
  const tomorrowKey = addCalendarDays(todayParts.dateKey, 1);
  const tomorrow = dayHours(hours, tomorrowKey);
  const todayNotice = findClosureAnnouncement(announcements, todayParts.dateKey, now);
  const todaySpecialClosed = (today.isSpecial && today.open === false) || Boolean(todayNotice);
  const tomorrowSpecialClosed = tomorrow.isSpecial && tomorrow.open === false;
  const isOpen = !todaySpecialClosed && isOpenNow(today, todayParts.minutes);

  const eligibility = getPreorderEligibility(hours, now, announcements);
  const canOrder = eligibility.canOrderToday || eligibility.canOrderTomorrow;

  const base = {
    isOpen, canOrder, ...eligibility,
    todayIsSpecialClosed: todaySpecialClosed,
    tomorrowIsSpecialClosed: tomorrowSpecialClosed,
  };
  const todayStart = formatTime(today.start, DEFAULT_HOURS.start);
  const todayEnd = formatTime(today.end, DEFAULT_HOURS.end);
  const todayRange = `今日 ${todayStart}–${todayEnd}`;
  // 事由只出現一次：特殊日期填的 reason，trim 後非空才用。
  const reason = (today.isSpecial && typeof today.reason === 'string' && today.reason.trim())
    ? today.reason.trim()
    : String(todayNotice?.content || todayNotice?.title || '').trim();
  // 'open' 強制營業只作用今天、且不覆蓋臨時店休（與 validatePickupSlot 一致）。
  const forcedOpenToday = mode === 'open' && !today.isSpecial;
  const todayScheduleOpen = Boolean(today.open) || forcedOpenToday;
  const startMinutes = toMinutes(today.start || DEFAULT_HOURS.start);
  const endMinutes = toMinutes(today.end || DEFAULT_HOURS.end);

  // 1) 今日臨時店休：標題照表，說明＝事由（有才寫）＋下次營業，時間只出現一次。
  if (todaySpecialClosed) {
    const next = nextOpeningDetail(hours, todayParts.dateKey);
    return {
      ...base, kind: 'special-closed', label: '今日臨時店休',
      detail: `${reason ? `${reason}；` : ''}${next}；${TOMORROW_FRESH_NOTE}`,
      ctaLabel: '查看營業時間',
    };
  }

  // 2) 今日公休（固定公休）：說明給下次營業日期與時間。
  if (!todayScheduleOpen) {
    return {
      ...base, kind: 'regular-closed', label: '今日公休',
      detail: `${nextOpeningDetail(hours, todayParts.dateKey)}；${TOMORROW_FRESH_NOTE}`,
      ctaLabel: '查看下次營業時間',
    };
  }

  // 3) 暫停接單：只有店主手動暫停（off/closed）才顯示；臨時店休已在
  //    上面優先處理，兩者同時存在時三處都顯示臨時店休。
  //    'closed' 只暫停今日，打烊後改走「今日已打烊」。
  //    說明＝事由（有才寫）＋今日營業時間，兩者各出現一次。
  if (mode === 'off' || (mode === 'closed' && todayParts.minutes < endMinutes)) {
    return {
      ...base, kind: 'paused', label: '暫停接單中',
      detail: reason ? `${reason}；${todayRange}` : `目前暫停線上點餐；${todayRange}`,
      ctaLabel: '查看營業時間',
    };
  }

  // 4) 營業中。
  if (todayParts.minutes >= startMinutes && todayParts.minutes < endMinutes) {
    return {
      ...base, kind: 'open', label: '營業中',
      detail: `${todayRange}${eligibility.canOrderTomorrow ? '；可預訂明日取餐' : ''}${reason ? `；${reason}` : ''}`,
      ctaLabel: '去點餐',
    };
  }

  // 5) 尚未營業（今天會開）：標題帶開店時間，說明不重複時間，
  //    明寫可預訂今日取餐，不寫含糊的「休息中」。
  if (todayParts.minutes < startMinutes) {
    return {
      ...base, kind: 'before-open', label: `今日 ${todayStart} 開始營業`,
      detail: eligibility.canOrderToday
        ? (reason ? `可先預訂，開店後取餐；${reason}` : '可先預訂，開店後取餐')
        : TODAY_MAKING_NOTE,
      ctaLabel: eligibility.canOrderToday ? '預訂今日取餐' : '查看營業時間',
    };
  }

  // 6) 今日已打烊：明日口味當天現做公布，不能預訂明日，明說原因。
  if (tomorrow.open && eligibility.canOrderTomorrow) {
    return {
      ...base, kind: 'after-close', label: '今日已打烊',
      detail: `明日 ${formatTime(tomorrow.start, DEFAULT_HOURS.start)} 開始營業，可預訂明日取餐`,
      ctaLabel: '預訂明日取餐',
    };
  }
  if (tomorrow.open) {
    return {
      ...base, kind: 'after-close', label: '今日已打烊',
      detail: `明日 ${formatTime(tomorrow.start, DEFAULT_HOURS.start)} 開始營業；${TOMORROW_FRESH_NOTE}`,
      ctaLabel: '查看營業時間',
    };
  }
  return {
    ...base, kind: 'after-close', label: '今日已打烊',
    detail: nextOpeningDetail(hours, todayParts.dateKey),
    ctaLabel: '查看下次營業時間',
  };
}
