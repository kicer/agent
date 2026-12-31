#!/bin/sh
# WiFi 状态指示灯：关联到 AP 时橙色 LED 常亮，断开则灭。
# 用 /etc/init.d/wifi-led 托管，开机自启；不依赖 timer 触发器（本机的 timer 实测不闪）。

LED=/sys/class/leds/gl-ar150:orange:wlan
IFACE=wlan0
LOG="WiFiLED"

check() {
    if iw dev "$IFACE" link 2>/dev/null | grep -q '^Connected to'; then
        [ "$(cat $LED/trigger 2>/dev/null | grep -o '\[[a-z0-9-]*\]')" = "[default-on]" ] || \
            echo default-on > "$LED/trigger"
    else
        [ "$(cat $LED/trigger 2>/dev/null | grep -o '\[[a-z0-9-]*\]')" = "[none]" ] || \
            echo none > "$LED/trigger"
    fi
}

case "$1" in
    start)
        check
        logger -t "$LOG" "started"
        ;;
    check)
        check
        ;;
    stop)
        echo none > "$LED/trigger" 2>/dev/null
        logger -t "$LOG" "stopped"
        ;;
    *)
        echo "Usage: $0 {start|check|stop}"
        exit 1
        ;;
esac
