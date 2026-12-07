#!/bin/sh
set -e

# 格式转换优先使用常驻 unoserver；未启用或启动失败时转换器会回退到 soffice。
if [ "${ENABLE_UNOSERVER:-0}" = "1" ]; then
  /usr/local/bin/unoserver \
    --interface 127.0.0.1 \
    --port "${UNOSERVER_PORT:-2003}" \
    --conversion-timeout 180 \
    >>/tmp/unoserver.log 2>&1 &
fi

exec "$@"
