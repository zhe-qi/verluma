#!/bin/sh
set -eu
umask 077
cd /
: "${VGW_VOLUME_ID:?缺少卷标识}"
[ "${#VGW_VOLUME_ID}" -ge 16 ] || exit 1

for dir in store iam; do
  mountpoint -q "/$dir" || { echo "未挂载 /$dir" >&2; exit 1; }
done

verify_id() {
  for dir in store iam; do
    [ "$(cat "$dir/.verluma-volume" 2>/dev/null)" = "$dir:$VGW_VOLUME_ID" ] ||
      { echo "存储卷 $dir 缺失或标识不匹配，请先核对卷和备份" >&2; exit 1; }
    [ "$(stat -c '%u:%g:%a' "$dir")" = '10001:10001:700' ] ||
      { echo "存储卷 $dir 属主或权限异常" >&2; exit 1; }
  done
}

# 仅首次部署显式执行 provision。恢复必须指向两个完全空的新卷。
if [ "$1" = provision ] || [ "$1" = restore ]; then
  for dir in store iam; do
    [ -z "$(ls -A "$dir")" ] || { echo "拒绝写入非空卷 $dir" >&2; exit 1; }
  done
  if [ "$1" = restore ]; then
    tar --xattrs --xattrs-include='user.*' --numeric-owner -xpf -
  else
    for dir in store iam; do
      echo "$dir:$VGW_VOLUME_ID" > "$dir/.verluma-volume"
      chmod 700 "$dir"
      chown 10001:10001 "$dir" "$dir/.verluma-volume"
    done
  fi
fi
verify_id
case "$1" in
  backup) exec tar --xattrs --xattrs-include='user.*' --numeric-owner -cpf - store iam ;;
  prepare)
    mkdir -p store/objects store/versions iam/accounts
    for dir in store/objects store/versions iam/accounts; do
      [ ! -L "$dir" ] && [ -w "$dir" ] || exit 1
      probe=$(mktemp "$dir/.check.XXXXXXXX")
      rm "$probe"
    done
    ;;
  check|restore|provision) ;;
  *) exit 2 ;;
esac
# 部分文件系统动态分配 inode，报告为 0，此时不能将其视为还有 100%。
for dir in store iam; do
  for mode in -kP -iP; do
    df "$mode" "$dir" | awk -v mode="$mode" -v action="$1" '
      NR == 2 {
        print mode, $0
        if ($2 == 0) print "无法获取总量，请在宿主检查 " $6 > "/dev/stderr"
        else if ($4 / $2 < 0.1) { print "严重：剩余不足 10%" > "/dev/stderr"; if (action == "check") exit 1 }
        else if ($4 / $2 < 0.2) print "预警：剩余不足 20%" > "/dev/stderr"
      }'
  done
done
