import { hasTun, interfaceName, isConnectionEnabled } from './config.js';

export function buildTunScript(connections) {
  const rows = connections.filter(c => isConnectionEnabled(c) && hasTun(c)).map(connection => {
    const ndm = interfaceName(connection.tunIndex);
    const [address, prefix] = connection.tunAddress.split('/');
    const bits = (2 ** 32 - 2 ** (32 - Number(prefix))) >>> 0;
    const mask = [24, 16, 8, 0].map(shift => (bits >>> shift) & 255).join('.');
    return `${ndm}|${ndm.toLowerCase()}|${address}|${mask}|${connection.tunMtu}|${connection.tunPriority}|${connection.name}`;
  });

  return `#!/bin/sh
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin

setup_interface() {
    /bin/ndmc -c "show interface $ndm" </dev/null >/dev/null 2>&1 || /bin/ndmc -c "interface $ndm" </dev/null || return 1
    /bin/ndmc -c "interface $ndm description \\"$name\\"" </dev/null &&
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
${rows.join('\n')}
KVN_INTERFACES
exit "$result"
`;
}

export const singBoxScript = `#!/bin/sh
PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin
DAEMON=/opt/bin/sing-box
CONFIG=/opt/etc/sing-box/config.json
PIDFILE=/opt/var/run/sing-box.pid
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
    LOGFILE=/opt/var/log/sing-box.log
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
`;
