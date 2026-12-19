#!/bin/sh
# Утилита обслуживания KVN Link на роутере (Entware).
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077

bin=/opt/bin/sing-box
config=/opt/etc/sing-box/config.json
tuns=/opt/etc/init.d/S40tuns
service=/opt/etc/init.d/S99sing-box
pidfile=/opt/var/run/sing-box.pid
state=/opt/var/lib/kvn-link
web_dir=/opt/share/www/kvn-link
cli=/opt/bin/kvn-link
lighttpd_main=/opt/etc/lighttpd/lighttpd.conf
lighttpd_dropin=/opt/etc/lighttpd/conf.d/90-kvn-link.conf
lighttpd_service=/opt/etc/init.d/S80lighttpd
netfilter_hook=${KVN_LINK_NETFILTER_HOOK:-/opt/etc/ndm/netfilter.d/99-kvn-link.sh}
repo=${KVN_LINK_REPO:-denash-git/KVNLink}
api=https://api.github.com/repos/Leadaxe/sing-box-lx/releases
downloads=https://github.com/Leadaxe/sing-box-lx/releases/download

die() { echo "$*" >&2; exit 1; }

running() {
    [ -s "$pidfile" ] && read -r pid < "$pidfile" || return 1
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ "$pid" -gt 1 ] && [ -x "$bin" ] &&
        [ "$(readlink "/proc/$pid/exe")" = "$(readlink -f "$bin")" ]
}

install_file() {
    tmp=$(mktemp "${2%/*}/.kvn-link.XXXXXX") || return 1
    if cp "$1" "$tmp" && chmod "$3" "$tmp" && mv -f "$tmp" "$2"; then return 0; fi
    rm -f "$tmp"
    return 1
}

restore_file() {
    if [ -f "$1" ]; then install_file "$1" "$2" "$3"; else rm -f "$2"; fi
}

cleanup() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ -n "$recover" ]; then
        echo 'Restoring the previous installation.' >&2
        restored=yes
        if [ "$recover" = bundle ]; then
            if running && ! "$service" stop; then
                echo "Cannot stop the new process. Recovery files are in $work" >&2
                work=
                rmdir "$state/lock" 2>/dev/null || rm -rf "$state/lock" 2>/dev/null
                exit 1
            fi
            if [ -f "$work/new-interfaces" ]; then
                while IFS= read -r name; do
                    /bin/ndmc -c "no interface $name" </dev/null >/dev/null 2>&1 || status=1
                done < "$work/new-interfaces"
            fi
            restore_file "$work/old-config" "$config" 600 &&
            restore_file "$work/old-tuns" "$tuns" 755 &&
            restore_file "$work/old-service" "$service" 755 || restored=no
            if [ "$restored" = yes ] && [ "$was_running" = yes ] && ! running; then "$service" start || status=1; fi
        elif [ "$recover" = core ]; then
            if running && ! "$service" stop; then
                echo "Cannot stop the new process. Recovery files are in $work" >&2
                work=
                rm -rf "$state/lock" 2>/dev/null
                exit 1
            fi
            restore_file "$work/old-core" "$bin" 755 || restored=no
            if [ "$restored" = yes ] && [ "$was_running" = yes ] && ! running; then "$service" start || status=1; fi
        elif [ "$recover" = web ]; then
            rm -rf "$web_dir" || restored=no
            if [ -d "$work/old-web" ] && [ ! -e "$web_dir" ]; then
                mv "$work/old-web" "$web_dir" || restored=no
            fi
            restore_web_file "$work/old-cli" "$cli" || restored=no
            restore_web_file "$work/old-hook" "$netfilter_hook" || restored=no
            if [ "$new_dropin" = yes ]; then rm -f "$lighttpd_dropin" || restored=no; fi
            if [ -n "$restore_service" ]; then
                "$lighttpd_service" "$restore_service" || echo 'Cannot restore lighttpd state.' >&2
            fi
        fi
        if [ "$restored" != yes ]; then
            echo "Restore failed. Recovery files are in $work" >&2
            work= status=1
        fi
    fi
    [ -z "$work" ] || rm -rf "$work"
    rm -rf "$state/lock" 2>/dev/null
    exit "$status"
}

lock() {
    mkdir -p "$state" || die 'Cannot create state directory.'
    if ! mkdir "$state/lock" 2>/dev/null; then
        old_pid=$(cat "$state/lock/pid" 2>/dev/null)
        if [ -z "$old_pid" ]; then
            sleep 1
            old_pid=$(cat "$state/lock/pid" 2>/dev/null)
        fi
        case "$old_pid" in ''|*[!0-9]*) old_pid= ;; esac
        if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
            die 'Another operation is running.'
        fi
        rm -rf "$state/lock" 2>/dev/null
        mkdir "$state/lock" || die 'Cannot create lock directory.'
    fi
    printf '%s\n' "$$" > "$state/lock/pid" || die 'Cannot write lock PID.'
    work= recover= was_running=no
    trap cleanup EXIT
    trap 'exit 1' HUP INT TERM
    work=$(mktemp -d "$state/work.XXXXXX") || die 'Cannot create staging directory.'
}

