'use strict';
'require view';
'require ui';
'require dom';
'require poll';
'require uci';
'require rpc';
'require fs';
'require photonicat';

/*
 * 设备管理页：按 tab 覆盖 pcat 守护进程当前提供的全部功能。
 *
 *   概览        只读，PMU 状态与固件版本（随轮询刷新）
 *   定时开关机  schedule_power_event_get / _set
 *   充电自启    charger_on_auto_start_get / _set
 *   网络指示灯  net_status_led_set
 *   CPU 调度    cpu_scheduler_status_get / _config_get / _config_set / _enable_set
 *   温度管理    cpu_thermal_config_get / _set
 *
 * 所有数据都来自 ubus 对象 `pcat`，页面本身不使用 UCI，因此这里用
 * view.extend() 手工绘制 tab，而不是 form.Map()。每个可写 tab 都只调用
 * 自己的 ubus 方法，互不影响。
 *
 * CPU 调度与温度管理把开关做成勾选框本身：勾上只展开参数区，点保存才连同参数
 * 一起调用守护进程；参数区随勾选框显隐，只读的状态与能力表都在设置上方。
 *
 * tab 栏自行绘制并切换显隐，不依赖主题内部的 ui.tabs 实现，
 * 只复用主题已知的 cbi-tab 类名以保持外观一致。
 */

/* ---------- 通用小工具 ---------- */

function pad2(n) {
	return (n < 10 ? '0' : '') + n;
}

/* 守护进程返回的百分比被放大了 100 倍。 */
function formatPercentage(scaled) {
	var value = parseInt(scaled, 10);

	if (isNaN(value))
		return '?';

	return '%.2f %%'.format(value / 100);
}

function formatVoltage(millivolts) {
	var value = parseInt(millivolts, 10);

	if (isNaN(value))
		return '?';

	return '%.3f V'.format(value / 1000);
}

function formatTemperature(celsius) {
	var value = parseInt(celsius, 10);

	if (isNaN(value))
		return '?';

	return '%d °C'.format(value);
}

function formatDuration(seconds) {
	var value = parseInt(seconds, 10);

	if (isNaN(value))
		return '?';

	if (value < 0)
		return _('expired');

	var h = Math.floor(value / 3600),
	    m = Math.floor((value % 3600) / 60),
	    s = value % 60;

	if (h > 0)
		return '%d:%s:%s'.format(h, pad2(m), pad2(s));

	return '%s:%s'.format(pad2(m), pad2(s));
}

function formatDateTime(entry) {
	return '%04d-%s-%s %s:%s'.format(
		entry.year, pad2(entry.month), pad2(entry.day),
		pad2(entry.hour), pad2(entry.minute));
}

function dayNames(dowBits) {
	var names = [];

	for (var i = 0; i < photonicat.days.length; i++)
		if (dowBits & photonicat.days[i][0])
			names.push(photonicat.days[i][1]);

	return names.length ? names.join(', ') : _('none');
}

function scheduleMode(entry) {
	var bits = entry.enableBits;

	if ((bits & photonicat.bits.year) != 0)
		return _('once, on the configured date');

	if ((bits & photonicat.bits.month) != 0)
		return _('yearly, on the configured day');

	if ((bits & photonicat.bits.day) != 0)
		return _('monthly, on the configured day');

	if ((bits & photonicat.bits.dow) != 0)
		return _('weekly, on the selected weekdays');

	if ((bits & photonicat.bits.hour) != 0)
		return _('daily, at the configured time');

	return _('every hour, at the configured minute');
}

function notice(text, kind) {
	return E('div', { 'class': 'alert-message ' + (kind || 'info') }, text);
}

function daemonUnavailable() {
	return notice(
		_('The pcat daemon did not answer. Check that pcat-manager is running and that the ubus object "pcat" exists.'),
		'warning');
}

function numberInput(value, attrs) {
	return E('input', Object.assign({
		'type': 'number',
		'class': 'cbi-input-text',
		'value': value
	}, attrs || {}));
}

/* 只读的两列信息表格。 */
function infoRows(pane, rows) {
	var cells = {},
	    table = E('table', { 'class': 'table' });

	for (var i = 0; i < rows.length; i++) {
		cells[rows[i][0]] = E('span', {}, '?');

		table.appendChild(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, [ rows[i][1] ]),
			E('td', { 'class': 'td left' }, [ cells[rows[i][0]] ])
		]));
	}

	pane.appendChild(table);

	return cells;
}

/* ---------- 网络指示灯：连通性跟随 ---------- */

var NETLED_CONFIG = 'pcat-netled';
var NETLED_SECTION = 'settings';

/*
 * 由 /usr/libexec/pcat-netled 每轮检测后重写的心跳文件，init.d 在停服时删除。
 * 读取它需要 ACL 中的 file 权限；升级后要重新登录才会生效。
 */
var NETLED_STATE_FILE = '/tmp/run/pcat-netled.json';

var callSetInitAction = rpc.declare({
	object: 'luci',
	method: 'setInitAction',
	params: [ 'name', 'action' ],
	expect: { result: false }
});

/* 读不到（服务未运行、无权限、文件尚未生成）时返回 null。 */
function readNetLedState() {
	return L.resolveDefault(fs.read(NETLED_STATE_FILE), null).then(function(text) {
		if (text == null)
			return null;

		var state;

		try {
			state = JSON.parse(text);
		}
		catch (err) {
			console.error('photonicat: unparsable watcher state', err);
			return null;
		}

		return (state != null && typeof(state) == 'object') ? state : null;
	});
}

/* 图案预设：键、标签、on、off、repeat。 */
var LED_PRESETS = [
	[ 'off',    _('Off'),               0,    0,    0 ],
	[ 'solid',  _('Solid on'),          1000, 0,    0 ],
	[ 'slow',   _('Slow blink'),        500,  500,  0 ],
	[ 'fast',   _('Fast blink'),        100,  100,  0 ],
	[ 'triple', _('Blink three times'), 200,  200,  3 ]
];

function presetValues(key) {
	for (var i = 0; i < LED_PRESETS.length; i++)
		if (LED_PRESETS[i][0] == key)
			return LED_PRESETS[i];

	return LED_PRESETS[1];
}

/* 取某个预设的 [on, off, repeat] 三元组。 */
function presetTriple(key) {
	var preset = presetValues(key);

	return [ preset[2], preset[3], preset[4] ];
}

/*
 * 把配置里的三元组还原成某个预设的键；不匹配任何预设时返回 null。
 * 返回 null 而不是“常亮”，是为了让界面能如实表示“这是自定义图案”，
 * 而不是把 0/0/0 这类不匹配的组合错误地高亮成常亮。
 */
function presetByValues(on, off, repeat) {
	for (var i = 0; i < LED_PRESETS.length; i++)
		if (LED_PRESETS[i][2] == on && LED_PRESETS[i][3] == off && LED_PRESETS[i][4] == repeat)
			return LED_PRESETS[i][0];

	return null;
}

/* ---------- tab 容器 ---------- */

function TabGroup(tabs) {
	this.tabs = tabs;
	this.active = tabs.length ? tabs[0].name : null;
	this.containers = {};
	this.buttons = {};
}

TabGroup.prototype.render = function() {
	var self = this,
	    bar = E('ul', { 'class': 'cbi-tabmenu' }),
	    panes = E('div', { 'class': 'cbi-section' }),
	    tasks = [];

	for (var i = 0; i < this.tabs.length; i++) {
		var tab = this.tabs[i];

		/*
		 * 用闭包保留本次循环的 name，避免所有按钮共用同一个变量。
		 *
		 * 主题的样式挂在 `.cbi-tabmenu > li > a` 上，并且激活态与非激活态
		 * 由这一对类名区分：`cbi-tab` 是当前 tab，`cbi-tab-disabled` 是其余
		 * tab（见 ui.tabs.initTabGroup）。只切换 `active` 类拿不到非激活样式，
		 * 因为主题把它写成了 `.cbi-tabmenu > .cbi-tab-disabled`。
		 */
		(function(self, name, title) {
			var button = E('li', { 'class': 'cbi-tab-disabled', 'data-tab': name },
				E('a', { 'href': '#' }, title));

			button.addEventListener('click', function(ev) {
				ev.preventDefault();
				self.activate(name);
			});

			self.buttons[name] = button;
			bar.appendChild(button);
		})(this, tab.name, tab.title);

		var pane = E('div', {
			'class': 'cbi-tab-container',
			'data-tab': tab.name,
			'data-tab-title': tab.title,
			'style': 'display:none'
		});

		if (tab.description)
			pane.appendChild(E('div', { 'class': 'cbi-tab-descr' }, tab.description));

		this.containers[tab.name] = pane;
		panes.appendChild(pane);

		/*
		 * 同步调用各 tab 的 render()，这样它们挂到 pane 上的刷新函数
		 * 在 render() 返回时就已经可用；首轮加载的 promise 单独收集，
		 * 单个 tab 失败不影响其他 tab。
		 */
		try {
			tasks.push(Promise.resolve(tab.render(pane)).catch(function(err) {
				console.error('photonicat: tab ' + tab.name + ' failed to load', err);
			}));
		}
		catch (err) {
			console.error('photonicat: tab ' + tab.name + ' failed to render', err);
		}
	}

	this.node = E('div', { 'class': 'cbi-map' }, [
		E('h2', { 'name': 'content' }, _('Device Management')),
		bar,
		panes
	]);

	this.activate(this.active);
	this.ready = Promise.all(tasks);

	return this.node;
};

TabGroup.prototype.activate = function(name) {
	this.active = name;

	for (var key in this.containers) {
		var active = (key == name);

		this.containers[key].style.display = active ? '' : 'none';
		this.containers[key].setAttribute('data-tab-active', active ? 'true' : 'false');

		if (this.buttons[key]) {
			/* 主题靠这对类名区分激活与非激活样式。 */
			this.buttons[key].classList.toggle('cbi-tab', active);
			this.buttons[key].classList.toggle('cbi-tab-disabled', !active);
		}
	}
};

TabGroup.prototype.container = function(name) {
	return this.containers[name];
};

/* ---------- 概览 tab ---------- */

function renderOverview(pane) {
	var message = E('div');

	var cells = infoRows(pane, [
		[ 'batteryVoltage', _('Battery Voltage') ],
		[ 'chargePercentage', _('Battery Percentage') ],
		[ 'chargerVoltage', _('Charger Voltage') ],
		[ 'powerSource', _('Power Source') ],
		[ 'boardTemperature', _('Board Temperature') ],
		[ 'firmwareVersion', _('PMU Firmware Version') ]
	]);

	pane.insertBefore(message, pane.firstChild);

	var scheduleBox = E('div', {}, E('em', {}, _('Loading…')));

	pane.appendChild(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Power Schedule')),
		scheduleBox
	]));

	var renderSchedule = function(schedule) {
		if (!schedule.length)
			return E('em', {}, _('No power events are configured.'));

		var list = E('table', { 'class': 'table' });

		list.appendChild(E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Action')),
			E('th', { 'class': 'th' }, _('Time')),
			E('th', { 'class': 'th' }, _('Repeat')),
			E('th', { 'class': 'th' }, _('Weekdays')),
			E('th', { 'class': 'th' }, _('State'))
		]));

		for (var i = 0; i < schedule.length; i++) {
			var entry = schedule[i];

			list.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, entry.action ? _('Power on') : _('Shut down')),
				E('td', { 'class': 'td' }, formatDateTime(entry)),
				E('td', { 'class': 'td' }, scheduleMode(entry)),
				E('td', { 'class': 'td' }, dayNames(entry.dowBits)),
				E('td', { 'class': 'td' }, entry.enabled ? _('enabled') : _('disabled'))
			]));
		}

		return list;
	};

	/* 供轮询复用的刷新函数。 */
	pane.photonicatRefresh = function() {
		return Promise.all([
			photonicat.readStatus(),
			photonicat.readFirmwareVersion(),
			photonicat.readSchedule()
		]).then(function(res) {
			var status = res[0];

			if (status == null) {
				dom.content(message, daemonUnavailable());
			}
			else {
				dom.content(message, E([]));

				dom.content(cells.batteryVoltage, formatVoltage(status['battery-voltage']));
				dom.content(cells.chargePercentage, formatPercentage(status['charge-percentage']));
				dom.content(cells.chargerVoltage, formatVoltage(status['charger-voltage']));
				dom.content(cells.powerSource,
					(parseInt(status['on-battery'], 10) != 0) ? _('Battery') : _('Charger'));
				dom.content(cells.boardTemperature, formatTemperature(status['board-temperature']));
			}

			dom.content(cells.firmwareVersion, res[1] ? res[1] : _('unknown'));
			dom.content(scheduleBox, renderSchedule(res[2]));
		});
	};

	return pane.photonicatRefresh();
}

