#!/bin/sh
# Ручной установщик KVN Link из распакованного архива kvn-link-router.tar.gz на Keenetic Entware.
set -e
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -d /opt/etc ] || { echo 'ERROR: Entware (/opt) is required.' >&2; exit 1; }
[ -d "$here/www" ] && [ -f "$here/www/api.sh" ] || { echo 'Run this script from the extracted kvn-link-router directory.' >&2; exit 1; }

if [ ! -c /dev/net/tun ]; then
    echo 'WARNING: /dev/net/tun not found. Ensure TUN support is enabled in KeeneticOS.' >&2
fi
if ! iptables -t nat -L POSTROUTING >/dev/null 2>&1; then
    echo 'WARNING: Netfilter NAT (Xtables-addons) is missing.' >&2
    echo '  In Keenetic Web UI install component: Netfilter kernel modules (Xtables-addons).' >&2
fi

missing=""
command -v curl >/dev/null 2>&1 || missing="$missing curl"
command -v jq >/dev/null 2>&1 || missing="$missing jq"
command -v tar >/dev/null 2>&1 || missing="$missing tar"
ip -V >/dev/null 2>&1 || missing="$missing ip-full"
[ -x /opt/sbin/lighttpd ] || missing="$missing lighttpd"
[ -f /opt/etc/lighttpd/conf.d/30-cgi.conf ] || missing="$missing lighttpd-mod-cgi"
[ -f /opt/etc/lighttpd/conf.d/30-rewrite.conf ] || missing="$missing lighttpd-mod-rewrite"
[ -f /opt/etc/lighttpd/conf.d/30-setenv.conf ] || missing="$missing lighttpd-mod-setenv"

if [ -n "$missing" ]; then
    echo "==> Missing Entware packages:$missing"
    if opkg update && opkg install $missing; then
        :
    else
        echo "ERROR: Install required Entware packages manually: opkg update && opkg install$missing" >&2
        exit 1
    fi
else
    echo '==> All required Entware packages (including lighttpd + CGI/rewrite/setenv) are already present.'
fi

echo '==> Installing KVN Link files (preserving existing settings and sing-box configs)...'
mkdir -p /opt/share/www/kvn-link /opt/etc/kvn-link /opt/var/run/kvn-link/sessions /opt/bin
chmod 700 /opt/etc/kvn-link /opt/var/run/kvn-link /opt/var/run/kvn-link/sessions

cp -f "$here/www/"* /opt/share/www/kvn-link/
chmod 644 /opt/share/www/kvn-link/*
chmod 755 /opt/share/www/kvn-link/api.sh

cp -f "$here/kvn-link.sh" /opt/bin/kvn-link
chmod 755 /opt/bin/kvn-link

dropin=/opt/etc/lighttpd/conf.d/90-kvn-link.conf
dropin_bak=""
if [ -f "$dropin" ]; then
    dropin_bak=/tmp/90-kvn-link.conf.bak.$$
    cp "$dropin" "$dropin_bak"
    echo '==> Existing 90-kvn-link.conf preserved (not overwritten).'
else
    cp "$here/90-kvn-link.conf" "$dropin"
    chmod 644 "$dropin"
fi

if ! /opt/sbin/lighttpd -t -f /opt/etc/lighttpd/lighttpd.conf >/dev/null 2>&1; then
    echo 'ERROR: lighttpd configuration test failed — rolling back 90-kvn-link.conf.' >&2
    if [ -n "$dropin_bak" ]; then mv -f "$dropin_bak" "$dropin"; else rm -f "$dropin"; fi
    exit 1
fi
[ -z "$dropin_bak" ] || rm -f "$dropin_bak"

if [ ! -x /opt/bin/sing-box ] || ! /opt/bin/sing-box version 2>/dev/null | grep -q '\-lx\.'; then
    echo '==> Installing sing-box-lx core...'
    /opt/bin/kvn-link update || echo 'WARNING: sing-box-lx not installed. Run later: /opt/bin/kvn-link update'
fi

echo '==> Reloading Entware lighttpd...'
/opt/etc/init.d/S80lighttpd restart

port=$(awk -F'==' '/\$SERVER\["socket"\]/{ gsub(/[^0-9]/,"",$2); print $2; exit }' "$dropin")
[ -n "$port" ] || port=2026
lan_ip=$(ip -o -4 addr show dev br0 2>/dev/null | awk '$3=="inet" && / scope global/ { split($4, a, "/"); print a[1]; exit }')
[ -n "$lan_ip" ] || lan_ip='<router-ip>'
ver=$(cat /opt/share/www/kvn-link/version 2>/dev/null || echo '0.2.0')
echo "Done! KVN Link v$ver is running at: http://$lan_ip:$port"
