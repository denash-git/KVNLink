#!/bin/sh
# CGI-бэкенд KVN Link для Keenetic Entware (lighttpd + mod_cgi).
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077

data_dir=${KVN_LINK_DATA_DIR:-/opt/etc/kvn-link}
project_file=$data_dir/project.json
settings_file=$data_dir/settings.json
run_dir=${KVN_LINK_RUN_DIR:-/var/run/kvn-link}
sessions_dir=$run_dir/sessions
version_file=/opt/share/www/kvn-link/version
kvn_cli=${KVN_LINK_CLI:-/opt/bin/kvn-link}
repo=${KVN_LINK_REPO:-denash-git/KVNLink}
SESSION_TTL=86400
LOGIN_MAX_FAILS=5
LOGIN_WINDOW=300
LOGIN_LOCK_SEC=60

mkdir -p "$data_dir" "$sessions_dir" 2>/dev/null

json_reply() {
    status=$1
    body=$2
    cookie=$3
    printf 'Status: %s\r\n' "$status"
    printf 'Content-Type: application/json; charset=utf-8\r\n'
    printf 'Cache-Control: no-store\r\n'
    [ -z "$cookie" ] || printf 'Set-Cookie: %s\r\n' "$cookie"
    printf '\r\n%s' "$body"
    exit 0
}

read_body() {
    case "$CONTENT_LENGTH" in
        ''|*[!0-9]*) return 0 ;;
        0) return 0 ;;
    esac
    if head -c 0 </dev/null >/dev/null 2>&1; then
        head -c "$CONTENT_LENGTH" 2>/dev/null
    else
        dd bs=1 count="$CONTENT_LENGTH" 2>/dev/null
    fi
}