/* ---------- 定时开关机 tab ---------- */

/*
 * 守护进程一次接受最多 6 条开机和 6 条关机事件，并且整表覆盖写入。
 * 这里用两个可增删的表格分别编辑两类事件，保存时合并成一个列表发送。
 */
function renderSchedule(pane) {
	var message = E('div');
	var bodies = {};

	pane.appendChild(message);

	var readEntries = function(kind) {
		var rows = bodies[kind].querySelectorAll('tr.cbi-section-table-row'),
		    result = [],
		    invalid = null;

		for (var i = 0; i < rows.length; i++) {
			var row = rows[i],
			    dowBits = 0;

			row.querySelectorAll('input[data-dow]').forEach(function(box) {
				if (box.checked)
					dowBits |= parseInt(box.getAttribute('data-dow'), 10);
			});

			var entry = {
				action: (kind == 'powerOn'),
				enabled: row.querySelector('input[data-enabled]').checked,
				enableBits: parseInt(row.querySelector('select').value, 10),
				year: parseInt(row.querySelector('input[data-field=year]').value, 10),
				month: parseInt(row.querySelector('input[data-field=month]').value, 10),
				day: parseInt(row.querySelector('input[data-field=day]').value, 10),
				hour: parseInt(row.querySelector('input[data-field=hour]').value, 10),
				minute: parseInt(row.querySelector('input[data-field=minute]').value, 10),
				dowBits: dowBits
			};

			/*
			 * 守护进程把日期按本地时区换算成 UTC，遇到不存在的日期会
			 * 静默回退到 2000-01-01 并丢掉时与分，因此先在这里拦截。
			 */
			var probe = new Date(entry.year, entry.month - 1, entry.day);

			if (isNaN(entry.year) || isNaN(entry.month) || isNaN(entry.day) ||
			    isNaN(entry.hour) || isNaN(entry.minute) ||
			    entry.hour < 0 || entry.hour > 23 ||
			    entry.minute < 0 || entry.minute > 59 ||
			    probe.getFullYear() != entry.year ||
			    probe.getMonth() + 1 != entry.month ||
			    probe.getDate() != entry.day) {
				invalid = entry;
				break;
			}

			/*
			 * 守护进程对 `enabled` 为 0 的条目会清空分钟位，并且
			 * PmuManager 只对启用的关机条目求值；保留这些行可以让
			 * 用户暂时停用某条事件而不必删除它。
			 */
			result.push(entry);
		}

		return { entries: result, invalid: invalid };
	};

	var buildRow = function(kind, entry) {
		var defaults = {
			enabled: true,
			enableBits: photonicat.bits.dow,
			year: new Date().getFullYear(),
			month: 1,
			day: 1,
			hour: 0,
			minute: 0,
			dowBits: 0
		};

		entry = Object.assign(defaults, entry || {});

		/*
		 * 模式只取分钟位以外的比较字段，并按守护进程 Matches() 的优先级
		 * 归一为单一模式：年 > 月 > 日 > 星期 > 时 > 仅分钟。守护进程可能
		 * 存有多个位同时置位的掩码，此时高优先级的那一个决定实际行为。
		 */
		var raw = entry.enableBits & ~photonicat.bits.minute,
		    mode = 0;

		if (raw & photonicat.bits.year)
			mode = photonicat.bits.year;
		else if (raw & photonicat.bits.month)
			mode = photonicat.bits.month;
		else if (raw & photonicat.bits.day)
			mode = photonicat.bits.day;
		else if (raw & photonicat.bits.dow)
			mode = photonicat.bits.dow;
		else if (raw & photonicat.bits.hour)
			mode = photonicat.bits.hour;

		var dayBoxes = photonicat.days.map(function(day) {
			return E('label', { 'style': 'margin-right:8px;white-space:nowrap' }, [
				E('input', {
					'type': 'checkbox',
					'data-dow': day[0],
					'checked': (entry.dowBits & day[0]) ? '' : null
				}),
				' ', day[1]
			]);
		});

		return E('tr', { 'class': 'tr cbi-section-table-row' }, [
			E('td', { 'class': 'td' }, E('input', {
				'type': 'checkbox',
				'data-enabled': '1',
				'checked': entry.enabled ? '' : null
			})),
			E('td', { 'class': 'td' }, E('select', { 'class': 'cbi-input-select' }, [
				E('option', { 'value': photonicat.bits.year, 'selected': (mode == photonicat.bits.year) ? '' : null }, _('Once')),
				E('option', { 'value': photonicat.bits.month, 'selected': (mode == photonicat.bits.month) ? '' : null }, _('Yearly')),
				E('option', { 'value': photonicat.bits.day, 'selected': (mode == photonicat.bits.day) ? '' : null }, _('Monthly')),
				E('option', { 'value': photonicat.bits.dow, 'selected': (mode == photonicat.bits.dow) ? '' : null }, _('Weekly')),
				E('option', { 'value': photonicat.bits.hour, 'selected': (mode == photonicat.bits.hour) ? '' : null }, _('Daily')),
				E('option', { 'value': 0, 'selected': (mode == 0) ? '' : null }, _('Hourly'))
			])),
			E('td', { 'class': 'td' }, E('div', { 'style': 'display:flex;gap:4px;flex-wrap:wrap' }, [
				numberInput(entry.year, { 'data-field': 'year', 'min': 2000, 'max': 2099, 'style': 'width:5em' }),
				numberInput(entry.month, { 'data-field': 'month', 'min': 1, 'max': 12, 'style': 'width:4em' }),
				numberInput(entry.day, { 'data-field': 'day', 'min': 1, 'max': 31, 'style': 'width:4em' }),
				numberInput(entry.hour, { 'data-field': 'hour', 'min': 0, 'max': 23, 'style': 'width:4em' }),
				numberInput(entry.minute, { 'data-field': 'minute', 'min': 0, 'max': 59, 'style': 'width:4em' })
			])),
			E('td', { 'class': 'td' }, E('div', {}, dayBoxes)),
			E('td', { 'class': 'td nowrap cbi-section-actions' },
				E('button', {
					'class': 'cbi-button cbi-button-remove',
					'click': function(ev) {
						ev.target.closest('tr').remove();
					}
				}, _('Delete')))
		]);
	};

	var buildSection = function(kind, title) {
		var body = E('tbody');

		bodies[kind] = body;

		var table = E('table', { 'class': 'table cbi-section-table' }, [
			E('thead', {}, E('tr', { 'class': 'tr cbi-section-table-titles' }, [
				E('th', { 'class': 'th' }, _('Enabled')),
				E('th', { 'class': 'th' }, _('Repeat')),
				E('th', { 'class': 'th' }, _('Year / Month / Day / Hour / Minute')),
				E('th', { 'class': 'th' }, _('Weekdays')),
				E('th', { 'class': 'th cbi-section-actions' })
			])),
			body
		]);

		var add = function(entry) {
			if (body.querySelectorAll('tr.cbi-section-table-row').length >= photonicat.maxEventsPerAction) {
				dom.content(message, notice(
					_('At most %d events of this kind are kept by the daemon.').format(photonicat.maxEventsPerAction),
					'warning'));
				return;
			}

			body.appendChild(buildRow(kind, entry));
		};

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, title),
			table,
			E('div', { 'class': 'cbi-section-create' },
				E('button', {
					'class': 'cbi-button cbi-button-add',
					'click': function() { add(null) }
				}, _('Add')))
		]);
	};

	pane.appendChild(buildSection('powerOff', _('Scheduled Shutdowns')));
	pane.appendChild(buildSection('powerOn', _('Scheduled Power-ons')));

	pane.appendChild(E('div', { 'class': 'cbi-page-actions' },
		E('button', {
			'class': 'cbi-button cbi-button-save important',
			'click': ui.createHandlerFn(this, function() {
				var on = readEntries('powerOn'),
				    off = readEntries('powerOff'),
				    invalid = on.invalid || off.invalid;

				if (invalid != null) {
					dom.content(message, notice(
						_('The date %04d-%02d-%02d %02d:%02d does not exist. Correct it before saving.')
							.format(invalid.year, invalid.month, invalid.day, invalid.hour, invalid.minute),
						'error'));
					return;
				}

				var list = on.entries.concat(off.entries).map(photonicat.buildScheduleEntry);

				return photonicat.setSchedule(list).then(function(res) {
					dom.content(message, res.ok
						? notice(_('The power schedule was saved.'), 'success')
						: notice(_('Failed to save the power schedule.'), 'error'));
				});
			})
		}, _('Save'))));

	pane.appendChild(E('div', { 'class': 'cbi-section-descr' },
		_('Times are evaluated in the local time zone of the device and stored in UTC by the daemon. A shutdown is handled by the daemon itself, a power-on is forwarded to the PMU, which can power the device up again while it is off.')));

	return photonicat.readSchedule().then(function(list) {
		for (var i = 0; i < list.length; i++) {
			var kind = list[i].action ? 'powerOn' : 'powerOff';

			bodies[kind].appendChild(buildRow(kind, list[i]));
		}
	});
}

/* ---------- 充电自启 tab ---------- */

function renderAutoStart(pane) {
	var message = E('div');

	var enabled = E('input', { 'type': 'checkbox', 'id': 'photonicat-autostart' });
	var timeout = numberInput(0, { 'min': 0, 'max': 86400, 'style': 'width:8em' });
	var countdown = E('span', {}, '?');

	pane.appendChild(message);
	pane.appendChild(E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, _('Power on when a charger is connected')),
			E('td', { 'class': 'td left' }, E('div', { 'class': 'cbi-checkbox' }, [
				enabled,
				E('label', { 'for': 'photonicat-autostart' })
			]))
		]),
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left' }, _('Shutdown timeout (seconds)')),
			E('td', { 'class': 'td left' }, [
				timeout,
				E('div', { 'class': 'cbi-value-description' },
					_('After this many seconds without a charger the device shuts down again. Only used while the option above is enabled.'))
			])
		]),
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left' }, _('Remaining time')),
			E('td', { 'class': 'td left' }, countdown)
		])
	]));

	pane.appendChild(E('div', { 'class': 'cbi-page-actions' },
		E('button', {
			'class': 'cbi-button cbi-button-save important',
			'click': ui.createHandlerFn(this, function() {
				return photonicat.setAutoStart(enabled.checked, timeout.value).then(function(res) {
					dom.content(message, res.ok
						? notice(_('The charger auto start settings were saved.'), 'success')
						: notice(_('Failed to save the charger auto start settings.'), 'error'));
				});
			})
		}, _('Save'))));

	/* 首次加载写入表单；轮询只更新倒计时，不覆盖用户正在编辑的值。 */
	pane.photonicatRefresh = function(initial) {
		return photonicat.readAutoStart().then(function(data) {
			if (data == null) {
				dom.content(message, daemonUnavailable());
				dom.content(countdown, '?');
				return;
			}

			if (initial) {
				dom.content(message, E([]));
				enabled.checked = data.state;
				timeout.value = data.timeout;
			}

			dom.content(countdown, formatDuration(data.countdown));
		});
	};

	return pane.photonicatRefresh(true);
}

/* ---------- CPU 调度器 tab ---------- */

/* 频率统一以 MHz 展示：守护进程用 kHz，1000 kHz 恰好等于 1 MHz。 */
function formatMHz(kilohertz) {
	var value = parseInt(kilohertz, 10);

	if (isNaN(value))
		return '?';

	return '%d MHz'.format(Math.round(value / 1000));
}

/* 频率为 0 时守护进程表示“未限制”，界面不能显示成 0 MHz。 */
function formatLimitMHz(kilohertz) {
	return (parseInt(kilohertz, 10) > 0) ? formatMHz(kilohertz) : _('unlimited');
}

/* 工作速率是 kHz 的小数（每秒完成的周期数），取整后按 MHz 展示。 */
function formatWorkRate(kilohertz) {
	var value = parseFloat(kilohertz);

	if (isNaN(value))
		return '?';

	return '%d MHz'.format(Math.round(value / 1000));
}

function formatCores(count) {
	var value = parseInt(count, 10);

	if (isNaN(value))
		return '?';

	return (value > 0) ? '%d'.format(value) : _('unlimited');
}

