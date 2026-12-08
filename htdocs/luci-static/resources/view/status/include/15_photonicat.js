'use strict';
'require baseclass';
'require dom';
'require photonicat';

/*
 * 状态概览页（luci/admin/status/overview）上的“设备”分类。
 *
 * LuCI 的概览页会列出 /www/luci-static/resources/view/status/include/ 下
 * 所有 *.js，并按文件名排序渲染；本文件因此落在“状态”分类（10_system.js）
 * 之后、内存（20_memory.js）之前。
 *
 * 与守护进程约定一致：百分比被放大 100 倍，电压单位为毫伏。
 */

function pad2(n) {
	return (n < 10 ? '0' : '') + n;
}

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

function nextEvent(schedule) {
	var enabled = schedule.filter(function(entry) { return entry.enabled });

	if (!enabled.length)
		return null;

	/*
	 * 按一周内的分钟数排序，取最近的一条。星期位以 bit 0 = 周日计，
	 * 这里换算成以周一为 0 的序号，与 nowMinutes 的算法一致。
	 * 只处理每日与每周两种模式，其余模式无法可靠排序。
	 */
	var now = new Date(),
	    nowMinutes = ((now.getDay() + 6) % 7) * 1440 + now.getHours() * 60 + now.getMinutes(),
	    best = null,
	    bestDistance = null;

	var consider = function(entry, minutes) {
		var distance = (minutes - nowMinutes + 10080) % 10080;

		if (bestDistance == null || distance < bestDistance) {
			bestDistance = distance;
			best = entry;
		}
	};

	for (var i = 0; i < enabled.length; i++) {
		var entry = enabled[i];

		if ((entry.enableBits & photonicat.bits.dow) != 0) {
			for (var bit = 0; bit < 7; bit++) {
				if (!(entry.dowBits & (1 << bit)))
					continue;

				/* bit 0 是周日，排在周一为 0 的序列末尾。 */
				consider(entry, ((bit + 6) % 7) * 1440 + entry.hour * 60 + entry.minute);
			}
		}
		else if ((entry.enableBits & photonicat.bits.hour) != 0) {
			consider(entry, entry.hour * 60 + entry.minute);
		}
		else if (best == null) {
			/* 每小时或更稀有的模式无法可靠排序，仅作为兜底展示。 */
			best = entry;
		}
	}

	return best;
}

function describeEvent(entry) {
	if (entry == null)
		return _('none');

	return '%s %s:%s (%s)'.format(
		entry.action ? _('power on') : _('shut down'),
		pad2(entry.hour), pad2(entry.minute), scheduleMode(entry));
}

return baseclass.extend({
	title: _('Device'),

	load: function() {
		return Promise.all([
			photonicat.readStatus(),
			photonicat.readFirmwareVersion(),
			photonicat.readSchedule(),
			photonicat.readAutoStart()
		]);
	},

	render: function(data) {
		var status = data[0],
		    version = data[1],
		    schedule = data[2],
		    autostart = data[3];

		if (status == null)
			return E('em', {},
				_('The pcat daemon did not answer. Check that pcat-manager is running and that the ubus object "pcat" exists.'));

		var onBattery = parseInt(status['on-battery'], 10) != 0,
		    percentage = parseInt(status['charge-percentage'], 10),
		    next = nextEvent(schedule);

		/* 电量条；数值越界时收敛到 0..100。 */
		var level = isNaN(percentage) ? 0 : Math.max(0, Math.min(100, percentage / 100));

		/*
		 * 电量条放在“电池可用百分比”这一行的数值单元格里，与 LuCI 自身的
		 * “内存”分类做法一致，不再单独占表格上方的一行。
		 *
		 * 主题用 `.cbi-progressbar::before { content: attr(title) }` 把 title
		 * 渲染成进度条上方的文字，所以这里不要再额外插入文本节点，
		 * 否则同一个百分比会显示两次。
		 */
		var percentageCell = E('div', { 'class': 'cbi-progressbar', 'title': formatPercentage(status['charge-percentage']) },
			E('div', { 'style': 'width:%.2f%%'.format(level) }));

		var fields = [
			_('Battery Voltage'), formatVoltage(status['battery-voltage']),
			_('Battery Percentage'), percentageCell,
			_('Power Source'), onBattery ? _('Battery') : _('Charger'),
			_('Charger Voltage'), formatVoltage(status['charger-voltage']),
			_('Board Temperature'), formatTemperature(status['board-temperature']),
			_('PMU Firmware Version'), version ? version : _('unknown'),
			_('Charger Auto Start'), autostart == null
				? _('unknown')
				: (autostart.state
					? _('enabled, shutdown after %s').format(formatDuration(autostart.timeout))
					: _('disabled')),
			_('Next Scheduled Event'), describeEvent(next),
			_('Configured Events'), schedule.length
				? '%d (%s)'.format(schedule.length,
					schedule.filter(function(e) { return e.enabled }).length + ' ' + _('enabled'))
				: _('none')
		];

		var table = E('table', { 'class': 'table' });

		for (var i = 0; i < fields.length; i += 2)
			table.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, [ fields[i] ]),
				E('td', { 'class': 'td left' }, [ fields[i + 1] != null ? fields[i + 1] : '?' ])
			]));

		return table;
	}
});
