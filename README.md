# luci-app-photonicat-manager

LuCI 组件，配合 [photonicat-openwrt-daemon](https://github.com/LeZi9916/photonicat-openwrt-daemon)
使用。该守护进程通过 rpcd exec 插件 `/usr/libexec/rpcd/pcat` 暴露 ubus 对象 `pcat`。

## 功能

1. **状态概览页新增“设备”分类**（`admin/status/overview`）
   显示电池电压、电池可用百分比、供电来源、充电器电压、主板温度、PMU 固件版本、
   充电自启状态与下一个定时事件。

2. **顶栏“状态”下新增“设备管理”**（`admin/status/photonicat`），按 tab 覆盖守护进程
   当前提供的全部功能：

| Tab | ubus 方法 |
|---|---|
| 概览 | `pmu_status`、`pmu_fw_version_get` |
| 定时开关机 | `schedule_power_event_get`、`schedule_power_event_set` |
| 充电自启 | `charger_on_auto_start_get`、`charger_on_auto_start_set` |
| 网络指示灯 | `net_status_led_set`（手动图案与连通性跟随） |
| CPU 调度 | `cpu_scheduler_status_get`、`cpu_scheduler_config_get`、`cpu_scheduler_config_set`、`cpu_scheduler_enable_set` |
| 温度管理 | `cpu_thermal_config_get`、`cpu_thermal_config_set` |

### CPU 调度与温度管理界面

两个 tab 的开关就是勾选框本身，没有单独的「启用/禁用」按钮，而且它只是一个表单字段：勾上
只把参数区展开，点「保存」才连同参数一起发给守护进程。调度器启用前有二次确认——它会接管
内核调速器、可能把核心下线，并提高内核被动温度阈值。设备不支持接管时开关不能再打开，并在
开关旁说明原因（无频率域 / 调速器不可写 / 调速策略无 `scaling_setspeed` / 内核不提供
userspace 调速器）；已经接管的情况下仍然可以关掉，不会因为设备能力读不出来而卡在接管状态。

只读的实时状态与能力表都放在设置上方，先看现状再改参数。参数区只在勾选框打开时显示，
关掉后整块隐藏；保存按钮单独占一行，参数区收起时也看得见。保存时先写参数再接管，守护进程
一接管就按新参数跑；关闭时参数区已经收起，只释放接管，不会因为草稿不合法而被挡住。

参数区按守护进程 `CpuSchedulerOptionsValidator` 的范围做前端校验；超出范围的数值由守护进程
钳制，保存后会回读生效值显示出来。温度曲线同样以守护进程为准：温度严格递增、上限不高于上一
点、最多 8 点这几条前端先拦；曲线里写着的频率/核心数超出范围时**不拦**，守护进程会用
`Math.Clamp` 钳进去（见 `ThermalCurve.TryParse`），保存后回读就能看到实际生效值。设备上生效
的 `MaxFreqKHz` 常常低于设备最高频率，而曲线里通常写的就是设备最高频率，前端硬拦会让这类
本来合法的配置根本存不下去。

温度管理的开关和曲线一起走 `cpu_thermal_config_set`。守护进程拒绝 `KernelThermal=Raise` 与
关闭并存的组合，所以关掉曲线时内核阈值处理一并回到 `Keep`——曲线不生效时由内核按自己的阈值
调速。关闭时提交的是守护进程当前生效的其余参数，而不是表单里的草稿，这样即使曲线改坏了也
照样能关掉。

启用调度器由 `cpu_scheduler_enable_set` 完成，守护进程把选择写进
`/etc/pcat-manager-cpu.conf`；守护进程异常退出时由 `/usr/libexec/pcat-cpu-restore`
看门狗还原内核状态。新增的 6 个 ubus 方法需要 ACL 授权，**升级后要重新登录**才生效。

### 网络指示灯界面

两种模式互斥，顶部二选一，底部一个「保存并应用」：

| 模式 | 行为 |
|---|---|
| 手动图案 | 选一个预设或填 on/off/repeat，保存时把图案发给 PMU，并停掉跟随服务 |
| 跟随连通性 | 后台服务按连通性切换图案，保存时写 UCI 并重启服务 |

每个图案都带一个实时预览：一盏按图案闪烁的灯加一条同步高亮的时间轴。
预览按 1 个 PMU 时间单位 = 1 ms 估算，只表达图案形状，不是真实速度；
有限次闪烁最多画 12 次，超过时在文案里注明。

「跟随连通性」下另有后台服务状态区，显示当前连通性、判定方式、最近心跳
和图案是否已生效。这来自 watcher 写的状态文件（见下）。

### 网络指示灯跟随连通性

PMU 自行执行闪烁图案，所以“有网亮、断网灭”只需要在**状态变化时**推送一次新图案。
这必须由后台服务完成——浏览器关闭后依然要生效，因此本包附带一个小服务：

| 文件 | 作用 |
|---|---|
| `/etc/init.d/pcat-netled` | procd 服务，仅在配置中 `enabled=1` 时启动 |
| `/usr/libexec/pcat-netled` | 轮询连通性并在状态变化时调用 `net_status_led_set` |
| `/etc/config/pcat-netled` | 配置文件（conffile，升级不覆盖） |

三种判定方式：

| `mode` | 判定 | 说明 |
|---|---|---|
| `ping` | 目标主机 ICMP 可达 | 默认，最贴近“真的能上网” |
| `route` | 存在默认路由 | 最省流量，不产生探测流量 |
| `interface` | 指定 netifd 接口 `up` | 只关心某条链路时使用 |

注意本机实测 `network.interface.wan` 为 `up=false` 而实际经 `usb0` 上网，所以默认用
`ping` 而非接口状态。状态切换会写一条 syslog（`logger -t pcat-netled`），便于排查。

### 状态文件

watcher 每轮检测后都会重写 `/tmp/run/pcat-netled.json`：

```json
{
  "state": "up",
  "mode": "ping",
  "target": "223.5.5.5",
  "interval": 10,
  "applied": 1,
  "on_time": 1000,
  "off_time": 0,
  "repeat": 0,
  "checked": 1700000000,
  "pid": 1234
}
```

- `applied` 为 0 表示守护进程还没接受图案，watcher 会在下一轮重试。
- `checked` 每轮都更新，界面据此判断服务是否还活着；`stop_service` 会删除该文件。
- 路径用 `/tmp/run` 而不是 `/var/run`：rpcd 会用 `realpath()` 复核 `file` ACL，
  而 `/var/run` 是指向 `/tmp/run` 的符号链接。
- 读取它需要 ACL 里的 `file` 权限，**升级后要重新登录**才生效。


## 目录结构

```
htdocs/luci-static/resources/photonicat.js              ubus 封装与常量
htdocs/luci-static/resources/view/photonicat/manager.js 设备管理页
htdocs/luci-static/resources/view/status/include/15_photonicat.js
                                                         概览页“设备”分类
root/usr/share/luci/menu.d/luci-app-photonicat-manager.json  菜单
root/usr/share/rpcd/acl.d/luci-app-photonicat-manager.json   ACL
po/zh_Hans/photonicat-manager.po                        简体中文翻译
tools/check-i18n.py                                     翻译覆盖率检查
tools/check-netled-watcher.py                           watcher 结构与逻辑检查
tools/test-led-logic.js                                 LED 图案边界值测试
tools/test-cpu-logic.js                                 CPU 调度与温度曲线纯逻辑边界值测试
Makefile                                                OpenWrt 构建
build_packages.py                                       独立打包（ipk + apk）
```

概览页分类由 LuCI 的 `view/status/index.js` 自动发现：它列出
`/www/luci-static/resources/view/status/include/` 下所有 `*.js` 并按文件名排序，
因此 `15_photonicat.js` 落在“状态”（`10_system.js`）之后、“内存”（`20_memory.js`）之前。
该机制在 OpenWrt 19.07 至 master 上完全一致。

## 与守护进程的约定

- `charge-percentage` 被放大了 100 倍（`8500` 表示 85.00%），电压单位为毫伏。
- `pmu_status` 的时间字段单位是分钟级的比较位，daemon 按
  `年 > 月 > 日 > 星期 > 时 > 分` 的优先级求值；UI 的“重复”下拉与之一一对应。
- 星期位以 bit 0 表示周日。
- 定时时间按设备本地时区输入，daemon 以 UTC 存储并在读取时换算回本地时间。
- daemon 对不存在的日期会静默回退到 2000-01-01 并丢失时与分，因此保存前在
  前端拦截非法日期。
- `schedule_power_event_set` 是整表覆盖写入，最多保留 6 条开机与 6 条关机事件。
- 频率单位为 kHz，电压单位为微伏，温度为摄氏度。
- `ewma_alpha` / `trend_beta` 是小数（rpcd 签名声明为 Double），必须以小数形式发送。
  LuCI 默认走 uhttpd 的 ubus 插件，JSON 数字原样传递；只有回退到 Lua 端点时数字才会被
  强转成整数，因此保存后界面总是回读生效值，被截断的数值会立刻显示出来。
- `cpu_scheduler_config_set` 与 `cpu_thermal_config_set` 各自只应用收到的键，两个方法对应
  配置文件里互不重叠的 `[Scheduler]` 与 `[Thermal]` 小节；界面因此总是发送各自那组键的全部
  字段，避免未发送的键被漏掉。
- setter 的应答是 `ok`（1/0）与 `error`（拒绝原因），`ok` 为 0 表示守护进程拒绝并保持原状。

## 安装

依赖 `luci-base`、`luci-mod-status`，以及已安装并运行的 `photonicat-manager`。

opkg：

```sh
opkg install luci-app-photonicat-manager_1.0.0_all.ipk
```

apk-tools：

```sh
apk add --allow-untrusted luci-app-photonicat-manager-1.0.0.apk
```

安装后刷新页面即可看到“设备”分类与“设备管理”菜单项。ACL 文件在登录时由 rpcd
读取；若已登录的会话看不到菜单，重新登录即可。

## 构建

在 OpenWrt 构建树中：

```sh
make package/luci-app-photonicat-manager/compile V=s
```

不依赖构建树时，使用仓库自带的打包脚本（仅需 Python 3.9+ 标准库）：

```sh
python3 build_packages.py --version 1.0.0 --out dist --verify
```

该脚本同时产出 `ipk`（OpenWrt 的 gzip tar 布局，非 `ar` 布局）与 `apk`
（两个拼接的 gzip 段）。`apk` 在 `PATH` 中时用 `apk mkpkg` 打包，否则使用内置写入器。

## 已验证与未验证

已验证（`node` / `python` 可直接运行）：

- 三个 JS 文件通过 `node --check` 语法检查，JSON 文件可解析。
- `node tools/test-led-logic.js`：51 项 LED 图案与预设映射的边界值检查。
- `node tools/test-cpu-logic.js`：62 项 CPU 调度与温度曲线的边界值检查，覆盖频率/核心数
  展示、电压表校验、接管判定顺序、曲线解析与序列化的往返，以及表单读取。
- `python tools/check-netled-watcher.py`：71 项 watcher 结构与数值清洗检查。
- `python tools/check-i18n.py`：290 条界面字符串全部有中文翻译，无废弃条目、无重复 msgid；
  新增的 CPU 调度与温度管理文案同样纳入该检查覆盖范围。
- 两种包格式的结构、成员列表与 `datahash` 自洽。

另在真实的 Photonicat（OpenWrt 25.02.0，`pcat-manager` 0.2.0）上装了 1.4.0 实测过：

- 页面渲染正常：两个 tab 的只读区在设置上方，参数区随勾选框显隐。
- 勾选开关只展开参数，不发任何请求：`ubus call pcat cpu_scheduler_status_get` 仍是旧值，
  `/etc/pcat-manager-cpu.conf` 的 md5 不变。
- 点保存后才生效：调度器在 `schedutil` / `userspace` 之间来回切换，关闭后内核恢复原设置；
  确认框选“取消”时一个字节都没写。
- 温度关闭时 `KernelThermal` 自动落到 `Keep`，内核 passive trip 回到默认 75 °C；重新打开并
  选 `Raise` 后 trip 变成 90 °C（`/sys/class/thermal/*/trip_point_1_temp`）。
- 测完把配置恢复到安装前的状态，`/etc/pcat-manager-cpu.conf` 的 md5 与备份一致。

这一项是人工操作，没有对应的脚本；真机截图留在本地 `docs/shots/`，不入库。

未验证：

- 网络指示灯预览动画的观感与「跟随连通性」的实机表现（只做了只读查看，没有切换图案）。
- watcher 在设备上的完整验证（`tools/test-netled.sh` 需要 POSIX shell）。
- 状态文件读取在真机 ACL 下的实际效果。
- 设备上的 `apk add`（`opkg install` 已在上面验证过）。
- 内置 apk 写入器产物的实际安装（与 daemon 仓库相同，仅做了结构校验）。