read_settings() {
    if [ -r "$settings_file" ]; then
        jq -c '{
            autoUpdate: (.autoUpdate // false),
            pendingApply: (.pendingApply // false),
            lastCheckedAt: (.lastCheckedAt // null),
            latestKnownVersion: (.latestKnownVersion // null)
        }' "$settings_file" 2>/dev/null && return 0
    fi
    printf '{"autoUpdate":false,"pendingApply":false,"lastCheckedAt":null,"latestKnownVersion":null}'
}

write_settings_patch() {
    patch=$1
    cur=$(read_settings)
    tmp=$(mktemp "$data_dir/.settings.XXXXXX") || return 1
    printf '%s\n%s\n' "$cur" "$patch" | jq -s '.[0] * .[1]' > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$settings_file" || {
        rm -f "$tmp"
        return 1
    }
}

core_current_version() {
    [ -x /opt/bin/sing-box ] && /opt/bin/sing-box version 2>/dev/null | awk 'NR==1 {print $3}'
}

core_has_rollback() {
    [ -x /opt/var/lib/kvn-link/sing-box.previous ] && echo true || echo false
}

managed_tuns_list() {
    [ -r /opt/etc/sing-box/config.json ] && jq -r '.inbounds[]? | select(.type == "tun") | .interface_name' /opt/etc/sing-box/config.json 2>/dev/null
    [ -r /opt/var/lib/kvn-link/managed.interfaces ] && cat /opt/var/lib/kvn-link/managed.interfaces 2>/dev/null
    [ -r "$project_file" ] && jq -r '.connections[]? | select((.type != "socks" or .socksTun == true) and .tunIndex != null) | "opkgtun\(.tunIndex)"' "$project_file" 2>/dev/null
}

system_tuns_json() {
    managed=$(managed_tuns_list)
    ndm_tuns=$(/bin/ndmc -c 'show running-config' 2>/dev/null | awk '$1 == "interface" && tolower($2) ~ /^opkgtun[0-9]+$/ { print tolower($2) }')
    link_tuns=$(ip -o link show 2>/dev/null | awk -F ': ' '{ n=tolower($2); sub(/@.*/, "", n); if (n ~ /^opkgtun[0-9]+$/) print n }')
    out=$(printf '%s\n%s\n' "$ndm_tuns" "$link_tuns" | sort -u | while IFS= read -r n; do
        [ -n "$n" ] || continue
        printf '%s\n' "$managed" | grep -Fqx "$n" || printf '%s\n' "${n#opkgtun}"
    done | jq -Rsc 'split("\n") | map(select(length > 0) | tonumber)' 2>/dev/null)
    [ -n "$out" ] || out='[]'
    printf '%s' "$out"
}

system_ports_json() {
    own_ports=$( [ -r /opt/etc/sing-box/config.json ] &&
        jq -r '.inbounds[]? | select(.type == "socks" and ((.tag|startswith("kvn-link-socks-")) or (.tag|startswith("kvn-route-socks-")))) | .listen_port // empty' /opt/etc/sing-box/config.json 2>/dev/null )
    out=$(awk '
        NR > 1 && $4 == "0A" {
            split($2, a, ":");
            if (a[1] == "0100007F" || a[1] == "00000000000000000000000001000000") next;
            h = tolower(a[2]); v = 0;
            for (i = 1; i <= length(h); i++) v = v * 16 + index("0123456789abcdef", substr(h, i, 1)) - 1;
            if (v > 0) print v;
        }
    ' /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort -un | while IFS= read -r p; do
        [ -n "$p" ] || continue
        printf '%s\n' "$own_ports" | grep -Fqx "$p" || printf '%s\n' "$p"
    done | jq -Rsc 'split("\n") | map(select(length > 0) | tonumber)' 2>/dev/null)
    [ -n "$out" ] || out='[]'
    printf '%s' "$out"
}

client_in_lan() {
    [ -n "$REMOTE_ADDR" ] || return 0
    client_ip=${REMOTE_ADDR#::ffff:}
    case "$client_ip" in 127.0.0.1|::1) return 0 ;; esac
    dev=${KVN_LINK_LAN_DEVICE:-${KVN_ROUTE_LAN_DEVICE:-br0}}
    ip_cidr=$(ip -o -4 addr show dev "$dev" 2>/dev/null | awk '$3=="inet" && / scope global/ && !/ secondary / { print $4; exit }')
    [ -n "$ip_cidr" ] || return 0
    awk -v client="$client_ip" -v cidr="$ip_cidr" '
        function ip2n(ip, a, i) {
            if (split(ip, a, ".") != 4) return -1;
            for (i = 1; i <= 4; i++) if (a[i] !~ /^[0-9]+$/ || a[i]+0 > 255) return -1;
            return ((a[1]*256 + a[2])*256 + a[3])*256 + a[4];
        }
        BEGIN {
            split(cidr, c, "/"); p = (c[2] == "" ? 32 : c[2]+0);
            n1 = ip2n(client); n2 = ip2n(c[1]);
            if (n1 < 0 || n2 < 0 || p < 1 || p > 32) exit 1;
            sz = 2 ^ (32 - p);
            if (int(n1 / sz) == int(n2 / sz)) exit 0;
            exit 1;
        }
    '
}

save_project_json() {
    payload=$1
    printf '%s' "$payload" | jq -e 'type == "object" and (.connections | type == "array") and (.proxies | type == "array")' >/dev/null 2>&1 || return 2
    tmp=$(mktemp "$data_dir/.project.XXXXXX") || return 1
    printf '%s\n' "$payload" > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$project_file" && return 0
    rm -f "$tmp"
    return 1
}

system_subnets_json() {
    managed=$(managed_tuns_list)
    out=$({
        ip -o -4 addr show 2>/dev/null | awk '$3 == "inet" { n=tolower($2); sub(/@.*/, "", n); a=$4; if (index(a, "/") == 0) a=a "/32"; print n, a; if ($5 == "peer" && $6 ~ "^[0-9.]+(/[0-9]+)?$") { p=$6; if (index(p, "/") == 0) p=p "/32"; print n, p } }'
        ip -o -4 route show table main 2>/dev/null | awk '$1 ~ "^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+(/[0-9]+)?$" { for (i=2; i<NF; i++) if ($i=="dev") { r=$1; if (index(r, "/") == 0) r=r "/32"; print tolower($(i+1)), r } }'
    } | while read -r dev cidr; do
        [ -n "$dev" ] && [ -n "$cidr" ] || continue
        printf '%s\n' "$managed" | grep -Fqx "$dev" || printf '%s\n' "$cidr"
    done | sort -u | jq -Rsc 'split("\n") | map(select(length > 0))' 2>/dev/null)
    [ -n "$out" ] || out='[]'
    printf '%s' "$out"
}

system_ports_json() {
    own_ports=$( [ -r /opt/etc/sing-box/config.json ] &&
        jq -r '.inbounds[]? | select(.type == "socks" and ((.tag|startswith("kvn-link-socks-")) or (.tag|startswith("kvn-route-socks-")))) | .listen_port // empty' /opt/etc/sing-box/config.json 2>/dev/null )
    out=$(awk '
        NR > 1 && $4 == "0A" {
            split($2, a, ":");
            if (a[1] == "0100007F" || a[1] == "00000000000000000000000001000000") next;
            h = tolower(a[2]); v = 0;
            for (i = 1; i <= length(h); i++) v = v * 16 + index("0123456789abcdef", substr(h, i, 1)) - 1;
            if (v > 0) print v;
        }
    ' /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort -un | while IFS= read -r p; do
        [ -n "$p" ] || continue
        printf '%s\n' "$own_ports" | grep -Fqx "$p" || printf '%s\n' "$p"
    done | jq -Rsc 'split("\n") | map(select(length > 0) | tonumber)' 2>/dev/null)
    [ -n "$out" ] || out='[]'
    printf '%s' "$out"
}

client_in_lan() {
    [ -n "$REMOTE_ADDR" ] || return 0
    client_ip=${REMOTE_ADDR#::ffff:}
    case "$client_ip" in 127.0.0.1|::1) return 0 ;; esac
    dev=${KVN_LINK_LAN_DEVICE:-${KVN_ROUTE_LAN_DEVICE:-br0}}
    ip_cidr=$(ip -o -4 addr show dev "$dev" 2>/dev/null | awk '$3=="inet" && / scope global/ && !/ secondary / { print $4; exit }')
    [ -n "$ip_cidr" ] || return 0
    awk -v client="$client_ip" -v cidr="$ip_cidr" '
        function ip2n(ip, a, i) {
            if (split(ip, a, ".") != 4) return -1;
            for (i = 1; i <= 4; i++) if (a[i] !~ /^[0-9]+$/ || a[i]+0 > 255) return -1;
            return ((a[1]*256 + a[2])*256 + a[3])*256 + a[4];
        }
        BEGIN {
            split(cidr, c, "/"); p = (c[2] == "" ? 32 : c[2]+0);
            n1 = ip2n(client); n2 = ip2n(c[1]);
            if (n1 < 0 || n2 < 0 || p < 1 || p > 32) exit 1;
            sz = 2 ^ (32 - p);
            if (int(n1 / sz) == int(n2 / sz)) exit 0;
            exit 1;
        }
    '
}

save_project_json() {
    payload=$1
    printf '%s' "$payload" | jq -e 'type == "object" and (.connections | type == "array") and (.proxies | type == "array")' >/dev/null 2>&1 || return 2
    tmp=$(mktemp "$data_dir/.project.XXXXXX") || return 1
    printf '%s\n' "$payload" > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$project_file" && return 0
    rm -f "$tmp"
    return 1
}

detect_lan_ip() {
    dev=${KVN_LINK_LAN_DEVICE:-${KVN_ROUTE_LAN_DEVICE:-br0}}
    ip -o -4 addr show dev "$dev" 2>/dev/null | awk '$3=="inet" && / scope global/ && !/ secondary / {
        split($4, a, "/"); print a[1]; exit
    }'
}

detect_rci_url() {
    if [ -n "$KVN_LINK_RCI_URL" ]; then
        printf '%s' "${KVN_LINK_RCI_URL%/}"
        return 0
    fi
    http_cfg=$(curl -sS --connect-timeout 2 --max-time 3 http://127.0.0.1:79/rci/show/sc/ip/http 2>/dev/null)
    port=$(printf '%s' "$http_cfg" | jq -r '.port // 80' 2>/dev/null)
    case "$port" in ''|*[!0-9]*) port=80 ;; esac
    printf 'http://%s:%s' "$lan" "$port"
}

auth_keenetic() {
    login=$1
    password=$2
    rci=$(detect_rci_url)
    cj=$(mktemp "$run_dir/rci.cj.XXXXXX") || return 2
    hdr=$(mktemp "$run_dir/rci.hdr.XXXXXX") || { rm -f "$cj"; return 2; }
    if ! curl -sSk -o /dev/null -c "$cj" -D "$hdr" --connect-timeout 3 --max-time 5 "$rci/auth"; then
        rm -f "$cj" "$hdr"
        return 2
    fi
    realm=$(awk -F': ' 'tolower($1)=="x-ndm-realm"{gsub(/\r/,"",$2); print $2; exit}' "$hdr")
    challenge=$(awk -F': ' 'tolower($1)=="x-ndm-challenge"{gsub(/\r/,"",$2); print $2; exit}' "$hdr")
    rm -f "$hdr"
    if [ -z "$realm" ] || [ -z "$challenge" ]; then
        rm -f "$cj"
        return 2
    fi

    md5=$(printf '%s:%s:%s' "$login" "$realm" "$password" | md5sum | awk '{print $1}')
    sha=$(printf '%s%s' "$challenge" "$md5" | sha256sum | awk '{print $1}')
    payload=$(jq -nc --arg l "$login" --arg p "$sha" '{login:$l, password:$p}')
    code=$(curl -sSk -o /dev/null -w '%{http_code}' -b "$cj" --connect-timeout 3 --max-time 5 \
        -H 'Content-Type: application/json' -d "$payload" "$rci/auth") || { rm -f "$cj"; return 2; }
    rm -f "$cj"
    [ "$code" = 200 ] || return 1
    /bin/ndmc -c 'show running-config' </dev/null 2>/dev/null | awk -v target="$login" '
        $1 == "user" { in_user = ($2 == target); if (in_user) { found = 1; has_http = 0; is_mgr = 0 } next }
        in_user && $1 == "!" { in_user = 0; next }
        in_user && $1 == "tag" && $2 == "http" { has_http = 1 }
        in_user && $1 == "tag" && $2 == "manager" { is_mgr = 1 }
        END { exit (found && has_http && !is_mgr ? 0 : 1) }
    ' || return 3
}

login_fail_file() {
    key=$(printf '%s' "${REMOTE_ADDR:-local}" | tr -c 'A-Za-z0-9._-' '_')
    printf '%s/fail_%s' "$run_dir" "$key"
}

check_login_limit() {
    f=$(login_fail_file)
    [ -r "$f" ] || return 0
    IFS='|' read -r count first_ts lock_until < "$f" 2>/dev/null || return 0
    now=$(date +%s)
    case "$lock_until" in ''|*[!0-9]*) lock_until=0 ;; esac
    if [ "$now" -lt "$lock_until" ]; then
        printf '%s' "$((lock_until - now))"
        return 1
    fi
    return 0
}