architecture() {
    arch=$(opkg print-architecture 2>/dev/null | awk '$1 == "arch" && $3+0 > max && $2 != "all" && $2 != "noarch" {max=$3+0; arch=$2} END {print arch}')
    [ -n "$arch" ] || arch=$(uname -m)
    case "$arch" in
        aarch64*|arm64*) echo arm64 ;;
        armv7*) echo armv7 ;;
        mipsel*|mipsle*) echo mipsle-softfloat ;;
        x86_64*|amd64*) echo amd64 ;;
        i386*|i486*|i586*|i686*) echo 386 ;;
        riscv64*) echo riscv64 ;;
        mips-[0-9]*) echo 'Big-endian MIPS build lacks NaiveProxy.' >&2; echo mips-softfloat ;;
        *) die "No matching sing-box-lx release build for platform: $arch" ;;
    esac
}

release() {
    suffix=$(architecture) || exit 1
    case "$1" in
        ''|latest) endpoint="$api/latest" ;;
        *)
            printf '%s\n' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+-lx\.[0-9]+$' || die 'Use a stable sing-box-lx tag, e.g. v1.14.8-lx.51.'
            endpoint="$api/tags/$1"
            ;;
    esac

    metadata=$(curl -fsSL --retry 2 --connect-timeout 10 --max-time 45 "$endpoint") || die 'Cannot fetch the official GitHub release.'
    tag=$(printf '%s' "$metadata" | jq -er 'select(.draft == false and .prerelease == false) | .tag_name') || die 'No stable release found.'
    printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+-lx\.[0-9]+$' || die 'Unexpected sing-box-lx release tag.'
    archive="sing-box-${tag#v}-linux-$suffix.tar.gz"
    url="$downloads/$tag/$archive"
    digest=$(printf '%s' "$metadata" | jq -er --arg name "$archive" --arg url "$url" \
        '.assets[] | select(.name == $name and .browser_download_url == $url and .state == "uploaded") | .digest // empty') ||
        die "No verified sing-box-lx asset in the release: $archive"
    printf '%s\n' "$digest" | grep -Eq '^sha256:[a-f0-9]{64}$' ||
        die "Invalid SHA-256 digest for release asset: $archive"
}

save_file() {
    [ ! -e "$1" ] || cp -p "$1" "$2" || die "Cannot back up $1"
}

stop_current() {
    if running; then
        was_running=yes
        [ -x "$service" ] || die 'The active core needs a working S99sing-box init script.'
        "$service" stop || die 'Cannot stop the current service.'
        for wait in 1 2 3 4 5; do
            running || return 0
            sleep 1
        done
        running && die 'Previous process is still running.'
    fi
    return 0
}

replace_core() {
    candidate=$1
    [ -x "$candidate" ] || die 'The candidate binary is unavailable.'
    candidate_version=$("$candidate" version) || die 'This binary cannot run on the router.'
    if [ -n "$2" ]; then
        actual=$(printf '%s\n' "$candidate_version" | awk 'NR == 1 {print $3}')
        [ "$actual" = "$2" ] || die 'The candidate version differs from the release.'
    fi
    if [ -f "$config" ]; then "$candidate" check -c "$config" || die 'The active config needs changes before switching core.'; fi
    if [ -x "$bin" ] && cmp -s "$candidate" "$bin"; then echo 'This binary is already installed.'; return 0; fi

    save_file "$bin" "$work/old-core"
    stop_current
    recover=core
    install_file "$candidate" "$bin" 755 || die 'Cannot replace the binary.'
    if [ "$was_running" = yes ]; then "$service" start || die 'The new core failed to start.'; fi
    if [ -f "$work/old-core" ]; then
        install_file "$work/old-core" "$state/sing-box.previous" 755 || die 'Cannot save the previous binary.'
    fi
    recover=
    printf '%s\n' "$candidate_version" | sed -n '1p'
}

update() {
    release "$1"
    curl -fsSL --retry 2 --connect-timeout 10 --max-time 300 -o "$work/$archive" "$url" || die 'Cannot download the sing-box-lx archive.'
    checksum=$(sha256sum "$work/$archive") || die 'Cannot calculate SHA-256.'
    [ "${checksum%% *}" = "${digest#sha256:}" ] || die 'SHA-256 verification failed.'
    tar -xOzf "$work/$archive" "${archive%.tar.gz}/sing-box" > "$work/candidate" || die 'Cannot extract sing-box from the archive.'
    chmod 755 "$work/candidate" || die 'Cannot mark the candidate executable.'
    replace_core "$work/candidate" "${tag#v}"
}

restore_web_file() {
    if [ -f "$1" ]; then mv -f "$1" "$2"; else rm -f "$2"; fi
}

