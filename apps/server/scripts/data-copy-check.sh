#!/bin/sh
# 部署脚本的「把数据搬到数据盘」用的一段：在一次性容器里跑（脚本内容由部署脚本从标准输入交给 sh）。
# 把 /from 里的数据原样复制到 /to（保留属主、权限、时间），然后核对文件个数和总字节数。
# 复制失败或者核对不上都 exit 1——调用方据此停下，不动系统盘上的原数据。
# 全部做完会打一行「COPY-OK …」：调用方只认这一行，没看到就按失败处理。
set -e

# 文件个数 + 总字节数（各占一行）
count() {
  (cd "$1" && find . -type f | wc -l && find . -type f -exec stat -c %s {} + | awk '{ s += $1 } END { print s + 0 }')
}

[ -d /from ] || { echo "找不到 /from" >&2; exit 1; }
[ -d /to ] || { echo "找不到 /to" >&2; exit 1; }

count /from > /tmp/before
# 调用方只在原位置有东西时才搬：这里要是连一个条目都没有，说明 /from 其实没挂上，不能当「两边都是空的」蒙混过去
#（只有空目录、没有文件的是正常的，比如视频库还没传过东西）
[ -n "$(ls -A /from 2>/dev/null)" ] || { echo "原位置是空的（数据卷没挂上？）" >&2; exit 1; }
# 新位置事先应该是空的：不是空的说明重复搬或者挂错了，停下，别把两份数据搅在一起
[ -z "$(ls -A /to 2>/dev/null)" ] || { echo "新位置不是空的，不搬（免得两份数据混在一起）" >&2; exit 1; }

cp -a /from/. /to/
count /to > /tmp/after

if ! cmp -s /tmp/before /tmp/after; then
  echo "核对不上：" >&2
  echo "  原位置：$(tr '\n' ' ' < /tmp/before)" >&2
  echo "  新位置：$(tr '\n' ' ' < /tmp/after)" >&2
  exit 1
fi
echo "COPY-OK $(tr '\n' ' ' < /tmp/before)"
