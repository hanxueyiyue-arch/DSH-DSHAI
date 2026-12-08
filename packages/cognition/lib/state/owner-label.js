// 称呼配置（2026-11-29）：模型提示词与记忆文案里对用户的称呼统一从这里取。
// 默认「用户」（发布版中性）；本机可配成具体称呼。它只影响"记忆与提示词里的称呼"，
// 不改变 DSH 宿主自身的显示名——那是 DSH 的事。
export const DEFAULT_OWNER_LABEL = '用户';

export function normalizeOwnerLabel(value) {
  const text = String(value ?? '').trim().slice(0, 12);
  return text || DEFAULT_OWNER_LABEL;
}
