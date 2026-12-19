#!/bin/sh
# Установщик KVN Link с GitHub для Keenetic Entware.
# Использование:
#   opkg update && opkg install curl && curl -Ls "https://raw.githubusercontent.com/denash-git/KVNLink/main/router/install.sh" | sh

set -e
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin

REPO=${1:-${KVN_LINK_REPO:-denash-git/KVNLink}}
REF=${2:-${KVN_LINK_REF:-latest}}
service=/opt/etc/init.d/S80lighttpd
main_conf=/opt/etc/lighttpd/lighttpd.conf
port_conf=/opt/etc/lighttpd/conf.d/20-kvn-link-port.conf
pending=$port_conf.pending
new_server=no

if [ ! -d /opt/etc ]; then
    echo 'ERROR: Entware (/opt) not found. Install Entware on your Keenetic first.' >&2
    exit 1
fi

check_kernel() {
    if [ ! -c /dev/net/tun ]; then
        echo 'WARNING: /dev/net/tun not found. Ensure TUN support is enabled in KeeneticOS.' >&2
    fi
    if ! iptables -t nat -L POSTROUTING >/dev/null 2>&1; then
        echo 'WARNING: Netfilter NAT (Xtables-addons) is missing.' >&2
        echo '  In Keenetic Web UI open: Management -> System settings -> Component options' >&2
        echo '  and install "Netfilter kernel modules (Xtables-addons)".' >&2
    fi
}

ensure_packages() {
    missing=""
    command -v curl >/dev/null 2>&1 || missing="$missing curl"
    command -v jq >/dev/null 2>&1 || missing="$missing jq"
    command -v tar >/dev/null 2>&1 || missing="$missing tar"
    ip -V >/dev/null 2>&1 || missing="$missing ip-full"

    if [ -x /opt/sbin/lighttpd ]; then
        echo '==> Using existing Entware lighttpd (zero extra web daemon).'
    else
        new_server=yes
        echo 'NOTE: lighttpd not found — will install lightweight lighttpd + modules.'
        missing="$missing lighttpd"
    fi
    [ -f /opt/etc/lighttpd/conf.d/30-cgi.conf ] || missing="$missing lighttpd-mod-cgi"
    [ -f /opt/etc/lighttpd/conf.d/30-rewrite.conf ] || missing="$missing lighttpd-mod-rewrite"
    [ -f /opt/etc/lighttpd/conf.d/30-setenv.conf ] || missing="$missing lighttpd-mod-setenv"

    if [ -n "$missing" ]; then
        echo "==> Installing missing Entware packages:$missing"
        opkg update
        opkg install $missing
    fi

    if [ "$new_server" = yes ]; then
        # Match only Entware's binary when Keenetic WebDAV is also running.
        sed -i 's|^PROCS=lighttpd$|PROCS=/opt/sbin/lighttpd|' "$service"
        # opkg packages survive a failed installation. Remember who installed them.
        if [ ! -e "$port_conf" ]; then : > "$pending"; fi
    fi
}

check_kernel
ensure_packages

tmp=$(mktemp -d /tmp/kvn-link-install.XXXXXX)
trap 'rm -rf "$tmp"' EXIT

base="https://github.com/$REPO"
case "$REF" in
    latest) url="$base/releases/latest/download/kvn-link-router.tar.gz" ;;
    v0.2.[0-9]|v0.2.1[0-5]) url="$base/archive/refs/tags/$REF.tar.gz" ;;
    v[0-9]*) url="$base/releases/download/$REF/kvn-link-router.tar.gz" ;;
    *) url="$base/archive/refs/heads/$REF.tar.gz" ;;
esac

echo "==> Downloading $url..."
curl -fsSL --retry 2 --connect-timeout 10 --max-time 120 -o "$tmp/src.tar.gz" "$url"
tar -xzf "$tmp/src.tar.gz" -C "$tmp"
src=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)
[ -f "$src/package.json" ] && [ -d "$src/public" ] && [ -f "$src/router/api.sh" ] || { echo 'Invalid repository archive.' >&2; exit 1; }

ver=$(jq -er '.version' "$src/package.json")
case "$REF" in
    v[0-9]*) [ "v$ver" = "$REF" ] || { echo "Expected $REF, got v$ver." >&2; exit 1; } ;;
esac

web=/opt/share/www/kvn-link
cli=/opt/bin/kvn-link
hook=${KVN_LINK_NETFILTER_HOOK:-/opt/etc/ndm/netfilter.d/99-kvn-link.sh}
dropin=/opt/etc/lighttpd/conf.d/90-kvn-link.conf
restore_service=
added_port=no

restore_path() {
    if [ -e "$backup/$1" ]; then
        mv -f "$backup/$1" "$2"
    else
        rm -f "$2"
    fi
}

rollback() {
    trap - EXIT HUP INT TERM
    set +e
    echo 'Restoring the previous KVN Link installation.' >&2
    restored=yes
    rm -rf "$web" || restored=no
    if [ -d "$backup/web" ] && [ ! -e "$web" ]; then
        mv "$backup/web" "$web" || restored=no
    fi
    restore_path cli "$cli" || restored=no
    restore_path hook "$hook" || restored=no
    if [ "$new_dropin" = yes ]; then rm -f "$dropin" || restored=no; fi
    if [ "$added_port" = yes ]; then rm -f "$port_conf" || restored=no; fi
    if [ -n "$restore_service" ]; then
        "$service" "$restore_service" || echo 'WARNING: Cannot restore lighttpd state.' >&2
    fi
    for dir in $new_dirs; do rmdir "$dir" 2>/dev/null || :; done
    if [ "$restored" = yes ]; then
        rm -rf "$tmp"
    else
        echo "Recovery incomplete. Backup retained at $backup" >&2
    fi
    exit 1
}

