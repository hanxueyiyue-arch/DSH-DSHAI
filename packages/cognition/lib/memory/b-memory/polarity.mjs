// polarity.mjs — 这句话在断言什么：发生过 / 否认 / 计划 / 提问
//
// 借自 cognition 的两处（不重写）：
//   · write.js:70  `NEGATION` 与 `hasNegation`：否定翻转 → 判"矛盾"
//   · encode.js    `PLAN_CUES` / `COMMITMENT_CUES` / `PAST_CUES`：这句是在计划还是已经做完
//
// 为什么必须有这一层：相似度只能找到"出处"，不能判断出处**支不支持**她的说法。
// 库里放着「我从来没去过冰岛」，问「我去过冰岛吗」，相似度会把它当成证据。

/** 弱否定（出现在句子里不代表整句是否认） */
export const NEGATION = /不|没|别|未|无|禁止|不要|无需|不用|拒绝/;
/** 强否认：整句是在否认一件事发生过 */
export const STRONG_DENY = /从来没|从没|从未|从没有|压根没|根本没|一次也没|没有过|并不存在|并不曾|不曾/;
export const PLAN_CUES = /打算|准备|计划|想去|要去|会去|下次想|约好要|想试/;
export const PROMISE_CUES = /答应|说好|约好|承诺|保证|一定去|一定会/;
export const PAST_CUES = /已经|刚去|刚做|昨天|前天|去过|吃过|看过|做完了/;

/** 极性：assert（断言发生）| deny（否认）| plan（计划/承诺）| question（提问） */
export function polarityOf(text = '') {
  const s = String(text ?? '');
  if (STRONG_DENY.test(s)) return 'deny';
  if (/[？?]\s*$/.test(s) && !PAST_CUES.test(s)) return 'question';
  if (PLAN_CUES.test(s) || PROMISE_CUES.test(s)) return 'plan';
  return 'assert';
}

export function hasNegation(text = '') {
  return NEGATION.test(String(text ?? ''));
}

/**
 * 一条出处能不能支撑一个主张。
 * @returns {'supports'|'denies'|'mentions'|'irrelevant'}
 *   supports  ：出处本身断言"发生了"
 *   denies    ：出处否认这件事（能支撑"没发生"，不能支撑"发生过"）
 *   mentions  ：只是提到（计划、提问）——能找出处，不能当事实
 */
export function supportOf(claimPolarity, sourceText) {
  const p = polarityOf(sourceText);
  if (claimPolarity === 'deny') {
    return p === 'deny' ? 'supports' : (p === 'assert' ? 'denies' : 'mentions');
  }
  if (p === 'assert') return 'supports';
  if (p === 'deny') return 'denies';
  return 'mentions';
}