function cpuList(cpus) {
	if (!cpus || !cpus.length)
		return _('none');

	return cpus.join(', ');
}

function formatBoolean(value) {
	return value ? _('yes') : _('no');
}

/*
 * 逐核利用率：每核一条进度条。
 *
 * 主题用 `.cbi-progressbar::before { content: attr(title) }` 把 title 渲染成
 * 进度条上方的文字，所以这里不要再额外插入文本节点，否则百分比会显示两次。
 * cpuUtilization 是按“在线核心的顺序”给出的数组，cpuIndex 取 onlineCpus 里
 * 对应的 CPU 编号，因此两条信息可以放在同一行里互相印证。
 */
function utilizationRows(onlineCpus, utilization) {
	var list = E('div', { 'style': 'display:flex;flex-direction:column;gap:.35em' });

	for (var i = 0; i < utilization.length; i++) {
		var value = parseFloat(utilization[i]);

		if (isNaN(value))
			value = 0;

		/* 越界值收敛到 0..100，避免进度条溢出容器。 */
		var level = Math.max(0, Math.min(100, value));

		list.appendChild(E('div', { 'style': 'display:flex;align-items:center;gap:.6em' }, [
			E('span', { 'style': 'flex:none;min-width:5em' },
				_('CPU %d').format(onlineCpus[i] != null ? onlineCpus[i] : i)),
			E('div', { 'class': 'cbi-progressbar', 'title': '%d %%'.format(Math.round(value)) },
				E('div', { 'style': 'width:%.2f%%'.format(level) }))
		]));
	}

	return list;
}

/* 读取表单里的非负整数；空串、负数、小数都算非法，返回 null。 */
function readInt(input) {
	var raw = String(input.value).trim();

	if (!/^[0-9]+$/.test(raw))
		return null;

	return parseInt(raw, 10);
}

/* 同上，但允许带小数部分（ewmaAlpha / trendBeta 这类平滑系数）。 */
function readDecimal(input) {
	var raw = String(input.value).trim();

	if (!/^[0-9]+(\.[0-9]+)?$/.test(raw))
		return null;

	return parseFloat(raw);
}

function readCheckbox(input) {
	return input.checked ? 1 : 0;
}

/*
 * 电压表（可选）的格式校验：每项必须是 `正整数:正整数`，分号分隔。
 * 守护进程自己解析这张表，前端只拦下明显不合法的写法；空串表示读设备。
 */
function validateVoltageTable(raw) {
	var text = String(raw).trim();

	if (text == '')
		return null;

	var items = text.split(';');

	for (var i = 0; i < items.length; i++) {
		var item = items[i].trim();

		if (item == '')
			continue;

		if (!/^[0-9]+:[0-9]+$/.test(item))
			return _('The voltage table must look like 1000000000:1150000;2000000000:1250000, each item a positive integer frequency in Hz and a positive integer voltage in microvolts, separated by semicolons.');

		var parts = item.split(':');

		if (parseInt(parts[0], 10) <= 0 || parseInt(parts[1], 10) <= 0)
			return _('The voltage table must look like 1000000000:1150000;2000000000:1250000, each item a positive integer frequency in Hz and a positive integer voltage in microvolts, separated by semicolons.');
	}

	return null;
}

/*
 * 能力区只读展示用的一组判定，按守护进程 CpuCapabilities.CanTakeOver 的
 * 顺序给出第一个不满足的条件与原因：先 IsUsable，再 CanChangeGovernor，
 * 再 CanSetSpeed，最后查 userspace。
 */
function schedulerTakeoverCheck(config) {
	if (config == null || config.capabilities == null)
		return _('The pcat daemon did not answer. Check that pcat-manager is running and that the ubus object "pcat" exists.');

	var caps = config.capabilities;

	if (!caps.availableFrequenciesKHz.length || !caps.presentCpus.length)
		return _('This device has no usable CPU frequency domain, so the daemon cannot take over CPU scaling.');

	if (!caps.canChangeGovernor)
		return _('The kernel does not let this device change the CPU governor, so the daemon cannot take over CPU scaling.');

	if (!caps.canSetSpeed)
		return _('The kernel does not let this device set CPU speeds from userspace, so the daemon cannot take over CPU scaling.');

	if (caps.availableGovernors.indexOf('userspace') < 0)
		return _('The userspace governor is not available on this device, so the daemon cannot take over CPU scaling.');

	return null;
}

/* 与守护进程同名的术语直接原样显示，不做翻译。 */
var KERNEL_THERMAL_CHOICES = [ 'Raise', 'Keep' ];