record_login_failure() {
    f=$(login_fail_file)
    now=$(date +%s)
    count=0
    first_ts=$now
    if [ -r "$f" ]; then
        IFS='|' read -r prev_count prev_first _ < "$f" 2>/dev/null || :
        case "$prev_count" in ''|*[!0-9]*) prev_count=0 ;; esac
        case "$prev_first" in ''|*[!0-9]*) prev_first=$now ;; esac
        if [ $((now - prev_first)) -le "$LOGIN_WINDOW" ]; then
            count=$prev_count
            first_ts=$prev_first
        fi
    fi
    count=$((count + 1))
    lock_until=0
    [ "$count" -ge "$LOGIN_MAX_FAILS" ] && lock_until=$((now + LOGIN_LOCK_SEC))
    printf '%s|%s|%s\n' "$count" "$first_ts" "$lock_until" > "$f"
}

clear_login_failures() {
    rm -f "$(login_fail_file)" 2>/dev/null
}

prune_expired_sessions() {
    now=$(date +%s)
    for sf in "$sessions_dir"/*; do
        [ -f "$sf" ] || continue
        f_exp=$(sed -n '2p' "$sf" 2>/dev/null)
        case "$f_exp" in
            ''|*[!0-9]*) rm -f "$sf" ;;
            *) [ "$now" -ge "$f_exp" ] && rm -f "$sf" ;;
        esac
    done
}

cookie_sid() {
    printf '%s' "$HTTP_COOKIE" | tr ';' '\n' | sed -n 's/^[[:space:]]*kvn_link_sid=\([a-f0-9]\{32\}\)[[:space:]]*$/\1/p' | head -n 1
}

current_user() {
    sid=$(cookie_sid)
    [ -n "$sid" ] && [ -f "$sessions_dir/$sid" ] || return 1
    user=$(sed -n '1p' "$sessions_dir/$sid")
    exp=$(sed -n '2p' "$sessions_dir/$sid")
    now=$(date +%s)
    case "$exp" in ''|*[!0-9]*) rm -f "$sessions_dir/$sid"; return 1 ;; esac
    if [ "$now" -ge "$exp" ]; then
        rm -f "$sessions_dir/$sid"
        return 1
    fi
    if [ $((exp - now)) -lt $((SESSION_TTL / 2)) ]; then
        new_exp=$((now + SESSION_TTL))
        printf '%s\n%s\n' "$user" "$new_exp" > "$sessions_dir/$sid"
    fi
    printf '%s' "$user"
}

semver_gt() {
    a=${1#v}; a=${a#V}
    b=${2#v}; b=${b#V}
    awk -v a="$a" -v b="$b" 'BEGIN {
        split(a, pa, "."); split(b, pb, ".");
        for (i = 1; i <= 3; i++) {
            va = pa[i] + 0; vb = pb[i] + 0;
            if (va > vb) exit 0;
            if (va < vb) exit 1;
        }
        exit 1;
    }'
}

check_github_updates() {
    ua="KVN-Link/$ver"
    rel_json=$(curl -fsSL -H "User-Agent: $ua" -H 'Accept: application/vnd.github+json' \
        --connect-timeout 5 --max-time 15 "https://api.github.com/repos/$repo/releases/latest" 2>/dev/null)
    latest=""
    rel_url="https://github.com/$repo/releases"
    rel_notes=""
    if [ -n "$rel_json" ]; then
        latest=$(printf '%s' "$rel_json" | jq -r '.tag_name // ""' | sed 's/^[vV]//')
        rel_url=$(printf '%s' "$rel_json" | jq -r '.html_url // ""')
        rel_notes=$(printf '%s' "$rel_json" | jq -r '.body // ""' | head -c 600)
    else
        tags_json=$(curl -fsSL -H "User-Agent: $ua" -H 'Accept: application/vnd.github+json' \
            --connect-timeout 5 --max-time 15 "https://api.github.com/repos/$repo/tags?per_page=30" 2>/dev/null) || return 1
        for tag_name in $(printf '%s' "$tags_json" | jq -r '.[].name // ""' | sed 's/^[vV]//'); do
            [ -n "$tag_name" ] || continue
            if [ -z "$latest" ] || semver_gt "$tag_name" "$latest"; then
                latest=$tag_name
            fi
        done
    fi
    [ -n "$latest" ] || latest=$ver

    has_update=false
    semver_gt "$latest" "$ver" && has_update=true

    core_cur=""
    core_arch=""
    if [ -x "$kvn_cli" ]; then
        core_out=$("$kvn_cli" check 2>/dev/null)
        core_cur=$(printf '%s\n' "$core_out" | sed -n '1p')
        core_arch=$(printf '%s\n' "$core_out" | sed -n '2p')
    fi

    now_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%s)
    write_settings_patch "$(jq -nc --arg t "$now_iso" --arg v "$latest" '{lastCheckedAt:$t, latestKnownVersion:$v}')" >/dev/null 2>&1

    jq -nc \
        --arg repo "$repo" \
        --arg cur "$ver" \
        --arg lat "$latest" \
        --argjson upd "$has_update" \
        --arg url "$rel_url" \
        --arg notes "$rel_notes" \
        --arg cc "$core_cur" \
        --arg ca "$core_arch" \
        '{
            repo: $repo,
            currentVersion: $cur,
            latestVersion: $lat,
            hasUpdate: $upd,
            releaseUrl: $url,
            releaseNotes: $notes,
            core: (if $cc == "" then null else {current: $cc, archive: $ca} end)
        }'
}

maybe_auto_update() {
    auto=$(printf '%s' "$1" | jq -r '.autoUpdate')
    [ "$auto" = true ] || return 0
    stamp_file=$run_dir/last_auto_check
    now=$(date +%s)
    if [ -f "$stamp_file" ]; then
        prev=$(cat "$stamp_file" 2>/dev/null)
        case "$prev" in ''|*[!0-9]*) prev=0 ;; esac
        [ $((now - prev)) -lt 86400 ] && return 0
    fi
    printf '%s\n' "$now" > "$stamp_file"
    (
        info=$(check_github_updates) || exit 0
        upd=$(printf '%s' "$info" | jq -r '.hasUpdate')
        lat=$(printf '%s' "$info" | jq -r '.latestVersion')
        if [ "$upd" = true ] && [ -n "$lat" ] && [ -x "$kvn_cli" ]; then
            "$kvn_cli" self-update "v$lat" >/dev/null 2>&1
        fi
    ) </dev/null >/dev/null 2>&1 &
}

route=${REQUEST_URI%%\?*}
case "$route" in
    /api.sh*)
        r_param=$(printf '%s' "$QUERY_STRING" | tr '&' '\n' | sed -n 's/^__r=//p' | head -n 1)
        route="/$r_param"
        ;;
    *)
        route=${route#/api}
        ;;
esac
[ -n "$route" ] || route=/

ver=0.2.0
[ -r "$version_file" ] && ver=$(head -n 1 "$version_file")
lan=$(detect_lan_ip)
[ -n "$lan" ] || lan=192.168.1.1
settings_json=$(read_settings)
pending=$(printf '%s' "$settings_json" | jq -r '.pendingApply')

client_in_lan || json_reply '403 Forbidden' '{"error":"Доступ к панели разрешён только из локальной сети роутера"}'

case "$REQUEST_METHOD:$route" in
    GET:/session)
        if user=$(current_user); then
            maybe_auto_update "$settings_json"
            json_reply '200 OK' "$(jq -nc --arg u "$user" --arg l "$lan" --arg v "$ver" --argjson p "$pending" '{authenticated:true, user:$u, mode:"keenetic", lanIp:$l, version:$v, pendingApply:$p}')"
        else
            json_reply '200 OK' "$(jq -nc --arg l "$lan" --arg v "$ver" '{authenticated:false, user:"", mode:"keenetic", lanIp:$l, version:$v, pendingApply:false}')"
        fi
        ;;
    POST:/login)
        if wait_sec=$(check_login_limit); then :; else
            json_reply '429 Too Many Requests' "$(jq -nc --arg e "Слишком много попыток входа. Повторите через ${wait_sec} сек." '{error:$e}')"
        fi
        body=$(read_body)
        login=$(printf '%s' "$body" | jq -r '.login // ""' 2>/dev/null)
        password=$(printf '%s' "$body" | jq -r '.password // ""' 2>/dev/null)
        [ -n "$login" ] && [ -n "$password" ] || json_reply '400 Bad Request' '{"error":"Введите логин и пароль"}'
        auth_keenetic "$login" "$password"
        rc=$?
        [ "$rc" -eq 2 ] && json_reply '502 Bad Gateway' '{"error":"Нет связи с роутером Keenetic"}'
        [ "$rc" -eq 3 ] && json_reply '403 Forbidden' '{"error":"Недостаточно прав: войдите под учётной записью администратора Keenetic"}'
        if [ "$rc" -ne 0 ]; then
            record_login_failure
            json_reply '401 Unauthorized' '{"error":"Неверный логин или пароль"}'
        fi
        clear_login_failures
        prune_expired_sessions
        sid=$(dd if=/dev/urandom bs=16 count=1 2>/dev/null | md5sum | awk '{print $1}')
        [ "${#sid}" -eq 32 ] || json_reply '500 Internal Server Error' '{"error":"Не удалось создать сессию"}'
        exp=$(($(date +%s) + SESSION_TTL))
        printf '%s\n%s\n' "$login" "$exp" > "$sessions_dir/$sid"
        chmod 600 "$sessions_dir/$sid"
        json_reply '200 OK' "$(jq -nc --arg u "$login" --arg l "$lan" --arg v "$ver" --argjson p "$pending" '{authenticated:true, user:$u, mode:"keenetic", lanIp:$l, version:$v, pendingApply:$p}')" \
            "kvn_link_sid=$sid; Path=/; HttpOnly; SameSite=Lax"
        ;;
    POST:/logout)
        sid=$(cookie_sid)
        [ -z "$sid" ] || rm -f "$sessions_dir/$sid"
        json_reply '200 OK' '{"ok":true}' "kvn_link_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
        ;;
esac

user=$(current_user) || json_reply '401 Unauthorized' '{"error":"Требуется авторизация"}'

case "$REQUEST_METHOD:$route" in
    GET:/project)
        sys_tuns=$(system_tuns_json)
        sys_nets=$(system_subnets_json)
        sys_ports=$(system_ports_json)
        if [ -r "$project_file" ]; then
            payload=$(jq -c --argjson p "$pending" --argjson st "$sys_tuns" --argjson sn "$sys_nets" --argjson sp "$sys_ports" '{project: ., pendingApply: $p, systemTuns: $st, systemSubnets: $sn, systemPorts: $sp}' "$project_file" 2>/dev/null) || payload='{"project":null,"pendingApply":false}'
            json_reply '200 OK' "$payload"
        elif [ -r /opt/etc/sing-box/config.json ]; then
            tuns_txt=""
            [ -r /opt/etc/init.d/S40tuns ] && tuns_txt=$(cat /opt/etc/init.d/S40tuns 2>/dev/null)
            payload=$(jq -c --argjson p "$pending" --arg t "$tuns_txt" --argjson st "$sys_tuns" --argjson sn "$sys_nets" --argjson sp "$sys_ports" '{project: null, pendingApply: $p, systemTuns: $st, systemSubnets: $sn, systemPorts: $sp, existingRouter: {config: ., s40tuns: $t}}' /opt/etc/sing-box/config.json 2>/dev/null) || payload='{"project":null,"pendingApply":false}'
            json_reply '200 OK' "$payload"
        else
            json_reply '200 OK' "$(jq -nc --argjson p "$pending" --argjson st "$sys_tuns" --argjson sn "$sys_nets" --argjson sp "$sys_ports" '{project:null, pendingApply:$p, systemTuns:$st, systemSubnets:$sn, systemPorts:$sp}')"
        fi
        ;;
    PUT:/project)
        body=$(read_body)
        save_project_json "$body"
        prc=$?
        [ "$prc" -eq 2 ] && json_reply '400 Bad Request' '{"error":"Неверный формат проекта"}'
        [ "$prc" -ne 0 ] && json_reply '500 Internal Server Error' '{"error":"Не удалось записать проект"}'
        case "$QUERY_STRING" in
            *clean=1*)
                write_settings_patch '{"pendingApply":false}' >/dev/null 2>&1
                json_reply '200 OK' '{"ok":true,"pendingApply":false}'
                ;;
            *)
                write_settings_patch '{"pendingApply":true}' >/dev/null 2>&1
                json_reply '200 OK' '{"ok":true,"pendingApply":true}'
                ;;
        esac
        ;;
    POST:/apply)
        [ -x "$kvn_cli" ] || json_reply '500 Internal Server Error' '{"error":"Утилита /opt/bin/kvn-link не найдена"}'
        body=$(read_body)
        if printf '%s' "$body" | jq -e '.project != null' >/dev/null 2>&1; then
            proj_json=$(printf '%s' "$body" | jq -c '.project')
            save_project_json "$proj_json"
            prc=$?
            [ "$prc" -eq 2 ] && json_reply '400 Bad Request' '{"error":"Неверный формат проекта"}'
            [ "$prc" -ne 0 ] && json_reply '500 Internal Server Error' '{"error":"Не удалось сохранить проект"}'
        fi
        if printf '%s' "$body" | jq -e '.empty == true' >/dev/null 2>&1; then
            out=$("$kvn_cli" apply-empty 2>&1)
            rc=$?
        else
            stage=$(mktemp -d "$run_dir/apply.XXXXXX") || json_reply '500 Internal Server Error' '{"error":"Ошибка подготовки файлов"}'
            if ! printf '%s' "$body" | jq -e '.config != null' >/dev/null 2>&1; then
                rm -rf "$stage"
                json_reply '400 Bad Request' '{"error":"Некорректный комплект конфигурации"}'
            fi
            printf '%s' "$body" | jq '.config' > "$stage/config.json" || {
                rm -rf "$stage"
                json_reply '500 Internal Server Error' '{"error":"Не удалось распаковать конфигурацию"}'
            }
            out=$("$kvn_cli" apply-project "$stage/config.json" 2>&1)
            rc=$?
            rm -rf "$stage"
        fi
        if [ "$rc" -eq 0 ]; then
            write_settings_patch '{"pendingApply":false}' >/dev/null 2>&1
            json_reply '200 OK' '{"ok":true,"pendingApply":false}'
        else
            err=$(printf '%s\n' "$out" | tail -n 1)
            [ -n "$err" ] || err='Ошибка применения конфигурации'
            json_reply '400 Bad Request' "$(jq -nc --arg e "$err" '{error:$e}')"
        fi
        ;;
    GET:/settings)
        core_ver=$(core_current_version)
        core_rb=$(core_has_rollback)
        reply=$(printf '%s\n' "$settings_json" | jq -c --arg cv "$core_ver" --argjson rb "$core_rb" '. + {coreVersion: (if $cv == "" then null else $cv end), coreRollback: $rb}')
        json_reply '200 OK' "$reply"
        ;;
    PUT:/settings)
        body=$(read_body)
        auto=$(printf '%s' "$body" | jq -r 'if .autoUpdate == true then "true" else "false" end' 2>/dev/null) ||
            json_reply '400 Bad Request' '{"error":"Некорректные настройки"}'
        write_settings_patch "$(jq -nc --argjson a "$auto" '{autoUpdate:$a}')" ||
            json_reply '500 Internal Server Error' '{"error":"Не удалось сохранить настройки"}'
        json_reply '200 OK' "$(read_settings)"
        ;;
    GET:/updates/check)
        info=$(check_github_updates) || json_reply '502 Bad Gateway' '{"error":"Не удалось проверить обновления на GitHub"}'
        json_reply '200 OK' "$info"
        ;;
    GET:/updates/core)
        [ -x "$kvn_cli" ] || json_reply '500 Internal Server Error' '{"error":"Утилита /opt/bin/kvn-link не найдена"}'
        out=$("$kvn_cli" check 2>&1) || {
            err=$(printf '%s\n' "$out" | tail -n 1)
            [ -n "$err" ] || err='Не удалось проверить релиз sing-box-lx'
            json_reply '502 Bad Gateway' "$(jq -nc --arg e "$err" '{error:$e}')"
        }
        line1=$(printf '%s\n' "$out" | sed -n '1p')
        arch=$(printf '%s\n' "$out" | sed -n '2p')
        dl_url=$(printf '%s\n' "$out" | sed -n '4p')
        cur=$(printf '%s\n' "$line1" | sed -n 's/^sing-box version //p')
        lat=$(printf '%s\n' "$dl_url" | sed -n 's#^.*/download/v\([^/]*\)/.*#\1#p')
        has_upd=false
        [ -n "$lat" ] && [ "$cur" != "$lat" ] && has_upd=true
        rb=$(core_has_rollback)
        json_reply '200 OK' "$(jq -nc --arg c "$cur" --arg l "$lat" --arg a "$arch" --argjson u "$has_upd" --argjson rb "$rb" '{current:(if $c=="" then null else $c end), latest:$l, archive:$a, hasUpdate:$u, rollbackAvailable:$rb}')"
        ;;
    POST:/updates/apply)
        [ -x "$kvn_cli" ] || json_reply '500 Internal Server Error' '{"error":"Утилита /opt/bin/kvn-link не найдена"}'
        body=$(read_body)
        req_ver=$(printf '%s' "$body" | jq -r '.version // ""' 2>/dev/null)
        ref=main
        [ -n "$req_ver" ] && ref="v${req_ver#v}"
        out=$("$kvn_cli" self-update "$ref" 2>&1)
        rc=$?
        if [ "$rc" -eq 0 ]; then
            json_reply '200 OK' '{"ok":true}'
        else
            err=$(printf '%s\n' "$out" | tail -n 1)
            [ -n "$err" ] || err='Ошибка обновления панели'
            json_reply '500 Internal Server Error' "$(jq -nc --arg e "$err" '{error:$e}')"
        fi
        ;;
    POST:/updates/core)
        [ -x "$kvn_cli" ] || json_reply '500 Internal Server Error' '{"error":"Утилита /opt/bin/kvn-link не найдена"}'
        body=$(read_body)
        req_ver=$(printf '%s' "$body" | jq -r '.version // ""' 2>/dev/null)
        if [ -n "$req_ver" ]; then
            out=$("$kvn_cli" update "v${req_ver#v}" 2>&1)
        else
            out=$("$kvn_cli" update 2>&1)
        fi
        rc=$?
        if [ "$rc" -eq 0 ]; then
            core_ver=$(core_current_version)
            core_rb=$(core_has_rollback)
            json_reply '200 OK' "$(jq -nc --arg o "$out" --arg cv "$core_ver" --argjson rb "$core_rb" '{ok:true, output:$o, coreVersion:(if $cv=="" then null else $cv end), coreRollback:$rb}')"
        else
            err=$(printf '%s\n' "$out" | tail -n 1)
            [ -n "$err" ] || err='Ошибка обновления ядра'
            json_reply '500 Internal Server Error' "$(jq -nc --arg e "$err" '{error:$e}')"
        fi
        ;;
    POST:/updates/core/rollback)
        [ -x "$kvn_cli" ] || json_reply '500 Internal Server Error' '{"error":"Утилита /opt/bin/kvn-link не найдена"}'
        out=$("$kvn_cli" rollback-core 2>&1)
        rc=$?
        if [ "$rc" -eq 0 ]; then
            core_ver=$(core_current_version)
            core_rb=$(core_has_rollback)
            json_reply '200 OK' "$(jq -nc --arg o "$out" --arg cv "$core_ver" --argjson rb "$core_rb" '{ok:true, output:$o, coreVersion:(if $cv=="" then null else $cv end), coreRollback:$rb}')"
        else
            err=$(printf '%s\n' "$out" | tail -n 1)
            [ -n "$err" ] || err='Ошибка отката ядра'
            json_reply '500 Internal Server Error' "$(jq -nc --arg e "$err" '{error:$e}')"
        fi
        ;;
    *)
        json_reply '404 Not Found' '{"error":"Не найдено"}'
        ;;
esac
