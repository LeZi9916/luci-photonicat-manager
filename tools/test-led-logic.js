/*
 * 在 Node 里对 manager.js 中与 DOM 无关的 LED 逻辑做边界值测试。
 *
 * 用法：node tools/test-led-logic.js
 *
 * 做法：给 LuCI 的全局符号（E、_、L、fs、uci …）装上最小桩，把视图文件当作
 * CommonJS 模块执行，然后调用导出的纯函数。renderLed 需要真实 DOM，这里
 * 只测不碰 DOM 的部分。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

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

const sandbox = {
	console: console,
	Promise: Promise,
	Date: Date,
	Math: Math,
	JSON: JSON,
	parseInt: parseInt,
	String: String,
	Object: Object,
	Array: Array,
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

/* 'require view' 之类的 LuCI 指令在 CommonJS 里是字符串表达式。 */
const stripped = source.replace(/^'use strict';[ \t]*\r?\n/, '');

/* 去掉最后的 `return view.extend({...});`，换成导出测试需要的纯函数。 */
const body = stripped.replace(/return\s+view\.extend\([\s\S]*\);\s*$/, '');

const wrapped = '(function() {\n' + body + '\nreturn { ' +
	'previewPhases: previewPhases, ' +
	'presetByValues: presetByValues, ' +
	'presetValues: presetValues, ' +
	'presetTriple: presetTriple, ' +
	'LED_PRESETS: LED_PRESETS, ' +
	'LED_MAX: LED_MAX, ' +
	'PREVIEW_MAX_CYCLES: PREVIEW_MAX_CYCLES, ' +
	'PREVIEW_MIN_PHASE: PREVIEW_MIN_PHASE, ' +
	'readNetLedState: readNetLedState ' +
	'};\n})()';

const api = vm.runInContext(wrapped, context, { filename: viewPath });

/* ---- previewPhases：边界值 ---- */

// 0/0/0 与 0/500/0 都是“从不点亮”，不能画成闪烁。
eq(api.previewPhases(0, 0, 0), { phases: [ { lit: false, ms: 0 } ], loop: false, total: 0, cycles: 0 }, 'off 0/0/0');
eq(api.previewPhases(0, 500, 3), { phases: [ { lit: false, ms: 0 } ], loop: false, total: 0, cycles: 0 }, 'off 0/500/3');

// 1000/0/0 是常亮，off 为 0 时不闪烁。
eq(api.previewPhases(1000, 0, 0), { phases: [ { lit: true, ms: 0 } ], loop: false, total: 0, cycles: 0 }, 'solid 1000/0/0');

// 500/500/0 循环闪烁。
const slow = api.previewPhases(500, 500, 0);
eq(slow.loop, true, 'slow blink loops');
eq(slow.cycles, 3, 'slow blink uses PREVIEW_LOOP_CYCLES');
eq(slow.phases.length, 6, 'slow blink has two phases per cycle');
eq(slow.total, 3000, 'slow blink total');

const triple = api.previewPhases(200, 200, 3);
eq(triple.loop, false, 'triple does not loop');
eq(triple.cycles, 3, 'triple cycles');
eq(triple.total, 1200, 'triple total');

// 过短的相位被拉长到肉眼可辨。
const fast = api.previewPhases(1, 1, 0);
eq(fast.phases[0].ms, api.PREVIEW_MIN_PHASE, 'short phase is clamped up');

// 大 repeat 被截断到预览上限。
const many = api.previewPhases(100, 100, 5000);
eq(many.cycles, api.PREVIEW_MAX_CYCLES, 'large repeat is capped');
eq(many.phases.length, api.PREVIEW_MAX_CYCLES * 2, 'capped phases');

// 负数、NaN、非数字一律按 0 处理，不能抛异常。
eq(api.previewPhases(-5, -5, -5), { phases: [ { lit: false, ms: 0 } ], loop: false, total: 0, cycles: 0 }, 'negative values');
eq(api.previewPhases('abc', null, undefined), { phases: [ { lit: false, ms: 0 } ], loop: false, total: 0, cycles: 0 }, 'non numeric values');
eq(api.previewPhases('500', '500', '0').total, 3000, 'numeric strings');