function renderCpuScheduler(pane) {
	/*
	 * loaded：表单已写入过一次守护进程的值。
	 * touched：用户动过任何一个输入框，此后轮询绝不回写表单。
	 */
	var loaded = false,
	    touched = false;

	/* 勾选框也是表单字段：只有点保存才会连同参数一起发给守护进程。 */
	var takeoverDirty = false;

	/* 最近一次读到的开关状态，保存时用来判断要不要真的调用 enable_set。 */
	var lastTakeoverEnabled = false;

	/* 最近一次读到的设备能力，校验频率与核心数上限时用。 */
	var lastCapabilities = null;

	/* 保存结果提示，跟保存按钮放在同一块里，参数区收起时也看得见。 */
	var message = E('div');

	/* 守护进程不可用时的提示单独占一块，避免覆盖保存结果。 */
	var statusNote = E('div');

	var addField = function(label, input, description) {
		input.addEventListener('input', function() { touched = true; });
		input.addEventListener('change', function() { touched = true; });

		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, label),
			E('td', { 'class': 'td left' }, description
				? [ input, E('div', { 'class': 'cbi-value-description' }, description) ]
				: input)
		]);
	};

	/* ---- 调度参数：勾选框打开时才显示 ---- */

	var minFreq = numberInput(0, { 'min': 0, 'style': 'width:10em' });
	var maxFreq = numberInput(0, { 'min': 0, 'style': 'width:10em' });
	var minCores = numberInput(1, { 'min': 1, 'style': 'width:6em' });
	var maxCores = numberInput(0, { 'min': 0, 'style': 'width:6em' });
	var allowCpu0Offline = E('input', { 'type': 'checkbox' });
	var sampleInterval = numberInput(100, { 'min': 50, 'max': 1000, 'style': 'width:8em' });
	var targetUtilization = numberInput(75, { 'min': 30, 'max': 95, 'style': 'width:6em' });
	var idleUtilization = numberInput(10, { 'min': 1, 'max': 90, 'style': 'width:6em' });
	var downHold = numberInput(2000, { 'min': 0, 'max': 60000, 'style': 'width:8em' });
	var coreCooldown = numberInput(3000, { 'min': 0, 'max': 60000, 'style': 'width:8em' });
	var predictionHorizon = numberInput(200, { 'min': 0, 'max': 5000, 'style': 'width:8em' });
	var ewmaAlpha = numberInput(0.5, { 'min': 0.01, 'max': 1, 'step': 0.01, 'style': 'width:8em' });
	var trendBeta = numberInput(0.2, { 'min': 0.01, 'max': 1, 'step': 0.01, 'style': 'width:8em' });
	var spikeThreshold = numberInput(25, { 'min': 0, 'max': 100, 'style': 'width:6em' });
	var skipInefficient = E('input', { 'type': 'checkbox' });
	var voltageTable = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'style': 'width:24em' });
	var onBatteryMaxFreq = numberInput(0, { 'min': 0, 'style': 'width:10em' });

	var parameterTable = E('table', { 'class': 'table' }, [
		addField(_('Minimum frequency (kHz)'), minFreq,
			_('Zero uses the lowest frequency the device supports.')),
		addField(_('Maximum frequency (kHz)'), maxFreq,
			_('Zero uses the highest frequency the device supports.')),
		addField(_('Minimum online cores'), minCores,
			_('Never take more cores offline than this.')),
		addField(_('Maximum online cores'), maxCores,
			_('Zero means all present cores may stay online.')),
		addField(_('Allow CPU0 to go offline'), allowCpu0Offline),
		addField(_('Sampling interval (ms)'), sampleInterval),
		addField(_('Target utilization (%)'), targetUtilization),
		addField(_('Idle utilization (%)'), idleUtilization,
			_('Must be at least 5 percentage points below the target utilization.')),
		addField(_('Down-hold time (ms)'), downHold),
		addField(_('Core switch cooldown (ms)'), coreCooldown),
		addField(_('Prediction horizon (ms)'), predictionHorizon),
		addField(_('Load smoothing factor (ewmaAlpha)'), ewmaAlpha),
		addField(_('Trend smoothing factor (trendBeta)'), trendBeta),
		addField(_('Spike threshold (percentage points)'), spikeThreshold),
		addField(_('Skip inefficient frequencies'), skipInefficient,
			_('Only the lowest frequency, the efficiency sweet spot and the highest frequency are used.')),
		addField(_('Voltage table (optional)'), voltageTable,
			_('Format frequencyHz:microvolts;… Leave empty to read the table from the device.')),
		addField(_('Maximum frequency on battery (kHz)'), onBatteryMaxFreq,
			_('Zero means the limit is not applied while running on battery.'))
	]);

	var paramsBox = E('div', { 'style': 'display:none' }, E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Scheduling Parameters')),
		E('div', { 'class': 'cbi-section-descr' },
			_('The daemon validates and clamps these values. Anything outside the supported range is rejected here before it is sent.')),
		parameterTable
	]));

	var showParams = function(enabled) {
		paramsBox.style.display = enabled ? '' : 'none';
	};

	/* ---- 调度器接管开关 ---- */

	var takeover = E('input', { 'type': 'checkbox', 'id': 'photonicat-cpu-takeover' });
	var takeoverNote = E('div');

	/*
	 * 勾选框只表达“想要的状态”，显示与隐藏参数区跟着它走；真正调用
	 * cpu_scheduler_enable_set 是在点保存时，跟参数一起提交。
	 */
	takeover.addEventListener('change', function() {
		takeoverDirty = true;
		showParams(takeover.checked);
	});

	var takeoverBox = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Scheduler Takeover')),
		E('div', { 'class': 'cbi-section-descr' },
			_('When enabled the daemon takes over the kernel governor, the frequency limits, core hotplugging and the passive temperature threshold. Turning it off restores the previous settings.')),
		E('div', { 'class': 'cbi-checkbox' }, [
			takeover,
			E('label', { 'for': 'photonicat-cpu-takeover' }, _('Let the daemon manage CPU scaling'))
		]),
		takeoverNote
	]);

	/* ---- 保存 ---- */

	var saveButton = E('button', {
		'class': 'cbi-button cbi-button-save important',
		'click': ui.createHandlerFn(this, function() {
			return saveSettings();
		})
	}, _('Save'));

	var actionsBox = E('div', { 'class': 'cbi-section' }, [
		message,
		E('div', { 'class': 'cbi-page-actions' }, saveButton)
	]);

	/* ---- 只读展示 ---- */

	var statusBox = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Live Status')),
		statusNote
	]);

	var statusCells = infoRows(statusBox, [
		[ 'state', _('Scheduler state') ],
		[ 'governor', _('Governor') ],
		[ 'currentFrequency', _('Current frequency') ],
		[ 'targetFrequency', _('Target frequency') ],
		[ 'frequencyRange', _('Frequency limits') ],
		[ 'onlineCpus', _('Online cores') ],
		[ 'targetCores', _('Target online cores') ],
		[ 'utilization', _('Per-core utilization') ],
		[ 'workRate', _('Measured / predicted work rate') ],
		[ 'temperature', _('Temperature') ],
		[ 'thermalLimit', _('Thermal limit (frequency / cores)') ],
		[ 'kernelThermal', _('Kernel passive threshold') ],
		[ 'lastDecision', _('Last decision') ],
		[ 'lastError', _('Last error') ],
		[ 'tickCount', _('Tick count') ]
	]);

	var capabilityBox = E('div', { 'class': 'cbi-section' }, E('h3', {}, _('Device Capabilities')));

	var capabilityCells = infoRows(capabilityBox, [
		[ 'frequencies', _('Available frequencies') ],
		[ 'governors', _('Available governors') ],
		[ 'frequencyRange', _('Device frequency range') ],
		[ 'sweetSpot', _('Sweet spot frequency') ],
		[ 'presentCpus', _('Present CPUs') ],
		[ 'canChangeGovernor', _('Can change governor') ],
		[ 'canSetSpeed', _('Can set speed') ],
		[ 'canHotplug', _('Can hotplug cores') ],
		[ 'opPoints', _('OPP voltage table') ]
	]);

	/* 只读信息在最上面，开关、参数与保存按钮依次排在后面。 */
	pane.appendChild(statusBox);
	pane.appendChild(capabilityBox);
	pane.appendChild(takeoverBox);
	pane.appendChild(paramsBox);
	pane.appendChild(actionsBox);

	/* ---- 表单校验 ---- */

	var readSchedulerNumbers = function() {
		return {
			minFreq: readInt(minFreq),
			maxFreq: readInt(maxFreq),
			minCores: readInt(minCores),
			maxCores: readInt(maxCores),
			sampleInterval: readInt(sampleInterval),
			targetUtilization: readInt(targetUtilization),
			idleUtilization: readInt(idleUtilization),
			downHold: readInt(downHold),
			coreCooldown: readInt(coreCooldown),
			predictionHorizon: readInt(predictionHorizon),
			ewmaAlpha: readDecimal(ewmaAlpha),
			trendBeta: readDecimal(trendBeta),
			spikeThreshold: readInt(spikeThreshold),
			onBatteryMaxFreq: readInt(onBatteryMaxFreq)
		};
	};

	/* 上限需要 present CPU 数，它来自能力区。 */
	var presentCount = function() {
		return (lastCapabilities && lastCapabilities.presentCpus.length)
			? lastCapabilities.presentCpus.length : 0;
	};

	var validateSchedulerConfig = function() {
		var v = readSchedulerNumbers();
		var names = [
			[ v.minFreq, _('The minimum frequency must be a whole number of kHz, zero or greater.') ],
			[ v.maxFreq, _('The maximum frequency must be a whole number of kHz, zero or greater.') ],
			[ v.minCores, _('The minimum number of online cores must be a whole number.') ],
			[ v.maxCores, _('The maximum number of online cores must be a whole number.') ],
			[ v.sampleInterval, _('The sampling interval must be a whole number of milliseconds.') ],
			[ v.targetUtilization, _('The target utilization must be a whole number of percent.') ],
			[ v.idleUtilization, _('The idle utilization must be a whole number of percent.') ],
			[ v.downHold, _('The down-hold time must be a whole number of milliseconds.') ],
			[ v.coreCooldown, _('The core switch cooldown must be a whole number of milliseconds.') ],
			[ v.predictionHorizon, _('The prediction horizon must be a whole number of milliseconds.') ],
			[ v.ewmaAlpha, _('The load smoothing factor must be a number.') ],
			[ v.trendBeta, _('The trend smoothing factor must be a number.') ],
			[ v.spikeThreshold, _('The spike threshold must be a whole number of percentage points.') ],
			[ v.onBatteryMaxFreq, _('The maximum frequency on battery must be a whole number of kHz, zero or greater.') ]
		];

		for (var i = 0; i < names.length; i++)
			if (names[i][0] == null)
				return names[i][1];

		var cores = presentCount();

		/*
		 * 频率上下限的比较按守护进程 CpuSchedulerOptionsValidator 的规则做：
		 * 先把 0 换成设备边界再比，因此 1992000 与 0 在设备最高只有 1416000 时
		 * 仍然是非法组合。读不到设备边界时只比两个都非 0 的情况。
		 */
		var deviceMin = (lastCapabilities && lastCapabilities.deviceMinFreqKHz > 0)
			? lastCapabilities.deviceMinFreqKHz : 0;
		var deviceMax = (lastCapabilities && lastCapabilities.deviceMaxFreqKHz > 0)
			? lastCapabilities.deviceMaxFreqKHz : 0;

		var effectiveMin = (v.minFreq > 0) ? v.minFreq : deviceMin;
		var effectiveMax = (v.maxFreq > 0) ? v.maxFreq : deviceMax;

		if (effectiveMin > 0 && effectiveMax > 0 && effectiveMin > effectiveMax)
			return _('The minimum frequency must not be higher than the maximum frequency.');

		if (cores > 0) {
			if (v.minCores < 1 || v.minCores > cores)
				return _('The minimum number of online cores must be between 1 and %d.').format(cores);

			if (v.maxCores < 0 || v.maxCores > cores)
				return _('The maximum number of online cores must be between 0 and %d, where 0 means all cores.').format(cores);
		}
		else if (v.minCores < 1) {
			return _('The minimum number of online cores must be at least 1.');
		}

		if (v.maxCores != 0 && v.minCores > v.maxCores)
			return _('The minimum number of online cores must not be higher than the maximum.');

		if (v.sampleInterval < 50 || v.sampleInterval > 1000)
			return _('The sampling interval must be between 50 and 1000 ms.');

		if (v.targetUtilization < 30 || v.targetUtilization > 95)
			return _('The target utilization must be between 30 and 95 %.');

		if (v.idleUtilization < 1 || v.idleUtilization > v.targetUtilization - 5)
			return _('The idle utilization must be between 1 and %d %, which is 5 points below the target utilization.')
				.format(v.targetUtilization - 5);

		if (v.downHold > 60000)
			return _('The down-hold time must be between 0 and 60000 ms.');

		if (v.coreCooldown > 60000)
			return _('The core switch cooldown must be between 0 and 60000 ms.');

		if (v.predictionHorizon > 5000)
			return _('The prediction horizon must be between 0 and 5000 ms.');

		if (v.ewmaAlpha < 0.01 || v.ewmaAlpha > 1)
			return _('The load smoothing factor must be between 0.01 and 1.');

		if (v.trendBeta < 0.01 || v.trendBeta > 1)
			return _('The trend smoothing factor must be between 0.01 and 1.');

		if (v.spikeThreshold > 100)
			return _('The spike threshold must be between 0 and 100 percentage points.');

		return validateVoltageTable(voltageTable.value);
	};

	/* setter 总是发送自己那组键的全部字段，布尔用 0/1。 */
	var schedulerValues = function() {
		var v = readSchedulerNumbers();

		return {
			min_freq_khz: v.minFreq,
			max_freq_khz: v.maxFreq,
			min_online_cores: v.minCores,
			max_online_cores: v.maxCores,
			allow_cpu0_offline: readCheckbox(allowCpu0Offline),
			sample_interval_ms: v.sampleInterval,
			target_utilization: v.targetUtilization,
			idle_utilization: v.idleUtilization,
			down_hold_ms: v.downHold,
			core_cooldown_ms: v.coreCooldown,
			prediction_horizon_ms: v.predictionHorizon,
			ewma_alpha: v.ewmaAlpha,
			trend_beta: v.trendBeta,
			spike_threshold: v.spikeThreshold,
			skip_inefficient_frequencies: readCheckbox(skipInefficient),
			voltage_table_microvolts: String(voltageTable.value).trim(),
			on_battery_max_freq_khz: v.onBatteryMaxFreq
		};
	};

	/*
	 * force：保存成功后由调用方明确要求回写（守护进程可能钳制过某些值）。
	 * 否则只在表单还没写过、且用户没动过输入框时才写，轮询不覆盖正在编辑的值。
	 */
	var applySchedulerConfig = function(config, force) {
		if (config == null)
			return;

		if (!force && (loaded || touched))
			return;

		var o = config.options;

		minFreq.value = o.minFreqKHz;
		maxFreq.value = o.maxFreqKHz;
		minCores.value = o.minOnlineCores;
		maxCores.value = o.maxOnlineCores;
		allowCpu0Offline.checked = o.allowCpu0Offline;
		sampleInterval.value = o.sampleIntervalMs;
		targetUtilization.value = o.targetUtilization;
		idleUtilization.value = o.idleUtilization;
		downHold.value = o.downHoldMs;
		coreCooldown.value = o.coreCooldownMs;
		predictionHorizon.value = o.predictionHorizonMs;
		ewmaAlpha.value = o.ewmaAlpha;
		trendBeta.value = o.trendBeta;
		spikeThreshold.value = o.spikeThreshold;
		skipInefficient.checked = o.skipInefficientFrequencies;
		voltageTable.value = o.voltageTableMicrovolts;
		onBatteryMaxFreq.value = o.onBatteryMaxFreqKHz;

		loaded = true;
		touched = false;
	};

	/* ---- 保存：先写参数，再按需要接管或释放 ---- */

	var saveSettings = function() {
		var wanted = takeover.checked,
		    needSwitch = (wanted != lastTakeoverEnabled);

		if (needSwitch && wanted &&
		    !window.confirm(_('Enabling the CPU scheduler switches the governor to userspace, may take cores offline and raises the kernel passive temperature threshold. A watchdog restores the previous settings if the daemon crashes. Continue?')))
			return Promise.resolve();

		if (wanted) {
			var invalid = validateSchedulerConfig();

			if (invalid != null) {
				dom.content(message, notice(invalid, 'error'));
				return Promise.resolve();
			}
		}

		saveButton.disabled = true;

		/*
		 * 打开时先写参数再接管：守护进程一接管就按新参数跑。关闭时参数区已经
		 * 收起来了，用户的意思只是“别管了”，所以不再写参数，免得被草稿挡住。
		 */
		var saveParams = function() {
			if (!wanted)
				return Promise.resolve(true);

			return photonicat.setCpuSchedulerConfig(schedulerValues()).then(function(res) {
				if (!res.ok) {
					dom.content(message, notice(
						_('The daemon rejected the scheduler settings: %s').format(res.error || _('unknown')),
						'error'));

					return false;
				}

				return true;
			});
		};

		var switchScheduler = function() {
			if (!needSwitch)
				return Promise.resolve(true);

			return photonicat.setCpuSchedulerEnabled(wanted).then(function(res) {
				if (!res.ok) {
					dom.content(message, notice(
						_('The daemon refused to change the scheduler state: %s').format(res.error || _('unknown')),
						'error'));

					return false;
				}

				return true;
			});
		};

		var report = function() {
			return photonicat.readCpuSchedulerConfig().then(function(config) {
				/* 把守护进程实际生效（可能被钳制）的值写回表单。 */
				applySchedulerConfig(config, true);

				dom.content(message, notice(needSwitch
					? (wanted
						? _('The daemon took over CPU scaling.')
						: _('The daemon released CPU scaling and restored the kernel settings.'))
					: _('The scheduler settings were saved. Some values may have been adjusted by the daemon.'),
					'success'));

				takeoverDirty = false;

				return pane.photonicatRefresh();
			});
		};

		return saveParams()
			.then(function(ok) { return ok ? switchScheduler() : false; })
			.then(function(ok) { return ok ? report() : null; })
			.then(function() { saveButton.disabled = false; })
			.catch(function() { saveButton.disabled = false; });
	};

	/* ---- 只读展示 ---- */

	var renderStatus = function(status) {
		if (status == null) {
			dom.content(statusNote, daemonUnavailable());

			for (var key in statusCells)
				dom.content(statusCells[key], '?');

			return;
		}

		dom.content(statusNote, E([]));

		dom.content(statusCells.state, status.enabled ? _('Enabled') : _('Disabled'));
		dom.content(statusCells.governor, status.governor || _('unknown'));
		dom.content(statusCells.currentFrequency, formatMHz(status.currentFrequencyKHz));
		dom.content(statusCells.targetFrequency, formatMHz(status.targetFrequencyKHz));
		dom.content(statusCells.frequencyRange,
			formatMHz(status.minFrequencyKHz) + ' – ' + formatMHz(status.maxFrequencyKHz));
		dom.content(statusCells.onlineCpus, cpuList(status.onlineCpus));
		dom.content(statusCells.targetCores, formatCores(status.targetOnlineCores));
		dom.content(statusCells.utilization,
			utilizationRows(status.onlineCpus, status.cpuUtilization));
		dom.content(statusCells.workRate,
			formatWorkRate(status.measuredWorkRateKHz) + ' / ' + formatWorkRate(status.predictedWorkRateKHz));
		dom.content(statusCells.temperature, formatTemperature(status.temperatureCelsius));
		dom.content(statusCells.thermalLimit,
			formatLimitMHz(status.thermalMaxFrequencyKHz) + ' / ' + formatCores(status.thermalMaxOnlineCores));
		dom.content(statusCells.kernelThermal,
			status.kernelThermal + ' (' + (status.kernelThermalRaised ? _('raised') : _('not raised')) + ')');
		dom.content(statusCells.lastDecision, status.lastDecision || _('none'));
		dom.content(statusCells.lastError, status.lastError || _('none'));
		dom.content(statusCells.tickCount, '%d'.format(status.tickCount));
	};

	var renderCapabilities = function(config) {
		if (config == null)
			return;

		var caps = config.capabilities;

		lastCapabilities = caps;

		dom.content(capabilityCells.frequencies, caps.availableFrequenciesKHz.length
			? caps.availableFrequenciesKHz.map(formatMHz).join(', ') : _('none'));
		dom.content(capabilityCells.governors, caps.availableGovernors.length
			? caps.availableGovernors.join(', ') : _('none'));
		dom.content(capabilityCells.frequencyRange,
			formatMHz(caps.deviceMinFreqKHz) + ' – ' + formatMHz(caps.deviceMaxFreqKHz));
		dom.content(capabilityCells.sweetSpot, caps.sweetSpotFreqKHz > 0
			? formatMHz(caps.sweetSpotFreqKHz) + ' (' + _('the efficiency knee of this device') + ')'
			: _('unknown'));
		dom.content(capabilityCells.presentCpus, cpuList(caps.presentCpus));
		dom.content(capabilityCells.canChangeGovernor, formatBoolean(caps.canChangeGovernor));
		dom.content(capabilityCells.canSetSpeed, formatBoolean(caps.canSetSpeed));
		dom.content(capabilityCells.canHotplug, formatBoolean(caps.canHotplug));

		if (!caps.opPoints.length) {
			dom.content(capabilityCells.opPoints, _('none'));
			return;
		}

		var table = E('table', { 'class': 'table' }, caps.opPoints.map(function(point) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, formatMHz(point.frequencyKHz)),
				E('td', { 'class': 'td left' }, (point.microvolts > 0)
					? '%d mV'.format(Math.round(point.microvolts / 1000)) : '?')
			]);
		}));

		dom.content(capabilityCells.opPoints, table);
	};

	/*
	 * 用户在表单里改过开关之后，轮询就不再覆盖它，等保存完成再以守护进程的
	 * 真实状态为准。设备不支持接管时不能打开开关（已接管的仍允许关掉）。
	 */
	var renderTakeover = function(config, status) {
		var reason = schedulerTakeoverCheck(config);
		var active = (status != null && status.enabled);

		lastTakeoverEnabled = active;

		if (!takeoverDirty) {
			takeover.checked = active;
			showParams(active);
		}

		takeover.disabled = (reason != null && !active);

		dom.content(takeoverNote, reason != null
			? notice(reason, 'warning') : E([]));
	};

	/* ---- 刷新：只读区每轮更新，表单只在首轮与保存后写回 ---- */

	pane.photonicatRefresh = function() {
		return Promise.all([
			photonicat.readCpuSchedulerStatus(),
			photonicat.readCpuSchedulerConfig()
		]).then(function(res) {
			var status = res[0],
			    config = res[1];

			renderStatus(status);
			renderCapabilities(config);
			renderTakeover(config, status);

			/* 用户没动过表单时，把守护进程的值补写进来（首轮加载走这里）。 */
			applySchedulerConfig(config, false);
		});
	};

	return pane.photonicatRefresh();
}

