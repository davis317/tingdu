#!/bin/bash
# launchd 常驻：给私人书库(127.0.0.1:8765)开公网隧道，地址变化时写 pointer.json 并推送，页面据此自动找到书库。
# 主通道 serveo（约 200KB/s）：每条约 12 分钟被断开且地址会变 → 用到 9 分钟就先开好下一条，新旧重叠，换地址不断线。
# 备用 localhost.run（免费版限速，书基本打不开）：只在 serveo 开不出来时顶着，每 60 秒重试切回 serveo。
# cloudflared 快速隧道 429 限流，不用。
cd /Users/dv/workdata/projects/p1 || exit 1
TOKEN=$(cat library-private/.token)
CUR=""; KIND=""; T0=0; CURLOG=""; OLD=""; URL=""; PUSHED=""; NEXT=0; PUSH_AT=0; SEQ=0
log() { echo "$(date '+%m-%d %H:%M:%S') $*"; }
now() { date +%s; }
alive() { [ -n "$1" ] && kill -0 "$1" 2>/dev/null; }
trap 'for p in $CUR $OLD $NEW; do kill $p 2>/dev/null; done; exit 0' TERM INT

url_in() { grep -aoE 'https://[a-z0-9.-]+\.(serveousercontent\.com|(app\.)?lhr\.life)' "$1" | tail -1; }
reachable() { [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$1/$TOKEN/index.json")" = 200 ]; }

publish() {  # $1 = 新地址
  URL="$1"
  printf '{"base":"%s","updated":"%s"}' "$URL" "$(date '+%Y-%m-%dT%H:%M:%S')" > pointer.json
  echo "$URL" > private/tunnel_url.txt
  git commit -q -m "pointer: 隧道地址更新" pointer.json
  PUSH_AT=0; push_now
}
push_now() {  # 推送失败会一直重试（先代理后直连），否则手机拿到的是失效地址
  [ "$PUSHED" = "$URL" ] && return
  [ "$(now)" -lt "$PUSH_AT" ] && return
  if git -c http.proxy=socks5h://127.0.0.1:7897 push -q origin main 2>/dev/null || git -c http.proxy= push -q origin main 2>/dev/null; then
    PUSHED="$URL"; log "pointer -> $URL"
  else PUSH_AT=$(( $(now) + 15 )); log "推送失败，15 秒后重试"; fi
}

open_tunnel() {  # $1 = 主机  $2 = 类型；能访问才算成功
  SEQ=$(( (SEQ + 1) % 3 )); local L="private/tn$SEQ.log" U=""; : > "$L"
  ssh -n -o StrictHostKeyChecking=no -o ConnectTimeout=15 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
      -R 80:127.0.0.1:8765 "$1" > "$L" 2>&1 &
  NEW=$!
  sudo -n renice -n -5 -p "$NEW" >/dev/null 2>&1  # 机器被别的任务占满时，别让隧道进程被饿死
  for _ in $(seq 1 15); do
    sleep 2; alive "$NEW" || break
    U=$(url_in "$L"); [ -n "$U" ] && reachable "$U" && {
      alive "$OLD" && kill "$OLD" 2>/dev/null
      OLD="$CUR"; CUR="$NEW"; NEW=""; KIND="$2"; T0=$(now); CURLOG="$L"; publish "$U"; return 0; }
  done
  kill "$NEW" 2>/dev/null; NEW=""; log "$2 通道没开成"; return 1
}

while true; do
  t=$(now); want=0
  if ! alive "$CUR"; then [ -n "$CUR" ] && log "$KIND 通道断开"; CUR=""; want=1
  elif [ "$KIND" = slow ]; then want=1
  elif [ $(( t - T0 )) -gt 420 ]; then want=1; fi
  if [ $want = 1 ] && { [ -z "$CUR" ] || [ "$t" -ge "$NEXT" ]; }; then
    if ! open_tunnel serveo.net fast; then
      NEXT=$(( $(now) + 60 ))
      alive "$CUR" || open_tunnel nokey@localhost.run slow
    fi
  fi
  if [ "$KIND" = slow ] && alive "$CUR"; then U=$(url_in "$CURLOG"); [ -n "$U" ] && [ "$U" != "$URL" ] && reachable "$U" && publish "$U"; fi
  push_now
  sleep 5
done
