#!/bin/sh
# Squid external ACL helper (ADR-018). Squid writes "<sandbox address> <destination host>" per request;
# the answer is OK when the host is in that sandbox's list /etc/squid/runs/<address>.<allow|deny>.
# An entry matches its own name; an entry with a leading dot also matches every subdomain.
# `open` answers for the entry `*` (open egress, ADR-021): every host except internal names and private,
# loopback and link-local addresses. Squid also denies private destination addresses before it asks `open`,
# so a public name that resolves to a private address is blocked too.
kind="$1"
dir="${KILN_EGRESS_RULES:-/etc/squid/runs}"
list="$kind"
[ "$kind" = open ] && list=allow
internal() {
  case "$1" in
    *.*) ;;
    *) return 0 ;;
  esac
  case "$1" in
    localhost | *.localhost | *.local | *.internal | metadata | metadata.* | host.docker.internal) return 0 ;;
    10.* | 127.* | 0.* | 169.254.* | 192.168.* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) return 0 ;;
    172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) return 0 ;;
    *:*) case "$1" in "["* | ::* | fc* | fd* | fe8* | fe9* | fea* | feb*) return 0 ;; esac ;;
  esac
  return 1
}
while read -r src host _; do
  answer=ERR
  host=$(printf '%s' "$host" | tr 'A-Z' 'a-z')
  file="$dir/$src.$list"
  if [ -f "$file" ]; then
    while read -r entry; do
      case "$entry" in
        "") ;;
        "*") [ "$kind" = open ] && ! internal "$host" && answer=OK ;;
        .*) [ "$kind" = open ] || case "$host" in "${entry#.}" | *"$entry") answer=OK ;; esac ;;
        *) [ "$kind" != open ] && [ "$host" = "$entry" ] && answer=OK ;;
      esac
    done < "$file"
  fi
  echo "$answer"
done
