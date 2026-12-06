#!/bin/zsh
# 打一个干净的开源源码包到 docs/发布/：只收白名单里的文件，不含密钥、日志、本机说明文件。
set -e
cd "$(dirname "$0")/.."
OUT="docs/发布"; mkdir -p "$OUT"
NAME="guolairen-src-$(date +%Y%m%d-%H%M)"
TMP="$(mktemp -d)"; DEST="$TMP/guolairen"; mkdir -p "$DEST"
FILES=(server.js package.json README.md LICENSE .gitignore public data/mock.json data/examples tools/gen-examples.js tools/pack-source.sh tools/make-aiworks-copy.py docs/产品说明计划书.md docs/截图)
for f in $FILES; do [ -e "$f" ] && rsync -a --exclude '.DS_Store' --exclude '*.local' --relative "$f" "$DEST/"; done
# 二次检查：不允许出现疑似密钥或本机路径
if grep -rIEn --exclude=pack-source.sh 'AIza[0-9A-Za-z_-]{20}|sk-[A-Za-z0-9]{20}|/Users/|@gmail' "$DEST"; then echo "发现疑似隐私，已中止"; rm -rf "$TMP"; exit 1; fi
(cd "$TMP" && zip -qr "$OLDPWD/$OUT/$NAME.zip" guolairen)
rm -rf "$TMP"
echo "已生成 $OUT/$NAME.zip"; unzip -l "$OUT/$NAME.zip" | tail -n +1