self_update() {
    ref=${1:-latest}
    base="https://github.com/$repo"
    case "$ref" in
        latest) url="$base/releases/latest/download/kvn-link-router.tar.gz" ;;
        v0.2.[0-9]|v0.2.1[0-5]) url="$base/archive/refs/tags/$ref.tar.gz" ;;
        v[0-9]*) url="$base/releases/download/$ref/kvn-link-router.tar.gz" ;;
        *) url="$base/archive/refs/heads/$ref.tar.gz" ;;
    esac

    curl -fsSL --retry 2 --connect-timeout 10 --max-time 120 -o "$work/src.tar.gz" "$url" || die 'Cannot download KVN Link update from GitHub.'
    mkdir -p "$work/src" && tar -xzf "$work/src.tar.gz" -C "$work/src" || die 'Cannot extract update archive.'
    src=$(find "$work/src" -mindepth 1 -maxdepth 1 -type d | head -n 1)
    [ -f "$src/package.json" ] && [ -d "$src/public" ] && [ -f "$src/router/api.sh" ] || die 'Invalid KVN Link archive.'

    ver=$(jq -er '.version' "$src/package.json") || die 'Missing KVN Link version.'
    case "$ref" in
        v[0-9]*) [ "v$ver" = "$ref" ] || die "Expected $ref, got v$ver." ;;
    esac
    if [ -L "$web_dir" ] || { [ -e "$web_dir" ] && [ ! -d "$web_dir" ]; }; then
        die "Expected a web directory at $web_dir"
    fi
    if [ -d "$web_dir" ]; then
        cp -a "$web_dir" "$work/old-web" || die 'Cannot back up the web directory.'
    fi
    save_file "$cli" "$work/old-cli"
    save_file "$netfilter_hook" "$work/old-hook"
    new_dropin=yes
    if [ -f "$lighttpd_dropin" ]; then new_dropin=no; fi
    restore_service=
    recover=web

    mkdir -p -m 755 "$web_dir" || die 'Cannot prepare web directory.'
    cp -f "$src/public/"* "$web_dir/" &&
    sed "s/{{VERSION}}/$ver/g" "$src/public/index.html" > "$web_dir/index.html" &&
    for js in app.js config.js keenetic.js; do
        sed "s#'./config\.js'#'./config.js?v=$ver'#g; s#'./keenetic\.js'#'./keenetic.js?v=$ver'#g; s#'./protocols\.js'#'./protocols.js?v=$ver'#g" \
            "$src/public/$js" > "$web_dir/$js" || exit 1
    done &&
    printf '%s\n' "$ver" > "$web_dir/version" &&
    chmod 644 "$web_dir/"* &&
    install_file "$src/router/api.sh" "$web_dir/api.sh" 755 &&
    install_file "$src/router/kvn-link.sh" "$cli" 755 || die 'Cannot install updated files.'

    "$cli" install-hooks || die 'Cannot install Keenetic netfilter hook.'
    if [ "$new_dropin" = yes ]; then
        install_file "$src/router/90-kvn-link.conf" "$lighttpd_dropin" 644 || die 'Cannot install lighttpd drop-in.'
        /opt/sbin/lighttpd -t -f "$lighttpd_main" >/dev/null 2>&1 || die 'Invalid lighttpd configuration.'
        restore_service=stop
        if pidof lighttpd >/dev/null 2>&1; then restore_service=restart; fi
        "$lighttpd_service" restart >/dev/null 2>&1 || die 'Cannot restart lighttpd.'
    fi

    recover=
    "$cli" sync-policies </dev/null >/dev/null 2>&1 || :
    echo "KVN Link updated to v$ver"
}

