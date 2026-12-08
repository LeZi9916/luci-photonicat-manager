/*
 * 在 Node 里对 manager.js 中与 DOM 无关的 CPU 调度与温度曲线逻辑做边界值测试。
 *
 * 用法：node tools/test-cpu-logic.js
 *
 * 做法与 tools/test-led-logic.js 相同：给 LuCI 的全局符号（E、_、L、fs、uci …）
 * 装上最小桩，把视图文件当作 CommonJS 模块执行，然后调用导出的纯函数。
 * renderCpuScheduler 与 renderCpuThermal 需要真实 DOM，这里只测不碰 DOM 的部分。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const viewPath = path.join(__dirname, '..', 'htdocs', 'luci-static', 'resources', 'view', 'photonicat', 'manager.js');
const source = fs.readFileSync(viewPath, 'utf8');

let failures = 0;
let checks = 0;

function ok(condition, label, detail) {
	checks++;

	if (condition)
		return;

	failures++;
	console.error('FAIL  ' + label + (detail === undefined ? '' : '  -> ' + JSON.stringify(detail)));
}

function eq(actual, expected, label) {
	ok(JSON.stringify(actual) === JSON.stringify(expected), label, { actual: actual, expected: expected });
}

/* ---- 最小 LuCI 环境 ---- */

/*
 * 注意：沙箱里不要覆盖 String / Object / Array 等内建对象。传入宿主机的
 * String 会让上下文里的字符串字面量改用宿主机的 String.prototype，下面的
 * format 桩就装不到它们上面。视图只用标准内建，所以直接用上下文自带的。
 */
const sandbox = {
	console: console,
	Promise: Promise,
	Date: Date,
	Math: Math,
	JSON: JSON,
	parseInt: parseInt,
	parseFloat: parseFloat,
	isNaN: isNaN,
	window: { setInterval: function() { return 0; } },
	HTMLTableRowElement: function() {},
	_: function(text) { return text; },
	E: function() { throw new Error('E() must not be called in the pure logic tests'); },
	L: { resolveDefault: function(promise, fallback) { return Promise.resolve(promise).catch(function() { return fallback; }); } },
	fs: { read: function() { return Promise.reject(new Error('no file')); } },
	uci: { load: function() { return Promise.resolve([]); }, get: function() { return null; } },
	rpc: { declare: function() { return function() { return Promise.resolve({}); }; } },
	poll: { add: function() {} },
	ui: { createHandlerFn: function() { return function() {}; } },
	dom: { content: function() {} },
	view: { extend: function(obj) { return obj; } },
	photonicat: {
		days: [],
		bits: {},
		maxEventsPerAction: 6,
		readStatus: function() { return Promise.resolve(null); },
		readFirmwareVersion: function() { return Promise.resolve(''); },
		readSchedule: function() { return Promise.resolve([]); },
		readAutoStart: function() { return Promise.resolve(null); },
		setNetStatusLed: function() { return Promise.resolve({ ok: true }); },
		buildScheduleEntry: function(entry) { return entry; }
	},
	require: function() { return {}; }
};

sandbox.global = sandbox;

const context = vm.createContext(sandbox);

/*
 * LuCI 给 String.prototype 装了 format()，视图里到处在用。vm 上下文有自己
 * 一套内建对象，沙箱里的字符串字面量用的是上下文的 String.prototype，所以
 * 这个方法必须装在上下文里，而不是宿主机的原型上。
 * 语义与 LuCI 一致：%s / %d / %f 依次消费后面的参数，%j 走 JSON，%% 输出
 * 一个百分号。位置参数（%1$s）这里用不到，不实现。
 */
vm.runInContext(
	'(function() {' +
	'if (typeof(String.prototype.format) != "function") {' +
	'String.prototype.format = function() {' +
	'var args = Array.prototype.slice.call(arguments), next = 0;' +
	'return this.replace(/%([sdifj%])/g, function(match, kind) {' +
	'if (kind == "%") return "%";' +
	'var value = args[next++];' +
	'if (kind == "d" || kind == "i") return String(parseInt(value, 10));' +
	'if (kind == "f") return String(parseFloat(value));' +
	'if (kind == "j") return JSON.stringify(value);' +
	'return String(value);' +
	'});' +
	'};' +
	'}' +
	'})()',
	context,
	{ filename: 'luci-format-stub.js' });

/* 'require view' 之类的 LuCI 指令在 CommonJS 里是字符串表达式。 */
const stripped = source.replace(/^'use strict';[ \t]*\r?\n/, '');

/* 去掉最后的 `return view.extend({...});`，换成导出测试需要的纯函数。 */
const body = stripped.replace(/return\s+view\.extend\([\s\S]*\);\s*$/, '');