echo '==> Installing KVN Link (preserving existing settings and sing-box configs)...'
backup=$tmp/backup
mkdir -m 700 "$backup"
if [ -L "$web" ] || { [ -e "$web" ] && [ ! -d "$web" ]; }; then
    echo "Expected a web directory at $web" >&2
    exit 1
fi
[ ! -e "$web" ] || cp -a "$web" "$backup/web"
[ ! -e "$cli" ] || cp -a "$cli" "$backup/cli"
[ ! -e "$hook" ] || cp -a "$hook" "$backup/hook"
new_dropin=yes
if [ -f "$dropin" ]; then new_dropin=no; fi
# Remove only directories created by this installation, and only if still empty.
new_dirs=
for dir in /opt/etc/kvn-link /var/run/kvn-link /var/run/kvn-link/sessions /opt/var/lib/kvn-link; do
    if [ ! -d "$dir" ]; then new_dirs="$dir $new_dirs"; fi
done
trap rollback EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$web" /opt/etc/kvn-link /var/run/kvn-link/sessions /opt/bin
chmod 700 /opt/etc/kvn-link /var/run/kvn-link /var/run/kvn-link/sessions

cp -f "$src/public/"* "$web/"
sed "s/{{VERSION}}/$ver/g" "$src/public/index.html" > "$web/index.html"
for js in app.js config.js keenetic.js; do
    sed "s#'./config\.js'#'./config.js?v=$ver'#g; s#'./keenetic\.js'#'./keenetic.js?v=$ver'#g; s#'./protocols\.js'#'./protocols.js?v=$ver'#g" \
        "$src/public/$js" > "$web/$js"
done
printf '%s\n' "$ver" > "$web/version"
chmod 644 "$web/"*

cp -f "$src/router/api.sh" "$web/api.sh"
chmod 755 "$web/api.sh"

cp -f "$src/router/kvn-link.sh" "$cli"
chmod 755 "$cli"
"$cli" install-hooks

if [ "$new_dropin" = no ]; then
    echo '==> Existing 90-kvn-link.conf preserved (not overwritten).'
else
    cp "$src/router/90-kvn-link.conf" "$dropin"
    chmod 644 "$dropin"
fi

port=$(awk -F'==' '/\$SERVER\["socket"\]/{ gsub(/[^0-9]/,"",$2); print $2; exit }' "$dropin")
[ -n "$port" ] || port=2026
lan_ip=$(ip -o -4 addr show dev br0 2>/dev/null | awk '$3=="inet" && / scope global/ { split($4, a, "/"); print a[1]; exit }')

# The socket in 90-kvn-link.conf alone leaves lighttpd's default listener on 80.
# Set the default early so later packages (e.g. 80-nfqws.conf) can override it.
if [ -f "$pending" ] && [ ! -e "$port_conf" ] && ! pidof /opt/sbin/lighttpd >/dev/null 2>&1; then
    /opt/sbin/lighttpd -p -f "$main_conf" > "$tmp/effective.conf"
    if ! grep -Eq '^[[:space:]]*server\.port[[:space:]]*=' "$tmp/effective.conf"; then
        added_port=yes
        printf 'server.port := %s\n' "$port" > "$port_conf"
        chmod 644 "$port_conf"
    fi
fi

if ! /opt/sbin/lighttpd -tt -f "$main_conf"; then
    echo 'ERROR: lighttpd configuration test failed.' >&2
    exit 1
fi

echo '==> Reloading Entware lighttpd...'
restore_service=stop
if pidof /opt/sbin/lighttpd >/dev/null 2>&1; then restore_service=restart; fi
"$service" restart

panel_ready() {
    curl --noproxy '*' -fsS --max-time 3 "http://$1:$port/api/session" 2>/dev/null |
        jq -e --arg ver "$ver" '.version == $ver and .mode == "keenetic" and .authenticated == false' >/dev/null 2>&1
}

ready=no
for attempt in 1 2 3 4 5; do
    if panel_ready 127.0.0.1 || { [ -n "$lan_ip" ] && panel_ready "$lan_ip"; }; then
        ready=yes
        break
    fi
    sleep 1
done
if [ "$ready" != yes ]; then
    echo "ERROR: KVN Link API unavailable on port $port. Check lighttpd ports and CGI settings." >&2
    exit 1
fi

if [ ! -x /opt/bin/sing-box ] || ! /opt/bin/sing-box version 2>/dev/null | grep -q '\-lx\.'; then
    echo '==> Installing sing-box-lx core...'
    "$cli" update
fi

trap 'rm -rf "$tmp"' EXIT
trap - HUP INT TERM
[ ! -f "$pending" ] || rm -f "$pending"

[ -n "$lan_ip" ] || lan_ip='<router-ip>'
echo "Done! KVN Link v$ver is running at: http://$lan_ip:$port"
