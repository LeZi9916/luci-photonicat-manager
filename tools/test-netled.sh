#!/bin/sh
# 测试 watcher 的状态切换逻辑（不依赖浏览器）

echo "=== 1) 配置：ping 不可达主机（模拟断网） ==="
uci set pcat-netled.settings.enabled='1'
uci set pcat-netled.settings.mode='ping'
uci set pcat-netled.settings.host='192.0.2.1'
uci set pcat-netled.settings.interval='2'
uci set pcat-netled.settings.up_on='1000'; uci set pcat-netled.settings.up_off='0'; uci set pcat-netled.settings.up_repeat='0'
uci set pcat-netled.settings.down_on='0';   uci set pcat-netled.settings.down_off='0'; uci set pcat-netled.settings.down_repeat='0'
uci commit pcat-netled

/etc/init.d/pcat-netled restart
sleep 6
echo "--- process ---"
pgrep -af pcat-netled || echo "NOT running"
echo "--- log ---"
logread -e pcat-netled | tail -3

echo "=== 2) 切到可达主机（模拟恢复） ==="
uci set pcat-netled.settings.host='223.5.5.5'
uci commit pcat-netled
/etc/init.d/pcat-netled restart
sleep 6
echo "--- log ---"
logread -e pcat-netled | tail -4