const wrapped = '(function() {\n' + body + '\nreturn { ' +
	'formatMHz: formatMHz, ' +
	'formatLimitMHz: formatLimitMHz, ' +
	'formatCores: formatCores, ' +
	'cpuList: cpuList, ' +
	'validateVoltageTable: validateVoltageTable, ' +
	'schedulerTakeoverCheck: schedulerTakeoverCheck, ' +
	'thermalCurvePoints: thermalCurvePoints, ' +
	'thermalCurveText: thermalCurveText, ' +
	'THERMAL_CURVE_MAX_POINTS: THERMAL_CURVE_MAX_POINTS, ' +
	'KERNEL_THERMAL_CHOICES: KERNEL_THERMAL_CHOICES, ' +
	'readInt: readInt, ' +
	'readDecimal: readDecimal, ' +
	'readCheckbox: readCheckbox ' +
	'};\n})()';

const api = vm.runInContext(wrapped, context, { filename: viewPath });

/* ---- 频率与核心数的展示 ---- */

// 守护进程用 kHz，界面统一换算成 MHz。
eq(api.formatMHz(1416000), '1416 MHz', 'formatMHz converts kHz to MHz');
eq(api.formatMHz(408000), '408 MHz', 'formatMHz of the lowest step');
eq(api.formatMHz(0), '0 MHz', 'formatMHz of zero');
eq(api.formatMHz('abc'), '?', 'formatMHz of a non number');
eq(api.formatMHz(undefined), '?', 'formatMHz of undefined');

// 热限制里的 0 表示“未限制”，不能显示成 0 MHz。
eq(api.formatLimitMHz(0), 'unlimited', 'a zero thermal cap is unlimited');
eq(api.formatLimitMHz(1104000), '1104 MHz', 'a non zero thermal cap shows MHz');

eq(api.formatCores(0), 'unlimited', 'a zero core cap is unlimited');
eq(api.formatCores(2), '2', 'a non zero core cap shows the number');
eq(api.formatCores('x'), '?', 'formatCores of a non number');

eq(api.cpuList([ 0, 1, 2 ]), '0, 1, 2', 'cpuList joins the indexes');
eq(api.cpuList([]), 'none', 'cpuList of an empty list');
eq(api.cpuList(null), 'none', 'cpuList of null');

/* ---- 电压表校验 ---- */

// 空串表示读设备，必须放行。
eq(api.validateVoltageTable(''), null, 'an empty voltage table is valid');
eq(api.validateVoltageTable('   '), null, 'a blank voltage table is valid');

eq(api.validateVoltageTable('1000000000:1150000'), null, 'a single item is valid');
eq(api.validateVoltageTable('1000000000:1150000;2000000000:1250000'), null, 'two items are valid');
eq(api.validateVoltageTable(' 1000000000:1150000 ; 2000000000:1250000 '), null, 'surrounding spaces are tolerated');
eq(api.validateVoltageTable('1000000000:1150000;;'), null, 'empty items are skipped');

ok(api.validateVoltageTable('0:1150000') !== null, 'a zero frequency is rejected');
ok(api.validateVoltageTable('1000000000:0') !== null, 'a zero voltage is rejected');
ok(api.validateVoltageTable('1000000000') !== null, 'a missing separator is rejected');
ok(api.validateVoltageTable('1000000000:1150000:7') !== null, 'a third field is rejected');
ok(api.validateVoltageTable('abc:1150000') !== null, 'a non numeric frequency is rejected');
ok(api.validateVoltageTable('-5:1150000') !== null, 'a negative frequency is rejected');
ok(api.validateVoltageTable('1.5:1150000') !== null, 'a fractional frequency is rejected');

/* ---- 接管判定：顺序与守护进程 CpuCapabilities.CanTakeOver 一致 ---- */

function caps(overrides) {
	return Object.assign({
		availableFrequenciesKHz: [ 408000, 1416000, 1992000 ],
		availableGovernors: [ 'schedutil', 'userspace' ],
		deviceMinFreqKHz: 408000,
		deviceMaxFreqKHz: 1992000,
		presentCpus: [ 0, 1, 2, 3 ],
		canChangeGovernor: true,
		canSetSpeed: true,
		canHotplug: true,
		opPoints: []
	}, overrides || {});
}

eq(api.schedulerTakeoverCheck({ capabilities: caps() }), null, 'a capable device may take over');

// 配置读不到时按“守护进程未应答”处理，而不是谎称设备不支持。
ok(/pcat daemon did not answer/.test(api.schedulerTakeoverCheck(null) || ''), 'null config reports the daemon as unavailable');

// 判定顺序：IsUsable → CanChangeGovernor → CanSetSpeed → userspace。
ok(/no usable CPU frequency domain/.test(api.schedulerTakeoverCheck({
	capabilities: caps({ availableFrequenciesKHz: [] })
}) || ''), 'an empty frequency list blocks the takeover');