# Устанавливает хук netfilter.d, чтобы Keenetic не стирал MASQUERADE при смене политик и правил
write_netfilter_hook() {
    hook_dir=${netfilter_hook%/*}
    if [ ! -d "$hook_dir" ]; then
        mkdir -p "$hook_dir" || return 1
        chmod 755 "$hook_dir" 2>/dev/null || true
    fi
    hook_tmp=$(mktemp "$hook_dir/.kvn-link.XXXXXX") || return 1
    cat <<'KVN_NETFILTER_HOOK' > "$hook_tmp" &&
#!/bin/sh
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin
[ "$type" = "iptables" ] && [ "$table" = "nat" ] || exit 0

if [ -x /opt/bin/kvn-link ]; then
    /opt/bin/kvn-link sync-policies --delay </dev/null >/dev/null 2>&1 &
fi

bin=/opt/bin/sing-box
pidfile=/opt/var/run/sing-box.pid
config=/opt/etc/sing-box/config.json
tuns=/opt/etc/init.d/S40tuns

[ -s "$pidfile" ] || exit 0
read -r pid < "$pidfile" || [ -n "$pid" ] || exit 0
case "$pid" in ''|*[!0-9]*) exit 0 ;; esac
[ "$pid" -gt 1 ] && [ -x "$bin" ] &&
    [ "$(readlink "/proc/$pid/exe")" = "$(readlink -f "$bin")" ] || exit 0
[ -f "$config" ] && [ -x "$tuns" ] && grep -q 'KVN_INTERFACES' "$tuns" || exit 0

for iface in $(jq -r '.inbounds[]? | select(.type == "tun") | .interface_name // empty' "$config" 2>/dev/null); do
    case "$iface" in
        opkgtun[0-9]*)
            ip link show dev "$iface" >/dev/null 2>&1 || continue
            iptables -t nat -C POSTROUTING -o "$iface" -j MASQUERADE 2>/dev/null ||
                iptables -t nat -A POSTROUTING -o "$iface" -j MASQUERADE
            ;;
    esac
done
KVN_NETFILTER_HOOK
    chmod 755 "$hook_tmp" &&
    mv -f "$hook_tmp" "$netfilter_hook" && return 0
    rm -f "$hook_tmp"
    return 1
}

# Собирает список интерфейсов opkgtun*, которыми управляет KVN Link
collect_managed_interfaces() {
    {
        if [ -f "$config" ] && [ -f "$tuns" ] && grep -Fq 'KVN_INTERFACES' "$tuns"; then
            jq -r '.inbounds[]? | select(.type == "tun") | .interface_name // empty' "$config" 2>/dev/null
        fi
        [ -r "$state/managed.interfaces" ] && cat "$state/managed.interfaces" 2>/dev/null
    } | grep -E '^opkgtun[0-9]+$' | sort -u
}

# Сохраняет однократную резервную копию исходных файлов до первого применения KVN Link
backup_initial_files() {
    [ -d "$state/backup" ] && return 0
    if [ -e "$config" ] || [ -e "$tuns" ] || [ -e "$service" ]; then
        mkdir -p "$state/backup" && chmod 700 "$state/backup" || return 1
        [ ! -e "$config" ] || cp -p "$config" "$state/backup/config.json" || return 1
        [ ! -e "$tuns" ] || cp -p "$tuns" "$state/backup/S40tuns" || return 1
        [ ! -e "$service" ] || cp -p "$service" "$state/backup/S99sing-box" || return 1
    fi
}

# Генерирует скрипт S99sing-box на стороне роутера (active или empty)
write_singbox_script() {
    dest=$1
    mode=${2:-active}
    if [ "$mode" = empty ]; then
        cat <<'KVN_SB_EMPTY' > "$dest"
#!/bin/sh
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin
TUNS=/opt/etc/init.d/S40tuns

case "$1" in
    start) exit 0 ;;
    stop|restart) [ -x "$TUNS" ] && "$TUNS" stop || exit 0 ;;
    status) echo 'sing-box is disabled (empty config)'; exit 1 ;;
    *) echo "Usage: $0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
KVN_SB_EMPTY
        return $?
    fi
    cat <<'KVN_SB_ACTIVE' > "$dest"
#!/bin/sh
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin
DAEMON=/opt/bin/sing-box
CONFIG=/opt/etc/sing-box/config.json
PIDFILE=/opt/var/run/sing-box.pid
LOGFILE=/opt/var/log/sing-box.log
TUNS=/opt/etc/init.d/S40tuns

is_running() {
    [ -s "$PIDFILE" ] &&
    read -r pid < "$PIDFILE" &&
    case "$pid" in
        ''|*[!0-9]*) return 1 ;;
        *) [ "$pid" -gt 1 ] && [ "$(readlink "/proc/$pid/exe")" = "$(readlink -f "$DAEMON")" ] ;;
    esac
}

start() {
    is_running && return 0
    "$DAEMON" check -c "$CONFIG" || return 1
    mkdir -p /opt/var/run /opt/var/log || return 1
    if [ -f "$LOGFILE" ] && [ "$(wc -c < "$LOGFILE" 2>/dev/null || echo 0)" -gt 524288 ]; then : > "$LOGFILE"; fi
    "$TUNS" start || return 1
    if ! start-stop-daemon -S -b -m -p "$PIDFILE" -x "$DAEMON" -- run -c "$CONFIG"; then
        "$TUNS" stop
        return 1
    fi
    sleep 1
    if ! is_running || ! "$TUNS" post-start; then
        echo 'sing-box or interface setup failed' >&2
        stop
        return 1
    fi
}

stop() {
    if is_running; then
        start-stop-daemon -K -p "$PIDFILE" -x "$DAEMON" -s TERM || return 1
        for wait in 1 2 3 4 5; do
            is_running || break
            sleep 1
        done
        is_running && return 1
    fi
    rm -f "$PIDFILE"
    "$TUNS" stop
}

case "$1" in
    start) start ;;
    stop) stop ;;
    restart) stop && start ;;
    status) if is_running; then echo "sing-box is running (PID $pid)"; else echo 'sing-box is stopped'; exit 1; fi ;;
    *) echo "Usage: $0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
KVN_SB_ACTIVE
}

# Генерирует скрипт S40tuns на стороне роутера из проверенного config.json и project.json
write_tuns_from_project() {
    cfg_src=$1
    dest=$2
    pfile=${KVN_LINK_PROJECT_FILE:-/opt/etc/kvn-link/project.json}
    rows=""
    if [ -s "$cfg_src" ]; then
        rows=$(jq -r '.inbounds[]? | select(.type == "tun") | [.interface_name, (.address[0] // ""), (.mtu // 1400)] | @tsv' "$cfg_src" 2>/dev/null |
        while IFS='	' read -r iface cidr mtu; do
            case "$iface" in opkgtun[0-9]*) ;; *) continue ;; esac
            idx=${iface#opkgtun}
            ip=${cidr%/*}
            prefix=${cidr#*/}
            case "$prefix" in ''|*[!0-9]*) prefix=30 ;; esac
            mask=$(awk -v p="$prefix" 'BEGIN {
                m = 0; for (i = 0; i < 32; i++) m = m * 2 + (i < p ? 1 : 0);
                printf "%d.%d.%d.%d", int(m/16777216)%256, int(m/65536)%256, int(m/256)%256, m%256;
            }')
            prio="auto"
            cname="OpkgTun$idx"
            if [ -r "$pfile" ]; then
                meta=$(jq -r --argjson i "$idx" 'first(.connections[]? | select((.type != "socks" or .socksTun == true) and .tunIndex == $i)) | [(.tunPriority // "auto"), (.name // "")] | @tsv' "$pfile" 2>/dev/null)
                if [ -n "$meta" ]; then
                    mprio=${meta%%	*}
                    mname=${meta#*	}
                    case "$mprio" in ''|auto) prio="auto" ;; *[!0-9]*) ;; *) [ "$mprio" -gt 0 ] 2>/dev/null && prio="$mprio" ;; esac
                    mname=$(printf '%s' "$mname" | tr -d '|"`$\r\n')
                    [ -n "$mname" ] && cname="$mname"
                fi
            fi
            printf 'OpkgTun%s|%s|%s|%s|%s|%s|%s\n' "$idx" "$iface" "$ip" "$mask" "$mtu" "$prio" "$cname"
        done)
    fi

    cat <<'KVN_TUNS_HEAD' > "$dest"