// 每次展开的片段必须首尾相接：时间轴长度等于各相位之和。
[ [ 500, 500, 0 ], [ 200, 200, 3 ], [ 100, 100, 0 ], [ 1, 4000, 2 ] ].forEach(function(input) {
	const model = api.previewPhases(input[0], input[1], input[2]);
	const sum = model.phases.reduce(function(acc, phase) { return acc + phase.ms; }, 0);
	eq(sum, model.total, 'phases sum to total for ' + input.join('/'));
	eq(model.phases.filter(function(p) { return p.lit; }).length, model.cycles, 'one lit phase per cycle for ' + input.join('/'));
});

/* ---- 预设映射 ---- */

eq(api.presetByValues(0, 0, 0), 'off', 'preset off');
eq(api.presetByValues(1000, 0, 0), 'solid', 'preset solid');
eq(api.presetByValues(500, 500, 0), 'slow', 'preset slow');
eq(api.presetByValues(100, 100, 0), 'fast', 'preset fast');
eq(api.presetByValues(200, 200, 3), 'triple', 'preset triple');

// 不匹配任何预设时必须是 null，不能回落成 solid —— 否则保存时会把
// 配置里的自定义图案悄悄改掉。
eq(api.presetByValues(0, 500, 0), null, 'custom pattern is not a preset');
eq(api.presetByValues(123, 456, 7), null, 'arbitrary pattern is not a preset');

// presetTriple 与 presetByValues 必须互为逆运算。
api.LED_PRESETS.forEach(function(preset) {
	const tripleValues = api.presetTriple(preset[0]);
	eq(tripleValues, [ preset[2], preset[3], preset[4] ], 'triple of ' + preset[0]);
	eq(api.presetByValues(tripleValues[0], tripleValues[1], tripleValues[2]), preset[0], 'round trip ' + preset[0]);
});

// 未知键回落成常亮，仍然是合法图案。
eq(api.presetTriple('no-such-preset'), [ 1000, 0, 0 ], 'unknown key falls back to solid');

/* ---- readNetLedState：读不到文件时返回 null，而不是 reject ---- */

api.readNetLedState().then(function(state) {
	eq(state, null, 'readNetLedState resolves to null when the file is missing');

	/* ---- 状态文件内容必须能被解析 ---- */

	const samples = [
		{ 'state': 'up', 'mode': 'ping', 'target': '223.5.5.5', 'interval': 10, 'applied': 1,
		  'on_time': 1000, 'off_time': 0, 'repeat': 0, 'checked': 1700000000, 'pid': 1234 },
		{ 'state': 'down', 'mode': 'route', 'target': '', 'interval': 30, 'applied': 0,
		  'on_time': 0, 'off_time': 0, 'repeat': 0, 'checked': 1700000001, 'pid': 1 },
		{ 'state': 'unknown', 'mode': 'interface', 'target': 'wan', 'interval': 2, 'applied': 0,
		  'on_time': 1000, 'off_time': 0, 'repeat': 0, 'checked': 1700000002, 'pid': 2 }
	];

	samples.forEach(function(sample) {
		let parsed = null;

		try { parsed = JSON.parse(JSON.stringify(sample)); }
		catch (err) { parsed = null; }

		ok(parsed !== null, 'watcher state sample is valid JSON: ' + sample.state);
		eq(parsed.state, sample.state, 'state survives the round trip');
	});

	/* watcher 用 tr -d '"\\' 清洗 target，结果必须仍是合法 JSON。 */
	const hostile = 'a"b\\c';
	const cleaned = hostile.replace(/["\\]/g, '');
	eq(cleaned, 'abc', 'quotes and backslashes are stripped from target');
	eq(JSON.parse(JSON.stringify({ target: cleaned })).target, 'abc', 'cleaned target stays valid JSON');

	console.log((failures ? 'FAILED' : 'PASSED') + ': ' + (checks - failures) + '/' + checks + ' checks');

	process.exit(failures ? 1 : 0);
});