ok(/no usable CPU frequency domain/.test(api.schedulerTakeoverCheck({
	capabilities: caps({ presentCpus: [] })
}) || ''), 'no present CPUs blocks the takeover');

ok(/change the CPU governor/.test(api.schedulerTakeoverCheck({
	capabilities: caps({ canChangeGovernor: false, canSetSpeed: false })
}) || ''), 'an unwritable governor is reported before set speed');

ok(/set CPU speeds from userspace/.test(api.schedulerTakeoverCheck({
	capabilities: caps({ canSetSpeed: false })
}) || ''), 'a missing scaling_setspeed blocks the takeover');

ok(/userspace governor is not available/.test(api.schedulerTakeoverCheck({
	capabilities: caps({ availableGovernors: [ 'schedutil' ] })
}) || ''), 'a missing userspace governor blocks the takeover');

/* ---- 温度曲线的解析与序列化 ---- */

// 与守护进程的默认曲线一致，必须无损往返。
const defaultCurve = '55:1992000;62:1416000;68:1104000;72:816000;76:600000;80:408000';
eq(api.thermalCurvePoints(defaultCurve), [
	[ 55, 1992000 ], [ 62, 1416000 ], [ 68, 1104000 ],
	[ 72, 816000 ], [ 76, 600000 ], [ 80, 408000 ]
], 'the default frequency curve parses');

eq(api.thermalCurveText(api.thermalCurvePoints(defaultCurve)), defaultCurve, 'the default curve round trips');

eq(api.thermalCurvePoints('78:2;84:1'), [ [ 78, 2 ], [ 84, 1 ] ], 'the default core curve parses');
eq(api.thermalCurvePoints(' 78 : 2 ; 84 : 1 '), [ [ 78, 2 ], [ 84, 1 ] ], 'spaces around the values are tolerated');

// 核心曲线允许为空（表示不限制核心数）。
eq(api.thermalCurvePoints(''), [], 'an empty curve parses to no points');
eq(api.thermalCurvePoints(null), [], 'a null curve parses to no points');
eq(api.thermalCurvePoints(undefined), [], 'an undefined curve parses to no points');
eq(api.thermalCurveText([]), '', 'no points serialize to an empty string');

// 无法解析的条目被丢弃，而不是变成 NaN 点位。
eq(api.thermalCurvePoints('55:1992000;garbage;62:1416000'), [ [ 55, 1992000 ], [ 62, 1416000 ] ], 'unparsable items are dropped');
eq(api.thermalCurvePoints('55:1992000;;62:1416000;'), [ [ 55, 1992000 ], [ 62, 1416000 ] ], 'trailing separators are dropped');
eq(api.thermalCurvePoints('55:1992000:7'), [], 'an item with three fields is dropped');
eq(api.thermalCurvePoints('55:abc'), [], 'a non numeric limit is dropped');

// 点数上限与守护进程 ThermalCurve.MaximumPoints 一致。
eq(api.THERMAL_CURVE_MAX_POINTS, 8, 'the curve point limit matches the daemon');

/* ---- 表单读取 ---- */

function input(value) {
	return { value: value, checked: false };
}

eq(api.readInt(input('100')), 100, 'readInt reads a whole number');
eq(api.readInt(input(' 100 ')), 100, 'readInt trims spaces');
eq(api.readInt(input('0')), 0, 'readInt reads zero');
eq(api.readInt(input('')), null, 'readInt rejects an empty field');
eq(api.readInt(input('-1')), null, 'readInt rejects a negative number');
eq(api.readInt(input('1.5')), null, 'readInt rejects a fraction');
eq(api.readInt(input('abc')), null, 'readInt rejects text');

eq(api.readDecimal(input('0.5')), 0.5, 'readDecimal reads a fraction');
eq(api.readDecimal(input('1')), 1, 'readDecimal reads a whole number');
eq(api.readDecimal(input('0.01')), 0.01, 'readDecimal reads the smallest factor');
eq(api.readDecimal(input('')), null, 'readDecimal rejects an empty field');
eq(api.readDecimal(input('-0.5')), null, 'readDecimal rejects a negative number');
eq(api.readDecimal(input('abc')), null, 'readDecimal rejects text');

eq(api.readCheckbox({ checked: true }), 1, 'a checked box is 1');
eq(api.readCheckbox({ checked: false }), 0, 'an unchecked box is 0');

// 守护进程只接受 Raise 与 Keep 两个值。
eq(api.KERNEL_THERMAL_CHOICES, [ 'Raise', 'Keep' ], 'the kernel thermal choices match the daemon');

console.log((failures ? 'FAILED' : 'PASSED') + ': ' + (checks - failures) + '/' + checks + ' checks');

process.exit(failures ? 1 : 0);
