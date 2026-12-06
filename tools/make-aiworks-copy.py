#!/usr/bin/env python3
"""生成知乎 AI Works 部署用的隔离副本 _deploy/guolairen（不改原项目）。
AI Works（CloudBase 云函数）运行时只提供 PORT 等少数变量、文件系统只读，所以副本里：
1. 除 PORT 外的 process.env.X 一律改成 undefined（用户 2026-12-06 授权：在线版不放任何密钥，以“在线展示版”运行）；
2. 去掉写磁盘的调试日志和搜索结果落盘（只保留内存缓存）；
3. 不带开发用脚本 tools/。
"""
import os, re, shutil, subprocess, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEST = os.path.join(ROOT, '_deploy', 'guolairen')
FILES = ['server.js', 'package.json', 'README.md', 'LICENSE', '.gitignore', 'public', 'data/mock.json', 'data/examples', 'docs/产品说明计划书.md']
shutil.rmtree(os.path.join(ROOT, '_deploy'), ignore_errors=True)
for f in FILES:
    src, dst = os.path.join(ROOT, f), os.path.join(DEST, f)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.isdir(src): shutil.copytree(src, dst, ignore=shutil.ignore_patterns('.DS_Store'))
    else: shutil.copy2(src, dst)
p = os.path.join(DEST, 'server.js'); s = open(p, encoding='utf-8').read()
s, n_env = re.subn(r'process\.env\.(?!PORT\b)[A-Z_]+', 'undefined', s)
def rep(old, new):
    global s
    assert s.count(old) == 1, old
    s = s.replace(old, new)
rep("""    const dir = path.join(ROOT, 'logs'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}.txt`), String(text || ''));""",
    """    void tag; void text; // 部署版：云函数文件系统只读，不保存调试日志""")
rep("""  try { const f = materialsFile(key); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); } catch (_) { /* ignore */ }""",
    """  // 部署版：只保留内存缓存，不落盘""")
assert 'writeFileSync' not in s and 'mkdirSync' not in s
open(p, 'w', encoding='utf-8').write(s)
subprocess.run(['npm', 'install', '--no-audit', '--no-fund'], cwd=DEST, check=True, stdout=subprocess.DEVNULL)
print(f'已生成 {DEST}（替换 {n_env} 处环境变量读取）')
