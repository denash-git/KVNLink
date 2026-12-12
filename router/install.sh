#!/bin/sh
# Установщик KVN Link с GitHub для Keenetic Entware.
# Использование:
#   opkg update && opkg install curl && curl -Ls "https://raw.githubusercontent.com/denash-git/KVNLink/main/router/install.sh" | sh

set -e
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin

REPO=${1:-${KVN_LINK_REPO:-denash-git/KVNLink}}
REF=${2:-${KVN_LINK_REF:-main}}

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
}

check_kernel
ensure_packages

tmp=$(mktemp -d /tmp/kvn-link-install.XXXXXX)
trap 'rm -rf "$tmp"' EXIT

url="https://github.com/$REPO/archive/refs/heads/$REF.tar.gz"
case "$REF" in v[0-9]*) url="https://github.com/$REPO/archive/refs/tags/$REF.tar.gz" ;; esac

echo "==> Downloading $url..."
curl -fsSL -o "$tmp/src.tar.gz" "$url"
tar -xzf "$tmp/src.tar.gz" -C "$tmp"
src=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)
[ -f "$src/package.json" ] && [ -d "$src/public" ] && [ -f "$src/router/api.sh" ] || { echo 'Invalid repository archive.' >&2; exit 1; }

ver=$(jq -r '.version // "0.2.0"' "$src/package.json")

echo '==> Installing KVN Link (preserving existing settings and sing-box configs)...'
mkdir -p /opt/share/www/kvn-link /opt/etc/kvn-link /opt/var/run/kvn-link/sessions /opt/bin
chmod 700 /opt/etc/kvn-link /opt/var/run/kvn-link /opt/var/run/kvn-link/sessions

cp -f "$src/public/"* /opt/share/www/kvn-link/
sed "s/{{VERSION}}/$ver/g" "$src/public/index.html" > /opt/share/www/kvn-link/index.html
for js in app.js config.js keenetic.js; do
    sed "s#'./config\.js'#'./config.js?v=$ver'#g; s#'./keenetic\.js'#'./keenetic.js?v=$ver'#g; s#'./protocols\.js'#'./protocols.js?v=$ver'#g" \
        "$src/public/$js" > "/opt/share/www/kvn-link/$js"
done
printf '%s\n' "$ver" > /opt/share/www/kvn-link/version
chmod 644 /opt/share/www/kvn-link/*

cp -f "$src/router/api.sh" /opt/share/www/kvn-link/api.sh
chmod 755 /opt/share/www/kvn-link/api.sh

cp -f "$src/router/kvn-link.sh" /opt/bin/kvn-link
chmod 755 /opt/bin/kvn-link
/opt/bin/kvn-link install-hooks || echo 'WARNING: Could not install Keenetic netfilter hook.' >&2

dropin=/opt/etc/lighttpd/conf.d/90-kvn-link.conf
dropin_bak=""
if [ -f "$dropin" ]; then
    dropin_bak="$tmp/90-kvn-link.conf.bak"
    cp "$dropin" "$dropin_bak"
    echo '==> Existing 90-kvn-link.conf preserved (not overwritten).'
else
    cp "$src/router/90-kvn-link.conf" "$dropin"
    chmod 644 "$dropin"
fi

if ! /opt/sbin/lighttpd -t -f /opt/etc/lighttpd/lighttpd.conf >/dev/null 2>&1; then
    echo 'ERROR: lighttpd configuration test failed — rolling back 90-kvn-link.conf.' >&2
    if [ -n "$dropin_bak" ]; then cp "$dropin_bak" "$dropin"; else rm -f "$dropin"; fi
    exit 1
fi

if [ ! -x /opt/bin/sing-box ] || ! /opt/bin/sing-box version 2>/dev/null | grep -q '\-lx\.'; then
    echo '==> Installing sing-box-lx core...'
    /opt/bin/kvn-link update || echo 'WARNING: Could not install sing-box-lx automatically. Run: /opt/bin/kvn-link update'
fi

echo '==> Reloading Entware lighttpd...'
/opt/etc/init.d/S80lighttpd restart

port=$(awk -F'==' '/\$SERVER\["socket"\]/{ gsub(/[^0-9]/,"",$2); print $2; exit }' "$dropin")
[ -n "$port" ] || port=2026
lan_ip=$(ip -o -4 addr show dev br0 2>/dev/null | awk '$3=="inet" && / scope global/ { split($4, a, "/"); print a[1]; exit }')
[ -n "$lan_ip" ] || lan_ip='<router-ip>'
echo "Done! KVN Link v$ver is running at: http://$lan_ip:$port"
