#!/bin/sh
set -eu
: "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}"
case "$S3_ACCESS_KEY_ID" in
  *[!A-Za-z0-9_-]*) echo '应用账号格式错误' >&2; exit 1 ;;
esac
[ "$S3_ACCESS_KEY_ID" != "$ADMIN_ACCESS_KEY_ID" ] &&
  [ "$S3_SECRET_ACCESS_KEY" != "$ADMIN_SECRET_ACCESS_KEY" ] ||
  { echo '禁止复用管理账号和密钥' >&2; exit 1; }
users=$(versitygw admin list-users)
role=$(printf '%s\n' "$users" | awk -v account="$S3_ACCESS_KEY_ID" '$1 == account {print $2}')
case "$role" in
  user) echo '应用账号已存在' ;;
  '') versitygw admin create-user --access "$S3_ACCESS_KEY_ID" --secret "$S3_SECRET_ACCESS_KEY" --role user ;;
  *) echo '已有账号权限过高，拒绝使用' >&2; exit 1 ;;
esac