/* ---------- 温度管理 tab ---------- */

/* 与守护进程 ThermalCurve.TryParse 一致的上限：最多 8 个点。 */
var THERMAL_CURVE_MAX_POINTS = 8;

function thermalCurvePoints(text) {
	var points = [];

	String(text == null ? '' : text).split(';').forEach(function(item) {
		item = item.trim();

		if (item == '')
			return;

		var parts = item.split(':');

		if (parts.length != 2)
			return;

		var celsius = parseInt(parts[0], 10),
		    value = parseInt(parts[1], 10);

		if (isNaN(celsius) || isNaN(value))
			return;

		points.push([ celsius, value ]);
	});

	return points;
}

function thermalCurveText(points) {
	return points.map(function(point) {
		return '%d:%d'.format(point[0], point[1]);
	}).join(';');
}

function renderCpuThermal(pane) {
	/*
	 * loaded：表单已写入过一次守护进程的值。
	 * touched：用户动过任何一个输入框，此后轮询绝不回写表单。
	 */
	var loaded = false,
	    touched = false;

	/* 勾选框也是表单字段：只有点保存才会写进守护进程。 */
	var thermalDirty = false;

	/* 最近一次读到的开关状态，保存后用来挑提示文案。 */
	var lastThermalEnabled = false;

	/* 校验曲线需要的频率/核心范围，随每次读取更新。 */
	var limits = { minFreq: 0, maxFreq: 0, maxCores: 0 };

	/* 守护进程报告的内核 critical 阈值；-1 表示该温区没有 critical trip。 */
	var lastCriticalTrip = -1;

	/* 最近一次从守护进程读到的生效值：关闭时以它为底稿，不写表单里的草稿。 */
	var activeOptions = null;

	/* 校验与保存的结果提示，跟保存按钮放在同一块里。 */
	var message = E('div');

	/* 曲线与其它参数只在勾选框打开时显示。 */
	var paramsBox = E('div', { 'style': 'display:none' });

	var showParams = function(enabled) {
		paramsBox.style.display = enabled ? '' : 'none';
	};

	/* ---- 温度管理开关 ---- */

	var thermalEnabled = E('input', { 'type': 'checkbox', 'id': 'photonicat-thermal-enabled' });

	/*
	 * 勾选框只表达“想要的状态”，显示与隐藏参数区跟着它走；真正写进守护
	 * 进程是在点保存时，跟曲线和阈值一起提交。
	 */
	thermalEnabled.addEventListener('change', function() {
		thermalDirty = true;
		showParams(thermalEnabled.checked);
	});

	var enableBox = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Thermal Management')),
		E('div', { 'class': 'cbi-section-descr' },
			_('When enabled the daemon limits the frequency and the number of online cores by the curves below; when disabled the kernel throttles on its own again. The critical trip temperature of the kernel is never modified.')),
		E('div', { 'class': 'cbi-checkbox' }, [
			thermalEnabled,
			E('label', { 'for': 'photonicat-thermal-enabled' }, _('Enable the daemon temperature curves'))
		])
	]);

	/* ---- 曲线编辑：两个可增删的表格 ---- */

	var curveBodies = {};

	var buildCurveRow = function(point) {
		var celsius = numberInput(point ? point[0] : 60, { 'min': 0, 'max': 120, 'style': 'width:6em' });
		var value = numberInput(point ? point[1] : 0, { 'min': 0, 'style': 'width:10em' });

		[ celsius, value ].forEach(function(input) {
			input.addEventListener('input', function() { touched = true; });
		});

		return E('tr', { 'class': 'tr cbi-section-table-row' }, [
			E('td', { 'class': 'td' }, celsius),
			E('td', { 'class': 'td' }, value),
			E('td', { 'class': 'td nowrap cbi-section-actions' },
				E('button', {
					'class': 'cbi-button cbi-button-remove',
					'click': function(ev) {
						ev.target.closest('tr').remove();
						touched = true;
					}
				}, _('Delete')))
		]);
	};

	var buildCurveSection = function(kind, title, valueTitle, description, emptyHint) {
		var body = E('tbody');

		curveBodies[kind] = body;

		var table = E('table', { 'class': 'table cbi-section-table' }, [
			E('thead', {}, E('tr', { 'class': 'tr cbi-section-table-titles' }, [
				E('th', { 'class': 'th' }, _('Temperature (°C)')),
				E('th', { 'class': 'th' }, valueTitle),
				E('th', { 'class': 'th cbi-section-actions' })
			])),
			body
		]);

		var add = function(point) {
			if (body.querySelectorAll('tr.cbi-section-table-row').length >= THERMAL_CURVE_MAX_POINTS) {
				dom.content(message, notice(
					_('A curve may have at most %d points.').format(THERMAL_CURVE_MAX_POINTS), 'warning'));

				return;
			}

			body.appendChild(buildCurveRow(point));
			touched = true;
		};

		var section = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, title),
			E('div', { 'class': 'cbi-section-descr' }, description),
			table,
			E('div', { 'class': 'cbi-section-create' },
				E('button', {
					'class': 'cbi-button cbi-button-add',
					'click': function() { add(null); }
				}, _('Add')))
		]);

		if (emptyHint != null)
			section.appendChild(E('div', { 'class': 'cbi-value-description' }, emptyHint));

		return section;
	};

	paramsBox.appendChild(buildCurveSection(
		'frequency',
		_('Temperature → Frequency Limit'),
		_('Frequency limit (kHz)'),
		_('Each point maps a temperature to the highest frequency the daemon may use at or above it.'),
		null));

	paramsBox.appendChild(buildCurveSection(
		'cores',
		_('Temperature → Core Limit'),
		_('Core limit (cores)'),
		_('Each point maps a temperature to the highest number of online cores the daemon may use at or above it.'),
		_('An empty curve does not limit the number of online cores.')));

	/* ---- 其它参数 ---- */

	var thermalZones = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'style': 'width:18em' });
	var thermalInterval = numberInput(1000, { 'min': 200, 'max': 5000, 'style': 'width:8em' });
	var thermalHysteresis = numberInput(3, { 'min': 0, 'max': 10, 'style': 'width:6em' });
	var thermalEmergency = numberInput(88, { 'min': 40, 'max': 120, 'style': 'width:6em' });
	var kernelThermal = E('select', { 'class': 'cbi-input-select' },
		KERNEL_THERMAL_CHOICES.map(function(choice) {
			return E('option', { 'value': choice }, choice);
		}));
	var kernelPassiveTrip = numberInput(90, { 'min': 0, 'style': 'width:6em' });

	var addField = function(label, input, description) {
		input.addEventListener('input', function() { touched = true; });
		input.addEventListener('change', function() { touched = true; });

		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, label),
			E('td', { 'class': 'td left' }, description
				? [ input, E('div', { 'class': 'cbi-value-description' }, description) ]
				: input)
		]);
	};

	var criticalNote = E('div');

	paramsBox.appendChild(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Other Parameters')),
		E('table', { 'class': 'table' }, [
			addField(_('Thermal zones'), thermalZones,
				_('Semicolon separated zone names, for example cpu-thermal;ddr-thermal. At least one zone is required.')),
			addField(_('Sampling interval (ms)'), thermalInterval),
			addField(_('Hysteresis (°C)'), thermalHysteresis),
			addField(_('Emergency threshold (°C)'), thermalEmergency,
				_('Must stay below the critical trip temperature of the kernel.')),
			addField(_('Kernel temperature handling'), kernelThermal,
				_('Raise lifts the kernel passive threshold so that the daemon decides when to throttle; Keep leaves the kernel in charge.')),
			addField(_('Kernel passive threshold (°C)'), kernelPassiveTrip)
		]),
		criticalNote
	]));

	/* ---- 保存 ---- */

	var saveButton = E('button', {
		'class': 'cbi-button cbi-button-save important',
		'click': ui.createHandlerFn(this, function() {
			return saveSettings();
		})
	}, _('Save'));

	var actionsBox = E('div', { 'class': 'cbi-section' }, [
		message,
		E('div', { 'class': 'cbi-page-actions' }, saveButton)
	]);

	/* ---- 只读区：能力与当前生效状态 ---- */

	var stateBox = E('div', { 'class': 'cbi-section' }, E('h3', {}, _('Current Thermal State')));

	var stateCells = infoRows(stateBox, [
		[ 'temperature', _('Temperature') ],
		[ 'frequencyLimit', _('Thermal frequency limit') ],
		[ 'coreLimit', _('Thermal core limit') ],
		[ 'emergency', _('Emergency state') ]
	]);

	var capabilityBox = E('div', { 'class': 'cbi-section' }, E('h3', {}, _('Thermal Capabilities')));

	var capabilityCells = infoRows(capabilityBox, [
		[ 'zoneTypes', _('Available zone types') ],
		[ 'policies', _('Available policies') ],
		[ 'canWrite', _('Can write trip temperatures') ],
		[ 'criticalTrip', _('Kernel critical trip (°C)') ]
	]);

	/* 只读信息在最上面，开关、参数与保存按钮依次排在后面。 */
	pane.appendChild(stateBox);
	pane.appendChild(capabilityBox);
	pane.appendChild(enableBox);
	pane.appendChild(paramsBox);
	pane.appendChild(actionsBox);

	/* ---- 读取与校验 ---- */

	var readCurve = function(kind) {
		var rows = curveBodies[kind].querySelectorAll('tr.cbi-section-table-row'),
		    points = [],
		    invalid = false;

		for (var i = 0; i < rows.length; i++) {
			var inputs = rows[i].querySelectorAll('input'),
			    celsius = readInt(inputs[0]),
			    value = readInt(inputs[1]);

			if (celsius == null || value == null) {
				invalid = true;
				break;
			}

			points.push([ celsius, value ]);
		}

		return { points: points, invalid: invalid };
	};

	/*
	 * 与守护进程 ThermalCurve.TryParse 保持一致的校验：温度必须严格递增，钳制后的
	 * 上限不得高于上一点，最多 8 个点。
	 *
	 * 超出取值范围的点不拦：守护进程用 Math.Clamp 把它钳进 [min, max]，保存后回读
	 * 就能看到实际生效值。拦下来反而会挡住合法配置——设备当前生效的 MaxFreqKHz 可能
	 * 低于曲线里写着的设备最高频率。
	 */
	var validateCurve = function(kind, title, min, max) {
		var curve = readCurve(kind);

		if (curve.invalid)
			return _('%s: every temperature and limit must be a whole number.').format(title);

		var points = curve.points;

		if (points.length > THERMAL_CURVE_MAX_POINTS)
			return _('%s: a curve may have at most %d points.').format(title, THERMAL_CURVE_MAX_POINTS);

		/* 范围读不到（能力区没应答）时只比原始值，由守护进程自己钳制。 */
		var known = (max > 0);

		var previous = null;

		for (var i = 0; i < points.length; i++) {
			if (points[i][0] < 0 || points[i][0] > 120)
				return _('%s: temperatures must be between 0 and 120 °C.').format(title);

			var value = known ? Math.min(Math.max(points[i][1], min), max) : points[i][1];

			if (previous != null) {
				if (points[i][0] <= previous.celsius)
					return _('%s: temperatures must be strictly increasing.').format(title);

				if (value > previous.value)
					return _('%s: the limit of a point must not be higher than the limit of the previous point.').format(title);
			}

			previous = { celsius: points[i][0], value: value };
		}

		return null;
	};

	var validateThermalConfig = function() {
		var zones = String(thermalZones.value).trim();

		if (zones == '')
			return _('Enter at least one thermal zone.');

		var interval = readInt(thermalInterval),
		    hysteresis = readInt(thermalHysteresis),
		    emergency = readInt(thermalEmergency),
		    passiveTrip = readInt(kernelPassiveTrip);

		if (interval == null || interval < 200 || interval > 5000)
			return _('The sampling interval must be between 200 and 5000 ms.');

		if (hysteresis == null || hysteresis < 0 || hysteresis > 10)
			return _('The hysteresis must be between 0 and 10 °C.');

		if (emergency == null || emergency < 40 || emergency > 120)
			return _('The emergency threshold must be between 40 and 120 °C.');

		if (passiveTrip == null || passiveTrip < 0)
			return _('The kernel passive threshold must be a whole number of °C, zero or greater.');

		/* 紧急阈值必须低于内核 critical 阈值；-1 表示该温区没有 critical trip。 */
		var critical = lastCriticalTrip;

		if (critical >= 0 && emergency >= critical)
			return _('The emergency threshold must stay below the kernel critical trip temperature of %d °C.').format(critical);

		var invalid = validateCurve('frequency', _('Temperature → Frequency Limit'),
			limits.minFreq, limits.maxFreq);

		if (invalid != null)
			return invalid;

		return validateCurve('cores', _('Temperature → Core Limit'),
			1, limits.maxCores);
	};

	/* setter 总是发送自己那组键的全部 9 个字段，布尔用 0/1。 */
	var thermalValues = function() {
		return {
			thermal_enabled: readCheckbox(thermalEnabled),
			thermal_zones: String(thermalZones.value).trim(),
			thermal_interval_ms: readInt(thermalInterval),
			thermal_curve: thermalCurveText(readCurve('frequency').points),
			thermal_core_curve: thermalCurveText(readCurve('cores').points),
			thermal_hysteresis_celsius: readInt(thermalHysteresis),
			thermal_emergency_celsius: readInt(thermalEmergency),
			kernel_thermal: kernelThermal.value,
			kernel_passive_trip_celsius: readInt(kernelPassiveTrip)
		};
	};

	/*
	 * 关闭曲线时用的载荷：其余键沿用守护进程当前的值，不写表单里的草稿，
	 * 这样即使草稿已经不合法也能顺利关掉。
	 *
	 * 守护进程拒绝 KernelThermal=Raise 与关闭并存的组合，所以内核阈值处理
	 * 一并回到 Keep——曲线不生效时由内核按自己的阈值调速。
	 */
	var thermalDisabledValues = function() {
		var base = activeOptions;

		if (base == null) {
			/* 还没读到过配置（守护进程没应答），退回到表单里的当前值。 */
			var current = thermalValues();

			current.thermal_enabled = 0;
			current.kernel_thermal = 'Keep';

			return current;
		}

		return {
			thermal_enabled: 0,
			thermal_zones: base.thermalZones,
			thermal_interval_ms: base.thermalIntervalMs,
			thermal_curve: base.thermalCurve,
			thermal_core_curve: base.thermalCoreCurve,
			thermal_hysteresis_celsius: base.thermalHysteresisCelsius,
			thermal_emergency_celsius: base.thermalEmergencyCelsius,
			kernel_thermal: 'Keep',
			kernel_passive_trip_celsius: base.kernelPassiveTripCelsius
		};
	};

	var applyThermalConfig = function(config, force) {
		if (config == null)
			return;

		/* 关闭曲线时要用它做底稿，所以即使不回写表单也要记住最近一次的生效值。 */
		activeOptions = config.options;

		if (!force && (loaded || touched))
			return;

		var o = config.options;

		thermalEnabled.checked = o.thermalEnabled;
		thermalZones.value = o.thermalZones;
		thermalInterval.value = o.thermalIntervalMs;
		thermalHysteresis.value = o.thermalHysteresisCelsius;
		thermalEmergency.value = o.thermalEmergencyCelsius;
		kernelThermal.value = KERNEL_THERMAL_CHOICES.indexOf(o.kernelThermal) >= 0 ? o.kernelThermal : 'Keep';
		kernelPassiveTrip.value = o.kernelPassiveTripCelsius;

		var curves = {
			frequency: thermalCurvePoints(o.thermalCurve),
			cores: thermalCurvePoints(o.thermalCoreCurve)
		};

		for (var kind in curves) {
			var body = curveBodies[kind];

			while (body.firstChild)
				body.removeChild(body.firstChild);

			curves[kind].forEach(function(point) {
				body.appendChild(buildCurveRow(point));
			});
		}

		loaded = true;
		touched = false;
	};

	/* ---- 保存 ---- */

	var saveSettings = function() {
		var enabled = thermalEnabled.checked,
		    changed = (enabled != lastThermalEnabled),
		    values;

		if (enabled) {
			var invalid = validateThermalConfig();

			if (invalid != null) {
				dom.content(message, notice(invalid, 'error'));
				return Promise.resolve();
			}

			values = thermalValues();
		}
		else {
			values = thermalDisabledValues();
		}

		saveButton.disabled = true;

		return photonicat.setCpuThermalConfig(values).then(function(res) {
			if (!res.ok) {
				dom.content(message, notice((changed
					? _('The daemon refused to change the temperature management state: %s')
					: _('The daemon rejected the temperature settings: %s')).format(res.error || _('unknown')),
					'error'));

				saveButton.disabled = false;

				return null;
			}

			return photonicat.readCpuThermalConfig().then(function(config) {
				/* 把守护进程实际生效（可能被钳制）的值写回表单。 */
				applyThermalConfig(config, true);

				var text;

				if (!changed)
					text = _('The temperature settings were saved. Some values may have been adjusted by the daemon.');
				else if (enabled)
					text = _('The daemon applies the temperature curves now.');
				else
					text = _('The daemon stopped applying the temperature curves, so the kernel throttles on its own again.');

				dom.content(message, notice(text, 'success'));

				thermalDirty = false;
				saveButton.disabled = false;

				return pane.photonicatRefresh();
			});
		}).catch(function() {
			saveButton.disabled = false;
		});
	};

	/* ---- 渲染只读区 ---- */

	var renderCapabilities = function(config) {
		if (config == null)
			return;

		var caps = config.capabilities;

		lastCriticalTrip = caps.criticalTripCelsius;

		dom.content(capabilityCells.zoneTypes, caps.zoneTypes.length
			? caps.zoneTypes.join(', ') : _('none'));
		dom.content(capabilityCells.policies, caps.policies.length
			? caps.policies.join(', ') : _('none'));
		dom.content(capabilityCells.canWrite, formatBoolean(caps.canWriteTripTemperatures));
		dom.content(capabilityCells.criticalTrip, (caps.criticalTripCelsius >= 0)
			? '%d °C'.format(caps.criticalTripCelsius) : _('not available'));

		dom.content(criticalNote, caps.canWriteTripTemperatures
			? E([])
			: notice(_('This device cannot write trip temperatures, so Raise has no effect and the daemon keeps the kernel throttling.'), 'warning'));
	};

	/* 用户在表单里改过开关之后，轮询就不再覆盖它，等保存完成再以真实状态为准。 */
	var renderThermalEnabled = function(config) {
		if (config == null)
			return;

		lastThermalEnabled = config.options.thermalEnabled;

		if (!thermalDirty) {
			thermalEnabled.checked = config.options.thermalEnabled;
			showParams(config.options.thermalEnabled);
		}
	};

	var renderState = function(status) {
		if (status == null) {
			for (var key in stateCells)
				dom.content(stateCells[key], '?');

			return;
		}

		dom.content(stateCells.temperature, formatTemperature(status.temperatureCelsius));
		dom.content(stateCells.frequencyLimit, formatLimitMHz(status.thermalMaxFrequencyKHz));
		dom.content(stateCells.coreLimit, formatCores(status.thermalMaxOnlineCores));
		dom.content(stateCells.emergency, status.thermalEmergency ? _('yes') : _('no'));
	};

	/*
	 * 曲线取值范围来自调度 tab 的配置：频率用 min/max，为 0 时回落到设备
	 * 范围；核心数上限取 present CPU 数。
	 */
	var updateLimits = function(scheduler) {
		if (scheduler == null)
			return;

		var o = scheduler.options,
		    caps = scheduler.capabilities;

		limits.minFreq = (o.minFreqKHz > 0) ? o.minFreqKHz : caps.deviceMinFreqKHz;
		limits.maxFreq = (o.maxFreqKHz > 0) ? o.maxFreqKHz : caps.deviceMaxFreqKHz;
		limits.maxCores = caps.presentCpus.length;
	};

	pane.photonicatRefresh = function() {
		return Promise.all([
			photonicat.readCpuSchedulerStatus(),
			photonicat.readCpuThermalConfig(),
			photonicat.readCpuSchedulerConfig()
		]).then(function(res) {
			updateLimits(res[2]);
			renderCapabilities(res[1]);
			renderState(res[0]);
			renderThermalEnabled(res[1]);

			/* 用户没动过表单时，把守护进程的值补写进来（首轮加载走这里）。 */
			applyThermalConfig(res[1], false);
		});
	};

	return pane.photonicatRefresh();
}

