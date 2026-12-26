#!/bin/bash
# 一键管理对外服务:后端 + Cloudflare 公网隧道
# 用法:
#   ./share.sh start   启动(已在跑的部分自动跳过,不会重复启动)
#   ./share.sh restart 只重启后端(保留隧道,公网网址不变)
#   ./share.sh stop    全部停止
#   ./share.sh status  看状态和当前公网网址
#   ./share.sh url     只打印公网网址
cd "$(dirname "$0")"

PORT=8000
ENTRY="backend/server/run.py"
WEB_LOG=/tmp/agent_web.log
TUNNEL_LOG=/tmp/tunnel.log

get_url() {
  grep -o "https://[a-z0-9-]*\.trycloudflare\.com" "$TUNNEL_LOG" 2>/dev/null | tail -1
}

web_pids() {
  {
    lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null
    pgrep -f "${ENTRY}[[:space:]]+${PORT}(\$|[[:space:]])" 2>/dev/null
  } | sort -u | tr '\n' ' '
}

stop_web() {
  local pids
  pids=$(web_pids)
  if [ -z "${pids// /}" ]; then
    echo "应用服务本来就没在跑"
    return 0
  fi
  kill $pids 2>/dev/null || true
  for _ in $(seq 1 10); do
    sleep 0.5
    pids=$(web_pids)
    [ -z "${pids// /}" ] && break
  done
  if [ -n "${pids// /}" ]; then
    kill -9 $pids 2>/dev/null || true
    sleep 0.5
  fi
  echo "✔ 旧后端已停止 (port $PORT)"
}

start_web() {
  nohup .venv/bin/python "$ENTRY" "$PORT" > "$WEB_LOG" 2>&1 < /dev/null &
  local pid=$!
  for _ in $(seq 1 16); do
    sleep 0.5
    if lsof -tiTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "✔ 应用服务已启动 (PID $pid, port $PORT)"
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "✗ 应用服务启动失败，排查: tail -20 $WEB_LOG"
      return 1
    fi
  done
  echo "✗ 等待 port $PORT 就绪超时，排查: tail -20 $WEB_LOG"
  return 1
}

case "$1" in
  start)
    if [ -n "$(web_pids | tr -d ' ')" ]; then
      echo "✔ 应用服务已在运行 (port $PORT),跳过"
    else
      python3 start.py --install-only || exit 1
      start_web || exit 1
    fi
    if pgrep -f "cloudflared tunnel" > /dev/null; then
      echo "✔ 隧道已在运行,跳过"
    else
      : > "$TUNNEL_LOG"   # 清掉旧内容,保证取到的是本次的网址
      nohup cloudflared tunnel --url http://localhost:"$PORT" > "$TUNNEL_LOG" 2>&1 < /dev/null &
      echo "… 隧道启动中,等 Cloudflare 分配网址"
      for i in $(seq 1 15); do
        sleep 1
        grep -q "trycloudflare.com" "$TUNNEL_LOG" && break
      done
    fi
    URL=$(get_url)
    if [ -n "$URL" ]; then
      echo "🌐 公网地址: $URL"
    else
      echo "✗ 15 秒内没拿到网址,排查: tail -20 $TUNNEL_LOG"
    fi
    ;;
  restart)   # 只重启后端;隧道不动,公网网址保持不变
    python3 start.py --install-only || exit 1
    stop_web
    start_web || exit 1
    URL=$(get_url)
    [ -n "$URL" ] && echo "🌐 公网地址不变: $URL"
    ;;
  stop)
    pkill -f "cloudflared tunnel" && echo "✔ 隧道已停止" || echo "隧道本来就没在跑"
    stop_web
    ;;
  status)
    PIDS=$(web_pids | tr -d ' ')
    [ -n "$PIDS" ] && echo "✔ 应用服务在跑 (port $PORT, PID: $(web_pids))" || echo "✗ 应用服务没在跑"
    pgrep -fl "cloudflared tunnel" > /dev/null && echo "✔ 隧道在跑" || echo "✗ 隧道没在跑"
    URL=$(get_url)
    [ -n "$URL" ] && echo "🌐 公网地址: $URL"
    ;;
  url)
    get_url
    ;;
  *)
    echo "用法: $0 {start|restart|stop|status|url}"
    ;;
esac
