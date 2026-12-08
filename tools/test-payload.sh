#!/bin/sh
# 用替身 ubus 记录 watcher 实际发送的 LED 参数

mkdir -p /tmp/fakebin
cat > /tmp/fakebin/ubus <<'EOF'
#!/bin/sh
echo "ubus $*" >> /tmp/ubus-calls.log
exit 0
EOF
chmod 755 /tmp/fakebin/ubus

run_case() {
	label="$1"
	rm -f /tmp/ubus-calls.log
	PATH=/tmp/fakebin:$PATH /usr/libexec/pcat-netled &
	pid=$!
	sleep 4
	kill "$pid" 2>/dev/null
	wait "$pid" 2>/dev/null
	echo "--- $label ---"
	if [ -f /tmp/ubus-calls.log ]; then cat /tmp/ubus-calls.log; else echo "(no call)"; fi
}

uci set pcat-netled.settings.interval='2'

uci set pcat-netled.settings.host='223.5.5.5'
uci commit pcat-netled
run_case "connected (expect up pattern 1000/0/0)"

uci set pcat-netled.settings.host='192.0.2.1'
uci commit pcat-netled
run_case "disconnected (expect down pattern 0/0/0)"

rm -rf /tmp/fakebin /tmp/ubus-calls.log
