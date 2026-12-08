// 工具改名兼容：旧工具名在读取时归一到新名，重复条目合并次数。
import { canonicalToolName, TOOL_ALIASES } from '../packages/cognition/lib/capability/tool-aliases.js';
import { normalizeSkills } from '../packages/cognition/lib/capability/skills.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};

const now = Date.parse('2026-12-09T00:00:00Z');
check('旧总线名映射', canonicalToolName('bilibili.watch') === 'bili.watch' && canonicalToolName('bilibili.video') === 'bili.audience');
check('旧宿主名映射', canonicalToolName('dshai_watch') === 'bili_watch' && canonicalToolName('dshai_read_video') === 'bili_audience');
check('新名保持不变', canonicalToolName('bili.watch') === 'bili.watch');
check('未知名原样返回', canonicalToolName('diary.write') === 'diary.write');
check('别名表覆盖 subtitles', TOOL_ALIASES['bilibili.subtitles'] === 'bili.watch');

const skills = normalizeSkills({
  items: [
    { tool: 'bilibili.watch', count: 3, firstAt: now - 1000, lastAt: now - 500, purpose: '旧看视频' },
    { tool: 'bili.watch', count: 2, firstAt: now - 2000, lastAt: now - 200, purpose: '新看视频' },
    { tool: 'bilibili.subtitles', count: 1, firstAt: now - 3000, lastAt: now - 3000 }
  ]
}, { now });
const watch = skills.items.find(row => row.tool === 'bili.watch');
check('旧名与新名合并为一条', skills.items.filter(row => row.tool === 'bili.watch').length === 1, JSON.stringify(skills.items));
check('次数累加', watch?.count === 6, JSON.stringify(watch));
check('保留更早起点与更晚使用', watch?.firstAt === now - 3000 && watch?.lastAt === now - 200, JSON.stringify(watch));
check('不残留旧名', !skills.items.some(row => row.tool.startsWith('bilibili.')), JSON.stringify(skills.items));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