#!/bin/sh
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin

setup_interface() {
    /bin/ndmc -c "show interface $ndm" </dev/null >/dev/null 2>&1 || /bin/ndmc -c "interface $ndm" </dev/null || return 1
    /bin/ndmc -c "interface $ndm description \"$name\"" </dev/null &&
    /bin/ndmc -c "interface $ndm security-level public" </dev/null &&
    /bin/ndmc -c "interface $ndm ip address $address $mask" </dev/null &&
    /bin/ndmc -c "interface $ndm ip mtu $mtu" </dev/null &&
    /bin/ndmc -c "interface $ndm ip global $priority" </dev/null &&
    /bin/ndmc -c "interface $ndm up" </dev/null
}

setup_network() {
    for wait in 1 2 3 4 5; do
        ip link show dev "$iface" >/dev/null 2>&1 && break
        sleep 1
    done
    if ! ip link show dev "$iface" >/dev/null 2>&1; then
        echo "Interface $iface did not appear" >&2
        return 1
    fi
    sysctl -w "net.ipv4.conf.$iface.rp_filter=0" >/dev/null &&
    { iptables -t nat -C POSTROUTING -o "$iface" -j MASQUERADE 2>/dev/null ||
      iptables -t nat -A POSTROUTING -o "$iface" -j MASQUERADE; }
}

down_interface() {
    while iptables -t nat -C POSTROUTING -o "$iface" -j MASQUERADE 2>/dev/null; do
        iptables -t nat -D POSTROUTING -o "$iface" -j MASQUERADE || return 1
    done
    /bin/ndmc -c "interface $ndm down" </dev/null
}

case "$1" in
    start|post-start|stop) ;;
    *) echo "Usage: $0 {start|post-start|stop}" >&2; exit 2 ;;
esac

result=0
while IFS='|' read -r ndm iface address mask mtu priority name; do
    [ -n "$ndm" ] || continue
    case "$1" in
        start) setup_interface || exit 1 ;;
        post-start) setup_network || exit 1 ;;
        stop) down_interface || result=1 ;;
    esac
done <<'KVN_INTERFACES'
KVN_TUNS_HEAD
    [ -n "$rows" ] && printf '%s\n' "$rows" >> "$dest"
    cat <<'KVN_TUNS_TAIL' >> "$dest"
KVN_INTERFACES
exit "$result"
KVN_TUNS_TAIL
}

