// 用真实接口预生成首页示例：node tools/gen-examples.js [服务地址]
// 需要服务已在真实模式运行（放好 zhihu-secret.local）。结果写入 data/examples/NN.json，部署后首页可秒开、不耗额度。
'use strict';
const fs = require('fs');
const path = require('path');
const BASE = process.argv[2] || 'http://localhost:3000';
const QUESTIONS = [
  '毕业去大厂还是考公？',
  '要不要辞职去读研？',
  '留在一线城市还是回老家？',
  '出国读研去英国还是香港？',
  '30岁转行做程序员还来得及吗？',
  '要不要为了对象换城市？',
];
const ONLY = process.env.ONLY ? process.env.ONLY.split(',').map(Number) : null; // 例：ONLY=1,3 只生成第 1、3 个
(async () => {
  const dir = path.join(__dirname, '..', 'data', 'examples');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < QUESTIONS.length; i++) {
    const q = QUESTIONS[i];
    if (ONLY && !ONLY.includes(i + 1)) continue;
    const file = path.join(dir, String(i + 1).padStart(2, '0') + '.json');
    if (fs.existsSync(file) && !process.env.FORCE) { console.log('跳过（已存在）', q); continue; }
    if (i) await new Promise((r) => setTimeout(r, 5000)); // 开放平台有频率限制，示例之间留间隔
    process.stdout.write(`生成：${q} … `);
    const res = await fetch(BASE + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: q }) });
    const lines = (await res.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    const done = lines.find((l) => l.stage === 'done');
    const err = lines.find((l) => l.stage === 'error');
    if (!done || done.data.mock) { console.log('失败', err ? err.error : (done ? '仍是演示模式' : '无结果')); continue; }
    fs.writeFileSync(file, JSON.stringify(done.data, null, 2));
    console.log(`完成（${done.data.stats.answers} 条来源）`);
  }
})();
