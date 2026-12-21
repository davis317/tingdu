#!/bin/bash
# launchd 常驻：给私人书库(127.0.0.1:8765)开公网隧道，地址变化时写 pointer.json 并推送，页面据此自动找到书库。
# 用 localhost.run（ssh，免账号；域名会定期轮换→本脚本持续盯日志更新 pointer）。
# 旧方案 cloudflared 快速隧道 2026-11-30 被 429 限流且 launchd 反复重试会更糟，已弃用。
cd /Users/heyangyu/.hermes/projects/tingdu || exit 1
TOKEN=$(cat library-private/.token)
publish() {  # $1 = 新地址
  local URL="$1"
  [ "$(cat private/tunnel_url.txt 2>/dev/null)" = "$URL" ] && return
  curl -s -m 15 -o /dev/null -w "%{http_code}" "$URL/$TOKEN/index.json" | grep -q 200 || { echo "$(date) 新地址暂不通 $URL"; return; }
  echo "$URL" > private/tunnel_url.txt
  printf '{"base":"%s","updated":"%s"}' "$URL" "$(date '+%Y-%m-%dT%H:%M:%S')" > pointer.json
  git add pointer.json && git commit -q -m "pointer: 隧道地址更新" && git -c http.proxy=socks5h://127.0.0.1:7897 push -q origin main && echo "$(date) pointer -> $URL" || echo "$(date) pointer push failed"
}
SSH=""
trap '[ -n "$SSH" ] && kill $SSH 2>/dev/null; exit 0' TERM INT
while true; do
  LOG=private/lhr.log; : > "$LOG"
  # 2026-12-21 改用 serveo：localhost.run 免费版被限速到约 0.5KB/s（书打不开），serveo 实测约 200KB/s；serveo 连不上时轮流用 localhost.run 兜底
  if [ "${N:-0}" -lt 3 ]; then
    ssh -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
        -R 80:127.0.0.1:8765 serveo.net > "$LOG" 2>&1 &
  else
    ssh -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
        -R 80:127.0.0.1:8765 nokey@localhost.run > "$LOG" 2>&1 &
    N=0
  fi
  SSH=$!; T0=$(date +%s)
  while kill -0 $SSH 2>/dev/null; do
    URL=$(grep -aoE 'https://[a-z0-9.-]+\.(serveousercontent\.com|(app\.)?lhr\.life)' "$LOG" | tail -1)
    [ -z "$URL" ] && [ $(( $(date +%s) - T0 )) -gt 90 ] && { kill $SSH 2>/dev/null; break; }
    [ -n "$URL" ] && publish "$URL"
    sleep 20
  done
  N=$(( ${N:-0} + 1 ))
  echo "$(date) 隧道断开，30 秒后重连"
  sleep 30
done