# Синхронизирует маршруты по умолчанию для политик Keenetic с нашими OpkgTun*
sync_policy_routes() (
    delay=no
    [ "${1:-}" = "--delay" ] && delay=yes

    lock_dir=${KVN_LINK_POLICY_LOCK:-/tmp/kvn-link-policy.lock}
    again_flag=${lock_dir}.again
    if ! mkdir "$lock_dir" 2>/dev/null; then
        old_pid=$(cat "$lock_dir/pid" 2>/dev/null)
        case "$old_pid" in ''|*[!0-9]*) old_pid= ;; esac
        if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
            : > "$again_flag" 2>/dev/null || :
            return 0
        fi
        rm -rf "$lock_dir" 2>/dev/null
        mkdir "$lock_dir" 2>/dev/null || return 0
    fi
    printf '%s\n' "$$" > "$lock_dir/pid" 2>/dev/null || :
    trap 'rm -rf "$lock_dir" 2>/dev/null' EXIT HUP INT TERM

    ndmc_bin=${KVN_LINK_NDMC:-/bin/ndmc}
    [ -x "$ndmc_bin" ] || return 0

    while :; do
        [ "$delay" = yes ] && sleep 1
        delay=yes

        managed_tmp=$(mktemp /tmp/.kvn-managed.XXXXXX) || break
        rc_tmp=$(mktemp /tmp/.kvn-rc.XXXXXX) || { rm -f "$managed_tmp"; break; }
        collect_managed_interfaces > "$managed_tmp"

        if [ -s "$managed_tmp" ] && "$ndmc_bin" -c 'show running-config' </dev/null > "$rc_tmp" 2>/dev/null; then
            actions=$(awk '
                FILENAME == ARGV[1] {
                    if ($1 ~ /^opkgtun[0-9]+$/) managed["OpkgTun" substr($1, 8)] = 1;
                    next;
                }
                $1 == "interface" && $2 ~ /^OpkgTun[0-9]+$/ { iface_present[$2] = 1; next }
                $1 == "ip" && $2 == "policy" && $3 != "" { policy = $3; next }
                $1 == "!" { policy = ""; next }
                policy != "" && $1 == "permit" && $2 == "global" && ($3 in managed) {
                    want[policy SUBSEP $3] = 1;
                    next;
                }
                $1 == "ip" && $2 == "route" && $3 == "default" {
                    iface = ""; pol = "";
                    for (i = 4; i <= NF; i++) {
                        if ($i ~ /^OpkgTun[0-9]+$/) iface = $i;
                        else if ($i ~ /^!.+/) pol = substr($i, 2);
                    }
                    if (iface != "" && pol != "" && (iface in managed)) have[pol SUBSEP iface] = 1;
                }
                END {
                    for (k in want) {
                        split(k, a, SUBSEP);
                        if ((a[2] in iface_present) && !(k in have)) print "+", a[2], a[1];
                    }
                    for (k in have) {
                        if (!(k in want)) {
                            split(k, a, SUBSEP);
                            print "-", a[2], a[1];
                        }
                    }
                }
            ' "$managed_tmp" "$rc_tmp")

            if [ -n "$actions" ]; then
                printf '%s\n' "$actions" | while IFS=' ' read -r op iface pol; do
                    [ -n "$iface" ] && [ -n "$pol" ] || continue
                    if [ "$op" = "+" ]; then
                        "$ndmc_bin" -c "ip route default $iface !$pol" </dev/null >/dev/null 2>&1
                    elif [ "$op" = "-" ]; then
                        "$ndmc_bin" -c "no ip route default $iface !$pol" </dev/null >/dev/null 2>&1
                    fi
                done
                "$ndmc_bin" -c 'system configuration save' </dev/null >/dev/null 2>&1 || :
            fi
        fi

        rm -f "$managed_tmp" "$rc_tmp"
        if [ -e "$again_flag" ]; then
            rm -f "$again_flag" 2>/dev/null
            continue
        fi
        break
    done
)

default_wan() {
    ip -4 route show table main default | awk '$1 == "default" {
        metric=0; dev=""; via="";
        for (i=2; i<NF; i++) {
            if ($i=="metric") metric=$(i+1)+0;
            if ($i=="dev") dev=$(i+1);
            if ($i=="via") via=$(i+1);
        }
        if (!found || metric < best) { found=1; best=metric; primary=dev " " via }
    } END { if (found) print primary }'
}