/* ---------- 网络指示灯 tab ---------- */

var LED_MAX = 65535;
var LED_MIN_INTERVAL = 2;
var LED_MAX_INTERVAL = 600;

var LED_BG_OFF = 'radial-gradient(circle at 35% 30%,#f6f8fb,#b5bec9 55%,#7d8797)';
var LED_SHADOW_OFF = 'inset 0 0 0 1px rgba(0,0,0,.35)';

/* 预览只表达亮灭节奏，颜色与亮度仅为示意。 */
var LED_COLORS = {
	manual: [ '#8ad4ff', '#1d7fe0' ],
	up:     [ '#93f2b8', '#17a35a' ],
	down:   [ '#ffb3a8', '#d8402f' ]
};

/*
 * 预览参数。PMU 时间单位由固件决定，这里按 1 单位 = 1 ms 估算，并把过短的
 * 相位拉长到肉眼可辨；预览表达的是图案形状，不是真实速度。
 */
var PREVIEW_MIN_PHASE = 40;
var PREVIEW_LOOP_CYCLES = 3;
var PREVIEW_MAX_CYCLES = 12;
var PREVIEW_RESTART_PAUSE = 1200;
var PREVIEW_TICK = 40;

var NETLED_MODES = [
	[ 'ping', _('Reachable host (ping)') ],
	[ 'route', _('Default route present') ],
	[ 'interface', _('Interface is up') ]
];

