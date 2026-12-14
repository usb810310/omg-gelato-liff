// 兌換券成本（店主 2026-12-14 定案）：獨享杯券 100 點、雙重奏券 120 點、
// 獨享杯半價券 50 點、雙重奏半價券 60 點。兌換扣點、餘額保留繼續累積，
// 不封頂、不歸零；舊餘額與已發出券的成本不變。
export const MEMBER_REWARD_OPTIONS = [
  { type: 'exclusive_cup', title: '獨享杯兌換券', pointsCost: 100, description: '獨享杯兌換券' },
  { type: 'duet', title: '雙重奏兌換券', pointsCost: 120, description: '雙重奏兌換券' },
  { type: 'exclusive_cup_half_off', title: '獨享杯半價券', pointsCost: 50, description: '獨享杯半價' },
  { type: 'duet_half_off', title: '雙重奏半價券', pointsCost: 60, description: '雙重奏半價' },
] as const;

export type MemberRewardType = (typeof MEMBER_REWARD_OPTIONS)[number]['type'];

export function isMemberRewardType(value: unknown): value is MemberRewardType {
  return typeof value === 'string'
    && MEMBER_REWARD_OPTIONS.some((reward) => reward.type === value);
}