prepare_router_config() {
    candidate_config=$work/config.json
    jq -r '.inbounds[]? | select(.type == "tun") | . as $tun | .address[]? | [$tun.interface_name, .] | @tsv' "$candidate_config" > "$work/requested" ||
        die 'Cannot read OpkgTun interfaces from config.json.'

    ip -o -4 addr show > "$work/addrs" || die 'Cannot read IPv4 addresses. Install ip-full in Entware.'

    collect_managed_interfaces > "$work/managed"

    jq -r '.inbounds[]? | select(.type == "tun") | .interface_name' "$candidate_config" | sort -u > "$work/requested-names"
    : > "$work/keep-interfaces"
    cp "$work/requested-names" "$work/keep-interfaces" 2>/dev/null || :
    project_file=${KVN_LINK_PROJECT_FILE:-/opt/etc/kvn-link/project.json}
    if [ -r "$project_file" ]; then
        jq -r '.connections[]? | select((.type != "socks" or .socksTun == true) and .tunIndex != null) | "opkgtun\(.tunIndex)"' "$project_file" >> "$work/keep-interfaces" 2>/dev/null || :
    fi
    sort -u "$work/keep-interfaces" > "$work/keep.uniq" && mv "$work/keep.uniq" "$work/keep-interfaces"

    : > "$work/removed-interfaces"
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        if ! grep -Fqx "$name" "$work/keep-interfaces"; then
            printf 'OpkgTun%s\n' "${name#opkgtun}" >> "$work/removed-interfaces"
        fi
    done < "$work/managed"

    if [ -s "$work/requested" ]; then
        awk -F '\t' '$1 !~ /^opkgtun[0-9]+$/ || $2 !~ /^[0-9.]+\/[0-9]+$/ {exit 1}' "$work/requested" ||
            die 'The bundle contains an unsupported OpkgTun interface or address.'

        names=$(/bin/ndmc -c 'show running-config' </dev/null) || die 'Cannot read Keenetic interfaces.'
        printf '%s\n' "$names" | awk '$1 == "interface" && tolower($2) ~ /^opkgtun[0-9]+$/ { print tolower($2) }' > "$work/ndm-names"
        ip -o link show > "$work/links" && ip -o -4 route show table main > "$work/routes" ||
            die 'Cannot read the live interfaces and routes. Install ip-full in Entware.'

        awk -F ': ' '{ name=$2; sub(/@.*/, "", name); print name }' "$work/links" > "$work/link-names"
        cat "$work/ndm-names" "$work/link-names" > "$work/taken"
        : > "$work/new-interfaces"
        while IFS= read -r name; do
            if grep -Fqx "$name" "$work/taken"; then
                grep -Fqx "$name" "$work/managed" || die "Interface $name is already used by another configuration. Choose a free number."
            else
                printf 'OpkgTun%s\n' "${name#opkgtun}" >> "$work/new-interfaces"
            fi
        done < "$work/requested-names"

        {
            awk '$3 == "inet" {
                name=$2; sub(/@.*/, "", name);
                print name, ($4 ~ /\// ? $4 : $4 "/32");
                if ($5 == "peer" && $6 ~ /^[0-9.]+(\/[0-9]+)?$/) print name, ($6 ~ /\// ? $6 : $6 "/32");
            }' "$work/addrs"
            awk '$1 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(\/[0-9]+)?$/ {
                for (i=2; i<NF; i++) if ($i=="dev") print $(i+1), ($1 ~ /\// ? $1 : $1 "/32")
            }' "$work/routes"
        } > "$work/network"
        if ! awk '
            function ip_number(ip, parts) { split(ip, parts, "."); return ((parts[1]*256+parts[2])*256+parts[3])*256+parts[4] }
            function net_size(cidr, parts, prefix) { split(cidr, parts, "/"); prefix = (parts[2] == "" ? 32 : parts[2] + 0); return 2 ^ (32 - prefix) }
            function net_start(cidr, size) { size=net_size(cidr); return int(ip_number(cidr)/size)*size }
            FILENAME == ARGV[1] { managed[$1]=1; next }
            FILENAME == ARGV[2] {
                if (!($1 in managed)) { n++; iface[n]=$1; subnet[n]=$2; first[n]=net_start($2); end[n]=first[n]+net_size($2)-1 }
                next
            }
            {
                start=net_start($2); last=start+net_size($2)-1;
                for (i=1; i<=n; i++) if (first[i]<=last && start<=end[i]) {
                    printf "%s (%s) overlaps %s (%s). Choose a different IPv4/CIDR.\n", $1, $2, iface[i], subnet[i];
                    exit 1;
                }
            }
        ' "$work/managed" "$work/network" "$work/requested" >&2; then exit 1; fi
    fi

    if jq -e 'any(.inbounds[]?; .type == "socks" and ((.tag|startswith("kvn-link-socks-")) or (.tag|startswith("kvn-route-socks-"))))' "$candidate_config" >/dev/null; then
        lan_device=${KVN_LINK_LAN_DEVICE:-${KVN_ROUTE_LAN_DEVICE:-br0}}
        lan_ip=$(awk -v dev="$lan_device" '$2==dev && $3=="inet" && / scope global/ && !/ secondary / {
            split($4, address, "/"); print address[1]; exit
        }' "$work/addrs")
        [ -n "$lan_ip" ] || die "No primary LAN IPv4 address on $lan_device. Set KVN_LINK_LAN_DEVICE to the home bridge device if it uses another name."
        jq --arg lan "$lan_ip" '(.inbounds[] | select(.type == "socks" and ((.tag|startswith("kvn-link-socks-")) or (.tag|startswith("kvn-route-socks-")))) | .listen) = $lan' \
            "$candidate_config" > "$work/config.lan.json" && mv "$work/config.lan.json" "$candidate_config" || die 'Cannot configure the Keenetic SOCKS5 address.'
        printf 'SOCKS5 LAN address: %s\n' "$lan_ip"
    fi
}

apply_staged() {
    sh -n "$work/S40tuns" && sh -n "$work/S99sing-box" || die 'An init script has a syntax error.'
    backup_initial_files || die 'Cannot create initial backup.'
    prepare_router_config
    "$bin" check -c "$work/config.json" || die 'The bundle is incompatible with the installed core.'
    wan_before=
    if [ -s "$work/requested" ]; then wan_before=$(default_wan); fi

    save_file "$config" "$work/old-config"
    save_file "$tuns" "$work/old-tuns"
    save_file "$service" "$work/old-service"
    stop_current
    recover=bundle
    install_file "$work/config.json" "$config" 600 &&
    install_file "$work/S40tuns" "$tuns" 755 &&
    install_file "$work/S99sing-box" "$service" 755 || die 'Cannot replace the active bundle.'
    "$service" start || {
        "$service" stop || true
        die 'The new bundle failed to start.'
    }
    if [ -n "$wan_before" ] && [ "$(default_wan)" != "$wan_before" ]; then
        "$service" stop || true
        die 'The primary IPv4 default route changed. Restoring the previous configuration.'
    fi
    if [ -s "$work/removed-interfaces" ]; then
        while IFS= read -r ndm_name; do
            [ -n "$ndm_name" ] || continue
            /bin/ndmc -c "no interface $ndm_name" </dev/null >/dev/null 2>&1 || true
        done < "$work/removed-interfaces"
    fi
    if [ -s "$work/new-interfaces" ] || [ -s "$work/removed-interfaces" ] || [ -s "$work/requested" ]; then
        /bin/ndmc -c "system configuration save" </dev/null >/dev/null 2>&1 || true
    fi
    mkdir -p "$state" 2>/dev/null
    cp "$work/keep-interfaces" "$state/managed.interfaces" 2>/dev/null || true
    write_netfilter_hook || die 'Cannot install Keenetic netfilter hook.'
    sync_policy_routes || :
    recover=
    echo 'Configuration applied.'
}

apply_project() {
    [ -s "$1" ] || die 'Specify the staged config.json file.'
    [ -x "$bin" ] || die 'Install sing-box with update first.'
    mkdir -p "${config%/*}" "${service%/*}" || die 'Cannot create the config directories.'
    cp "$1" "$work/config.json" || die 'Cannot stage config.json'
    write_tuns_from_project "$work/config.json" "$work/S40tuns" || die 'Cannot build S40tuns.'
    write_singbox_script "$work/S99sing-box" active || die 'Cannot build S99sing-box.'
    apply_staged
}

apply_empty() {
    mkdir -p "${config%/*}" "${service%/*}" "$state" || die 'Cannot create directories.'
    backup_initial_files || die 'Cannot create initial backup.'
    collect_managed_interfaces > "$work/managed"
    : > "$work/keep-interfaces"
    project_file=${KVN_LINK_PROJECT_FILE:-/opt/etc/kvn-link/project.json}
    if [ -r "$project_file" ]; then
        jq -r '.connections[]? | select((.type != "socks" or .socksTun == true) and .tunIndex != null) | "opkgtun\(.tunIndex)"' "$project_file" 2>/dev/null |
            grep -E '^opkgtun[0-9]+$' | sort -u > "$work/keep-interfaces" || :
    fi
    : > "$work/removed-interfaces"
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        if ! grep -Fqx "$name" "$work/keep-interfaces"; then
            printf 'OpkgTun%s\n' "${name#opkgtun}" >> "$work/removed-interfaces"
        fi
    done < "$work/managed"

    write_tuns_from_project /dev/null "$work/S40tuns" &&
    write_singbox_script "$work/S99sing-box" empty || die 'Cannot build empty service scripts.'
    sh -n "$work/S40tuns" && sh -n "$work/S99sing-box" || die 'Generated script has a syntax error.'

    save_file "$config" "$work/old-config"
    save_file "$tuns" "$work/old-tuns"
    save_file "$service" "$work/old-service"
    stop_current
    recover=bundle
    rm -f "$config" &&
    install_file "$work/S40tuns" "$tuns" 755 &&
    install_file "$work/S99sing-box" "$service" 755 || die 'Cannot apply empty configuration.'
    if [ -s "$work/removed-interfaces" ]; then
        while IFS= read -r ndm_name; do
            [ -n "$ndm_name" ] || continue
            /bin/ndmc -c "no interface $ndm_name" </dev/null >/dev/null 2>&1 || true
        done < "$work/removed-interfaces"
        /bin/ndmc -c "system configuration save" </dev/null >/dev/null 2>&1 || true
    fi
    cp "$work/keep-interfaces" "$state/managed.interfaces" 2>/dev/null || true
    write_netfilter_hook || die 'Cannot install Keenetic netfilter hook.'
    sync_policy_routes || :
    recover=
    echo 'Services stopped and empty configuration applied.'
}

apply_bundle() {
    [ -f "$1" ] || die 'Specify the exported TAR file.'
    [ -x "$bin" ] || die 'Install sing-box with update first.'
    mkdir -p "${config%/*}" "${service%/*}" || die 'Cannot create the config directories.'
    for member in config.json S40tuns S99sing-box; do
        tar -xOf "$1" "$member" > "$work/$member" || die "Missing file in archive: $member"
        [ -s "$work/$member" ] || die "Empty file in archive: $member"
    done
    apply_staged
}

apply_dir() {
    [ -d "$1" ] || die 'Specify the staged directory.'
    [ -x "$bin" ] || die 'Install sing-box with update first.'
    mkdir -p "${config%/*}" "${service%/*}" || die 'Cannot create the config directories.'
    for member in config.json S40tuns S99sing-box; do
        [ -s "$1/$member" ] || die "Missing or empty file: $member"
        cp "$1/$member" "$work/$member" || die "Cannot stage $member"
    done
    apply_staged
}

case "$1" in
    check)
        release "${2:-latest}"
        if [ -x "$bin" ]; then "$bin" version | sed -n '1p'; else echo 'sing-box is not installed'; fi
        printf '%s\n' "$archive" "$digest" "$url"
        ;;
    update) lock; update "${2:-latest}" ;;
    self-update) lock; self_update "${2:-latest}" ;;
    rollback-core) lock; replace_core "$state/sing-box.previous" '' ;;
    apply) lock; apply_bundle "${2:-}" ;;
    apply-dir) lock; apply_dir "${2:-}" ;;
    apply-project) lock; apply_project "${2:-}" ;;
    apply-empty) lock; apply_empty ;;
    install-hooks) write_netfilter_hook || die 'Cannot install Keenetic netfilter hook.' ;;
    sync-policies) sync_policy_routes "${2:-}" ;;
    *) die "Usage: $0 {check [vX.Y.Z]|update [vX.Y.Z]|self-update [ref]|rollback-core|apply bundle.tar|apply-dir dir|apply-project config.json|apply-empty|install-hooks|sync-policies [--delay]}" ;;
esac