function ledLamp(size) {
	return E('span', {
		'class': 'photonicat-led',
		'style': 'display:inline-block;flex:none;vertical-align:middle;' +
			'width:' + (size || 1.8) + 'em;height:' + (size || 1.8) + 'em;border-radius:50%;' +
			'background:' + LED_BG_OFF + ';box-shadow:' + LED_SHADOW_OFF
	});
}

function ledPaint(lamp, on, color) {
	if (on) {
		lamp.style.background = 'radial-gradient(circle at 35% 30%,#ffffff,' +
			color[0] + ' 45%,' + color[1] + ')';
		lamp.style.boxShadow = '0 0 .6em ' + color[0] + ',inset 0 0 0 1px rgba(0,0,0,.2)';
	}
	else {
		lamp.style.background = LED_BG_OFF;
		lamp.style.boxShadow = LED_SHADOW_OFF;
	}
}

/*
 * 把 (on, off, repeat) 展开成预览片段：
 *
 *   on 为 0        从不点亮，0/0/0 与 0/500/0 表现相同
 *   off 为 0       常亮
 *   两者都大于 0   闪烁；repeat 为 0 时循环，否则闪 repeat 次后停止
 *
 * 有限次闪烁在预览里最多画 PREVIEW_MAX_CYCLES 次（超过时按上限显示并注明），
 * 否则大 repeat 会把时间轴压成看不出节奏的一条细线。
 */
function previewPhases(on, off, repeat) {
	on = Math.max(0, parseInt(on, 10) || 0);
	off = Math.max(0, parseInt(off, 10) || 0);
	repeat = Math.max(0, parseInt(repeat, 10) || 0);

	if (on == 0)
		return { phases: [ { lit: false, ms: 0 } ], loop: false, total: 0, cycles: 0 };

	if (off == 0)
		return { phases: [ { lit: true, ms: 0 } ], loop: false, total: 0, cycles: 0 };

	var lit = Math.max(on, PREVIEW_MIN_PHASE),
	    dark = Math.max(off, PREVIEW_MIN_PHASE),
	    cycles = (repeat > 0) ? Math.min(repeat, PREVIEW_MAX_CYCLES) : PREVIEW_LOOP_CYCLES,
	    phases = [],
	    total = 0;

	for (var i = 0; i < cycles; i++) {
		phases.push({ lit: true, ms: lit });
		phases.push({ lit: false, ms: dark });
		total += lit + dark;
	}

	return { phases: phases, loop: (repeat == 0), total: total, cycles: cycles };
}

/* 一盏会按图案闪烁的灯，加一条同步高亮的时间轴。 */
function LedPreview(color) {
	var lamp = ledLamp(2.2),
	    cells = [],
	    model = null,
	    started = 0;

	var bar = E('div', {
		'style': 'display:flex;flex:1 1 8em;min-width:8em;height:.75em;' +
			'border-radius:.4em;overflow:hidden;background:#dfe4ec'
	});

	var note = E('span', { 'style': 'white-space:nowrap;font-size:.9em;opacity:.8' });

	var node = E('div', {
		'style': 'display:flex;align-items:center;gap:.7em;flex-wrap:wrap;margin:.4em 0'
	}, [ lamp, bar, note ]);

	function tick() {
		if (model == null)
			return;

		var index = -1,
		    lit = false;

		if (model.total == 0) {
			index = 0;
			lit = model.phases[0].lit;
		}
		else {
			var elapsed = Date.now() - started;

			if (model.loop) {
				elapsed %= model.total;
			}
			else if (elapsed >= model.total + PREVIEW_RESTART_PAUSE) {
				/* 有限次闪烁播完后停一会儿再重播，方便看清次数。 */
				started = Date.now();
				elapsed = 0;
			}

			if (elapsed < model.total) {
				var acc = 0;

				for (var i = 0; i < model.phases.length; i++) {
					acc += model.phases[i].ms;

					if (elapsed < acc) {
						index = i;
						lit = model.phases[i].lit;
						break;
					}
				}
			}
		}

		ledPaint(lamp, lit, color);

		for (var j = 0; j < cells.length; j++)
			cells[j].style.opacity = (j == index) ? '1' : '.35';
	}

	function update(on, off, repeat) {
		model = previewPhases(on, off, repeat);
		started = Date.now();

		var triple = on + ' / ' + off + ' / ' + repeat;

		if (model.total == 0) {
			cells = [ E('div', {
				'style': 'flex:1 1 auto;background:' +
					(model.phases[0].lit ? color[1] : 'transparent')
			}) ];

			dom.content(bar, cells);
			dom.content(note, (model.phases[0].lit ? _('LED stays on') : _('LED stays off')) +
				'  ·  ' + triple);
		}
		else {
			cells = model.phases.map(function(phase) {
				return E('div', {
					'style': 'flex:' + phase.ms + ' 1 0;min-width:2px;opacity:.35;' +
						'background:' + (phase.lit ? color[1] : 'transparent')
				});
			});

			var text = model.loop
				? _('Blinks endlessly')
				: _('Blinks %d times').format(repeat);

			/* 次数超过预览上限时如实说明，避免让人以为图案只有这么多次。 */
			if (!model.loop && model.cycles < repeat)
				text += ' ' + _('(preview shows the first %d)').format(model.cycles);

			dom.content(bar, cells);
			dom.content(note, text + '  ·  ' + triple);
		}

		tick();
	}

	return { node: node, update: update, tick: tick };
}

/* 一排可点击的预设卡片；highlight() 把选中项标出来。 */
function presetCards(current, color, onPick) {
	var buttons = {};

	var node = E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap' },
		LED_PRESETS.map(function(preset) {
			var lamp = ledLamp(1.1);

			ledPaint(lamp, preset[2] > 0, color);

			var button = E('button', {
				'class': 'cbi-button',
				'type': 'button',
				'aria-pressed': 'false',
				'style': 'display:flex;align-items:center;gap:.5em',
				'click': function() { onPick(preset[0]); }
			}, [ lamp, preset[1] ]);

			buttons[preset[0]] = button;

			return button;
		}));

	function highlight(key) {
		for (var name in buttons) {
			var selected = (name == key);

			buttons[name].classList.toggle('cbi-button-action', selected);
			buttons[name].setAttribute('aria-pressed', selected ? 'true' : 'false');
			buttons[name].style.outline = selected ? ('2px solid ' + color[1]) : '';
		}
	}

	highlight(current);

	return { node: node, highlight: highlight };
}

