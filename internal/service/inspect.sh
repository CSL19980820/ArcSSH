set -eu
if command -v ss >/dev/null 2>&1; then
  sockets=$(ss -H -ltnp) || exit 1
  pids=$(printf '%s\n' "$sockets" | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -un)
  kind=ss
else
  sockets=$(netstat -ltnp) || exit 1
  pids=$(printf '%s\n' "$sockets" | awk '/^tcp/ && $7 ~ /^[0-9]+\// {split($7,a,"/");print a[1]}' | sort -un)
  kind=netstat
fi
printf 'sys\t%s\t%s\t%s\n' "$(getconf CLK_TCK)" "$(cut -d' ' -f1 /proc/uptime)" "$(awk '/^MemTotal:/{print $2}' /proc/meminfo)"
printf '%s\n' "$sockets" | while IFS= read -r row; do printf '%s\t%s\n' "$kind" "$row"; done
enc(){ base64 | tr -d '\r\n'; }
for pid in $pids; do
  p=/proc/$pid
  printf 'proc\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$pid" "$(enc <"$p/cmdline" 2>/dev/null)" "$(readlink "$p/cwd" | enc)" "$(readlink "$p/exe" | enc)" "$(cat "$p/stat" 2>/dev/null | enc)" "$(awk '/^VmRSS:/{print $2}' "$p/status" 2>/dev/null)" "$(ps -p "$pid" -o user= | enc)" "$(cat "$p/comm" 2>/dev/null | enc)"
  if command -v readelf >/dev/null 2>&1 && readelf -SW "$p/exe" 2>/dev/null | grep -Eq '\.go\.buildinfo|\.gopclntab'; then
    printf 'gobin\t%s\n' "$pid"
  fi
done
if command -v docker >/dev/null 2>&1; then
  docker ps --format '{{.Names}}\t{{.Ports}}' 2>/dev/null | while IFS= read -r row; do printf 'docker\t%s\n' "$row"; done
fi