function renderLed(pane) {
	var message = E('div');
	var mode = 'manual';

	/*
	 * 跟随模式的两种图案直接存三元组而不是预设键：配置文件里可能是预设
	 * 之外的组合，按键存会在保存时把它悄悄改成某个预设。
	 */
	var upPattern = presetTriple('solid'),
	    downPattern = presetTriple('off');

	/* 心跳观测：状态文件每轮都会被重写，checked 不再前进即视为服务已停。 */
	var seen = { checked: null, since: 0 };

	var rows = function(pairs) {
		return E('table', { 'class': 'table' }, pairs.map(function(pair) {
			/* 条件行本身已经是 <tr>，直接放进表里，不再包一层。 */
			if (pair instanceof HTMLTableRowElement)
				return pair;

			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, pair[0]),
				E('td', { 'class': 'td left' }, pair[1])
			]);
		}));
	};

	/* ---- 模式 ---- */

	var modeManual = E('input', {
		'type': 'radio',
		'name': 'photonicat-led-mode',
		'id': 'photonicat-led-manual',
		'value': 'manual'
	});

	var modeFollow = E('input', {
		'type': 'radio',
		'name': 'photonicat-led-mode',
		'id': 'photonicat-led-follow',
		'value': 'follow'
	});

	/* ---- 手动图案 ---- */

	var onTime = numberInput(500, { 'min': 0, 'max': LED_MAX, 'style': 'width:8em' });
	var offTime = numberInput(500, { 'min': 0, 'max': LED_MAX, 'style': 'width:8em' });
	var repeat = numberInput(0, { 'min': 0, 'max': LED_MAX, 'style': 'width:8em' });
	var manualPreview = new LedPreview(LED_COLORS.manual);

	var parseLedNumber = function(input) {
		var raw = String(input.value).trim();

		if (!/^[0-9]+$/.test(raw))
			return null;

		var value = parseInt(raw, 10);

		return (value <= LED_MAX) ? value : null;
	};

	var manualValues = function() {
		return {
			on: parseLedNumber(onTime),
			off: parseLedNumber(offTime),
			repeat: parseLedNumber(repeat)
		};
	};

	function syncManual() {
		var values = manualValues();

		/* 输入非法时按 0 预览，真正的问题留到保存时报错。 */
		var on = values.on || 0,
		    off = values.off || 0,
		    count = values.repeat || 0;

		manualCards.highlight(presetByValues(on, off, count));
		manualPreview.update(on, off, count);
	}

	var manualCards = presetCards('solid', LED_COLORS.manual, function(key) {
		var preset = presetValues(key);

		onTime.value = preset[2];
		offTime.value = preset[3];
		repeat.value = preset[4];

		syncManual();
	});

	[ onTime, offTime, repeat ].forEach(function(input) {
		input.addEventListener('input', syncManual);
	});

	/* ---- 连通性跟随 ---- */

	var netMode = E('select', { 'class': 'cbi-input-select' },
		NETLED_MODES.map(function(entry) {
			return E('option', { 'value': entry[0] }, entry[1]);
		}));

	var netHost = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'style': 'width:14em' });
	var netIface = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'style': 'width:10em' });
	var netInterval = numberInput(10, {
		'min': LED_MIN_INTERVAL,
		'max': LED_MAX_INTERVAL,
		'style': 'width:6em'
	});

	var upPreview = new LedPreview(LED_COLORS.up);
	var downPreview = new LedPreview(LED_COLORS.down);

	function syncUp() {
		upCards.highlight(presetByValues(upPattern[0], upPattern[1], upPattern[2]));
		upPreview.update(upPattern[0], upPattern[1], upPattern[2]);
	}

	function syncDown() {
		downCards.highlight(presetByValues(downPattern[0], downPattern[1], downPattern[2]));
		downPreview.update(downPattern[0], downPattern[1], downPattern[2]);
	}

	var upCards = presetCards(null, LED_COLORS.up, function(key) {
		upPattern = presetTriple(key);
		syncUp();
	});

	var downCards = presetCards(null, LED_COLORS.down, function(key) {
		downPattern = presetTriple(key);
		syncDown();
	});

	var hostRow = E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left' }, _('Host to ping')),
		E('td', { 'class': 'td left' }, netHost)
	]);

	var ifaceRow = E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left' }, _('Interface')),
		E('td', { 'class': 'td left' }, [
			netIface,
			E('div', { 'class': 'cbi-value-description' },
				_('Name of the netifd interface, for example wan or wwan.'))
		])
	]);

	var syncModeRows = function() {
		hostRow.style.display = (netMode.value == 'ping') ? '' : 'none';
		ifaceRow.style.display = (netMode.value == 'interface') ? '' : 'none';
	};

	netMode.addEventListener('change', syncModeRows);

	/* ---- 后台服务状态 ---- */

	var statusLamp = ledLamp(1.4);
	var statusResult = E('span', {}, '—');
	var statusBy = E('span', {}, '—');
	var statusHeartbeat = E('span', {}, '—');
	var statusPattern = E('span', {}, '—');
	var statusNote = E('div');

	var modeLabel = function(value) {
		for (var i = 0; i < NETLED_MODES.length; i++)
			if (NETLED_MODES[i][0] == value)
				return NETLED_MODES[i][1];

		return value || '—';
	};

	var renderStatus = function(state) {
		if (state == null) {
			ledPaint(statusLamp, false, LED_COLORS.up);
			dom.content(statusResult, _('Not running'));
			dom.content(statusBy, '—');
			dom.content(statusHeartbeat, '—');
			dom.content(statusPattern, '—');
			dom.content(statusNote, notice(
				_('The connectivity watcher is not running, or this session may not read its state. Log in again after an upgrade.'),
				'warning'));
			return;
		}

		var now = Date.now();

		if (state.checked !== seen.checked) {
			seen.checked = state.checked;
			seen.since = now;
		}

		var interval = parseInt(state.interval, 10) || 10,
		    idle = Math.floor((now - seen.since) / 1000),
		    stale = idle > Math.max(3 * interval, 30),
		    known = (state.state == 'up' || state.state == 'down'),
		    up = (state.state == 'up');

		ledPaint(statusLamp, known && !stale, up ? LED_COLORS.up : LED_COLORS.down);

		dom.content(statusResult, !known ? _('Waiting for the first check')
			: (up ? _('Connected') : _('Disconnected')));
		dom.content(statusBy, modeLabel(state.mode) +
			(state.target ? ' (' + state.target + ')' : ''));
		dom.content(statusHeartbeat, _('%d seconds ago').format(idle));
		dom.content(statusPattern, (parseInt(state.applied, 10) == 1)
			? _('Pattern applied') : _('Pattern pending'));

		dom.content(statusNote, stale
			? notice(_('The watcher has not reported for %d seconds.').format(idle), 'warning')
			: E([]));
	};

	var refreshStatus = function() {
		return readNetLedState().then(renderStatus);
	};

	/* 只有跟随模式才需要读状态文件。 */
	pane.photonicatRefresh = function() {
		return (mode == 'follow') ? refreshStatus() : Promise.resolve();
	};

	/* ---- 组装 ---- */

	var manualBox = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Manual Pattern')),
		E('div', { 'class': 'cbi-section-descr' },
			_('The pattern is sent to the PMU once and then kept until it is changed again or the PMU resets.')),
		E('h4', {}, _('Presets')),
		manualCards.node,
		rows([
			[ _('On time'), [
				onTime,
				E('div', { 'class': 'cbi-value-description' },
					_('PMU time units; the unit is defined by the PMU firmware.'))
			] ],
			[ _('Off time'), offTime ],
			[ _('Repetitions'), [
				repeat,
				E('div', { 'class': 'cbi-value-description' },
					_('Zero repeats the pattern forever.'))
			] ]
		]),
		E('h4', {}, _('Preview')),
		manualPreview.node,
		E('div', { 'class': 'cbi-value-description' },
			_('The preview assumes one PMU time unit is one millisecond; the real speed is defined by the PMU firmware.'))
	]);

	var followBox = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('Follow Network Connectivity')),
		E('div', { 'class': 'cbi-section-descr' },
			_('A background service checks the connectivity and switches the LED when the state changes. This keeps working while no browser is open.')),
		E('h4', {}, _('Watcher Status')),
		statusNote,
		rows([
			[ _('Connectivity'), E('div', { 'style': 'display:flex;align-items:center;gap:.5em' },
				[ statusLamp, statusResult ]) ],
			[ _('Checked by'), statusBy ],
			[ _('Last heartbeat'), statusHeartbeat ],
			[ _('LED pattern'), statusPattern ]
		]),
		E('h4', {}, _('Detection')),
		rows([
			[ _('Detect connectivity by'), netMode ],
			hostRow,
			ifaceRow,
			[ _('Check interval (seconds)'), netInterval ]
		]),
		E('h4', {}, _('LED while connected')),
		upCards.node,
		upPreview.node,
		E('h4', {}, _('LED while disconnected')),
		downCards.node,
		downPreview.node
	]);

	var setMode = function(value) {
		mode = value;
		modeManual.checked = (value == 'manual');
		modeFollow.checked = (value == 'follow');
		manualBox.style.display = (value == 'manual') ? '' : 'none';
		followBox.style.display = (value == 'follow') ? '' : 'none';
	};

	modeManual.addEventListener('change', function() {
		if (modeManual.checked)
			setMode('manual');
	});

	modeFollow.addEventListener('change', function() {
		if (modeFollow.checked) {
			setMode('follow');
			/* 轮询最长要等 5 秒才读到状态，这里立刻读一次。 */
			refreshStatus();
		}
	});

	pane.appendChild(message);

	pane.appendChild(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('LED Mode')),
		E('div', { 'style': 'display:flex;gap:1.5em;flex-wrap:wrap' }, [
			E('label', { 'for': 'photonicat-led-manual', 'style': 'cursor:pointer' },
				[ modeManual, ' ', _('Manual Pattern') ]),
			E('label', { 'for': 'photonicat-led-follow', 'style': 'cursor:pointer' },
				[ modeFollow, ' ', _('Follow Network Connectivity') ])
		]),
		E('div', { 'class': 'cbi-section-descr' },
			_('The two modes are exclusive: saving in one mode turns the other off.'))
	]));

	pane.appendChild(manualBox);
	pane.appendChild(followBox);

	/* ---- 保存 ---- */

	var writeConfig = function(enabled) {
		if (uci.get(NETLED_CONFIG, NETLED_SECTION) == null)
			uci.add(NETLED_CONFIG, 'settings', NETLED_SECTION);

		uci.set(NETLED_CONFIG, NETLED_SECTION, 'enabled', enabled ? '1' : '0');
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'mode', netMode.value);
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'host', netHost.value.trim() || '223.5.5.5');
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'interface', netIface.value.trim() || 'wan');
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'interval',
			String(parseInt(netInterval.value, 10) || 10));
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'up_on', String(upPattern[0]));
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'up_off', String(upPattern[1]));
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'up_repeat', String(upPattern[2]));
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'down_on', String(downPattern[0]));
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'down_off', String(downPattern[1]));
		uci.set(NETLED_CONFIG, NETLED_SECTION, 'down_repeat', String(downPattern[2]));

		/*
		 * LuCI 的 uci 模块没有 commit()：save() 把改动写入暂存，apply() 才
		 * 真正 uci commit 落盘。save() 返回 promise，必须等它完成再 apply，
		 * 否则 apply 可能赶在暂存写入之前。
		 */
		return Promise.resolve(uci.save())
			.then(function() { return uci.apply(); })
			.then(function(rv) {
				if (rv != null && rv !== 0 && rv !== true)
					throw new Error('uci apply failed');

				return callSetInitAction('pcat-netled', 'restart');
			});
	};

	var validateFollow = function() {
		var interval = parseInt(netInterval.value, 10);

		if (!/^[0-9]+$/.test(String(netInterval.value).trim()) ||
		    interval < LED_MIN_INTERVAL || interval > LED_MAX_INTERVAL)
			return _('The check interval must be between %d and %d seconds.')
				.format(LED_MIN_INTERVAL, LED_MAX_INTERVAL);

		if (netMode.value == 'ping' && netHost.value.trim() == '')
			return _('Enter the host to ping.');

		if (netMode.value == 'interface' && netIface.value.trim() == '')
			return _('Enter the name of the interface to watch.');

		return null;
	};

	var save = function() {
		dom.content(message, E([]));

		if (mode == 'manual') {
			var values = manualValues();

			if (values.on == null || values.off == null || values.repeat == null) {
				dom.content(message, notice(
					_('On time, off time and repetitions must be whole numbers between 0 and %d.')
						.format(LED_MAX), 'error'));
				return Promise.resolve();
			}

			/*
			 * 先停掉跟随服务，否则它会在下一次连通性变化时覆盖手动图案。
			 * 停服后 init.d 会删除状态文件，界面随即显示“未运行”。
			 */
			return writeConfig(false)
				.then(function() {
					return photonicat.setNetStatusLed(values.on, values.off, values.repeat);
				})
				.then(function(res) {
					dom.content(message, res.ok
						? notice(_('The LED pattern was sent to the PMU.'), 'success')
						: notice(_('Failed to send the LED pattern.'), 'error'));

					return refreshStatus();
				})
				.catch(function(err) {
					dom.content(message, notice(
						_('Failed to apply the manual pattern: %s').format(err), 'error'));
				});
		}

		var invalid = validateFollow();

		if (invalid != null) {
			dom.content(message, notice(invalid, 'error'));
			return Promise.resolve();
		}

		return writeConfig(true)
			.then(function() {
				dom.content(message, notice(
					_('The connectivity mode was saved and the watcher restarted.'), 'success'));

				return refreshStatus();
			})
			.catch(function(err) {
				dom.content(message, notice(
					_('Failed to save the connectivity mode: %s').format(err), 'error'));
			});
	};

	/* ---- 载入 ---- */

	var load = function() {
		dom.content(message, E([]));

		/* 配置文件缺失时也要能渲染表单，因此忽略加载失败并回落到默认值。 */
		return uci.load(NETLED_CONFIG).catch(function() { return null; }).then(function() {
			var cfg = function(name, fallback) {
				var value = uci.get(NETLED_CONFIG, NETLED_SECTION, name);

				return (value == null || value === '') ? fallback : value;
			};

			upPattern = [
				parseInt(cfg('up_on', 1000), 10) || 0,
				parseInt(cfg('up_off', 0), 10) || 0,
				parseInt(cfg('up_repeat', 0), 10) || 0
			];
			downPattern = [
				parseInt(cfg('down_on', 0), 10) || 0,
				parseInt(cfg('down_off', 0), 10) || 0,
				parseInt(cfg('down_repeat', 0), 10) || 0
			];

			netMode.value = cfg('mode', 'ping');
			netHost.value = cfg('host', '223.5.5.5');
			netIface.value = cfg('interface', 'wan');
			netInterval.value = cfg('interval', '10');

			/* 手动图案不在 UCI 里，重置时回到默认值。 */
			onTime.value = 500;
			offTime.value = 500;
			repeat.value = 0;

			syncManual();
			syncUp();
			syncDown();
			syncModeRows();
			setMode(cfg('enabled', '0') == '1' ? 'follow' : 'manual');
		});
	};

	pane.appendChild(E('div', { 'class': 'cbi-page-actions' }, [
		E('button', {
			'class': 'cbi-button cbi-button-save important',
			'click': ui.createHandlerFn(this, function() {
				return save().catch(function(err) {
					dom.content(message, notice(
						_('Failed to save the connectivity mode: %s').format(err), 'error'));
				});
			})
		}, _('Save & Apply')),
		E('button', {
			'class': 'cbi-button cbi-button-reset',
			'click': ui.createHandlerFn(this, function() {
				return load().then(function() { return pane.photonicatRefresh(); });
			})
		}, _('Reset'))
	]));

	/*
	 * 预览用定时器重绘。页面被隐藏或切到其他 tab 时 offsetParent 为 null，
	 * 此时直接跳过，不做无谓的样式写入。
	 */
	window.setInterval(function() {
		if (pane.offsetParent === null)
			return;

		manualPreview.tick();
		upPreview.tick();
		downPreview.tick();
	}, PREVIEW_TICK);

	return load().then(function() { return pane.photonicatRefresh(); });
}

/* ---------- 视图 ---------- */

return view.extend({
	render: function() {
		var group = new TabGroup([
			{
				name: 'overview',
				title: _('Overview'),
				description: _('Live status reported by the PMU.'),
				render: renderOverview
			},
			{
				name: 'schedule',
				title: _('Power Schedule'),
				description: _('Scheduled power-on and shutdown events.'),
				render: renderSchedule
			},
			{
				name: 'autostart',
				title: _('Charger Auto Start'),
				description: _('Power on when a charger is connected and shut down again after a timeout.'),
				render: renderAutoStart
			},
			{
				name: 'led',
				title: _('Network LED'),
				description: _('Blink pattern of the network status LED.'),
				render: renderLed
			},
			{
				name: 'cpu',
				title: _('CPU Scheduler'),
				description: _('Daemon managed CPU frequency, core hotplugging and live scheduling status.'),
				render: renderCpuScheduler
			},
			{
				name: 'thermal',
				title: _('Temperature Management'),
				description: _('Temperature curves and thresholds applied by the daemon.'),
				render: renderCpuThermal
			}
		]);

		var node = group.render(),
		    overview = group.container('overview'),
		    autostart = group.container('autostart'),
		    led = group.container('led'),
		    cpu = group.container('cpu'),
		    thermal = group.container('thermal');

		/*
		 * 每个 tab 在渲染时已经各自发起了首轮加载，这里只挂轮询：
		 * 概览整表刷新，充电自启只更新倒计时，不覆盖用户正在编辑的值，
		 * 网络指示灯只读后台服务的心跳（仅跟随模式才发请求），
		 * CPU 调度器与温度管理只刷新只读展示区，表单只在首轮与保存后写回。
		 * 首轮加载失败时 pane 上可能没有刷新函数，所以逐个判空。
		 */
		poll.add(function() {
			return Promise.all([
				typeof(overview.photonicatRefresh) == 'function'
					? overview.photonicatRefresh() : null,
				typeof(autostart.photonicatRefresh) == 'function'
					? autostart.photonicatRefresh(false) : null,
				typeof(led.photonicatRefresh) == 'function'
					? led.photonicatRefresh() : null,
				typeof(cpu.photonicatRefresh) == 'function'
					? cpu.photonicatRefresh() : null,
				typeof(thermal.photonicatRefresh) == 'function'
					? thermal.photonicatRefresh() : null
			]);
		}, 5);

		return node;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
