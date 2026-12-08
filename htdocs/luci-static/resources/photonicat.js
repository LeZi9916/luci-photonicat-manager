'use strict';
'require baseclass';
'require rpc';

/*
 * Thin wrapper around the ubus object `pcat` exposed by the rpcd exec plugin
 * /usr/libexec/rpcd/pcat that ships with photonicat-manager.
 *
 * Every method returns a promise. Read methods resolve to `null` when the
 * daemon or the plugin is unavailable, so that views can render a placeholder
 * instead of breaking the whole page.
 */

var callPmuStatus = rpc.declare({
	object: 'pcat',
	method: 'pmu_status',
	expect: { '': {} }
});

var callFirmwareVersion = rpc.declare({
	object: 'pcat',
	method: 'pmu_fw_version_get',
	expect: { '': {} }
});

var callScheduleGet = rpc.declare({
	object: 'pcat',
	method: 'schedule_power_event_get',
	expect: { '': {} }
});

var callScheduleSet = rpc.declare({
	object: 'pcat',
	method: 'schedule_power_event_set',
	params: [ 'event_list' ],
	expect: { '': {} }
});

var callAutoStartGet = rpc.declare({
	object: 'pcat',
	method: 'charger_on_auto_start_get',
	expect: { '': {} }
});

var callAutoStartSet = rpc.declare({
	object: 'pcat',
	method: 'charger_on_auto_start_set',
	params: [ 'state', 'timeout' ],
	expect: { '': {} }
});

var callNetStatusLedSet = rpc.declare({
	object: 'pcat',
	method: 'net_status_led_set',
	params: [ 'on_time', 'off_time', 'repeat' ],
	expect: { '': {} }
});

var callCpuSchedulerStatus = rpc.declare({
	object: 'pcat',
	method: 'cpu_scheduler_status_get',
	expect: { '': {} }
});

var callCpuSchedulerConfigGet = rpc.declare({
	object: 'pcat',
	method: 'cpu_scheduler_config_get',
	expect: { '': {} }
});

/*
 * 调度器 setter 的参数按 rpcd 插件签名的顺序声明成数组：LuCI 19.07 的
 * rpc.declare() 只认识数组式 params，对象式是后来才加的。
 *
 * 两个 setter 各自总是发送自己那组键的全部字段：守护进程只应用收到的键，
 * 而两个方法对应配置文件里互不重叠的两个小节，因此不会互相覆盖。
 */
var SCHEDULER_SET_KEYS = [
	'min_freq_khz',
	'max_freq_khz',
	'min_online_cores',
	'max_online_cores',
	'allow_cpu0_offline',
	'sample_interval_ms',
	'target_utilization',
	'idle_utilization',
	'down_hold_ms',
	'core_cooldown_ms',
	'prediction_horizon_ms',
	'ewma_alpha',
	'trend_beta',
	'spike_threshold',
	'skip_inefficient_frequencies',
	'voltage_table_microvolts',
	'on_battery_max_freq_khz'
];

var THERMAL_SET_KEYS = [
	'thermal_enabled',
	'thermal_zones',
	'thermal_interval_ms',
	'thermal_curve',
	'thermal_core_curve',
	'thermal_hysteresis_celsius',
	'thermal_emergency_celsius',
	'kernel_thermal',
	'kernel_passive_trip_celsius'
];

var callCpuSchedulerConfigSet = rpc.declare({
	object: 'pcat',
	method: 'cpu_scheduler_config_set',
	params: SCHEDULER_SET_KEYS,
	expect: { '': {} }
});

var callCpuThermalConfigGet = rpc.declare({
	object: 'pcat',
	method: 'cpu_thermal_config_get',
	expect: { '': {} }
});

var callCpuThermalConfigSet = rpc.declare({
	object: 'pcat',
	method: 'cpu_thermal_config_set',
	params: THERMAL_SET_KEYS,
	expect: { '': {} }
});

var callCpuSchedulerEnableSet = rpc.declare({
	object: 'pcat',
	method: 'cpu_scheduler_enable_set',
	params: [ 'state' ],
	expect: { '': {} }
});

/* Bit positions of ScheduleEnableBits in the daemon. */
var BIT_YEAR = 1 << 0;
var BIT_MONTH = 1 << 1;
var BIT_DAY = 1 << 2;
var BIT_HOUR = 1 << 3;
var BIT_MINUTE = 1 << 4;
var BIT_DOW = 1 << 5;

/* Bit positions of the day-of-week mask; bit 0 is Sunday. */
var DOW_SUNDAY = 1 << 0;
var DOW_MONDAY = 1 << 1;
var DOW_TUESDAY = 1 << 2;
var DOW_WEDNESDAY = 1 << 3;
var DOW_THURSDAY = 1 << 4;
var DOW_FRIDAY = 1 << 5;
var DOW_SATURDAY = 1 << 6;

var DOW_ORDER = [
	[ DOW_MONDAY, _('Monday') ],
	[ DOW_TUESDAY, _('Tuesday') ],
	[ DOW_WEDNESDAY, _('Wednesday') ],
	[ DOW_THURSDAY, _('Thursday') ],
	[ DOW_FRIDAY, _('Friday') ],
	[ DOW_SATURDAY, _('Saturday') ],
	[ DOW_SUNDAY, _('Sunday') ]
];

/* The daemon keeps at most six power-on and six shutdown events. */
var MAX_EVENTS_PER_ACTION = 6;

function toInt(value, fallback) {
	var n = parseInt(value, 10);
	return isNaN(n) ? (fallback || 0) : n;
}

function toDouble(value, fallback) {
	var n = parseFloat(value);
	return isNaN(n) ? (fallback || 0) : n;
}

/* Reads a string field, tolerating missing fields and non-string values. */
function text(entry, name, fallback) {
	if (entry == null || typeof(entry) != 'object')
		return fallback || '';

	var value = entry[name];

	return (typeof(value) == 'string') ? value : (fallback || '');
}

/* Reads an array field of integers, tolerating missing fields. */
function intArray(entry, name) {
	if (entry == null || typeof(entry) != 'object' || !Array.isArray(entry[name]))
		return [];

	return entry[name].map(function(value) { return toInt(value, 0); });
}

/* Reads an array field of strings, tolerating missing fields. */
function stringArray(entry, name) {
	if (entry == null || typeof(entry) != 'object' || !Array.isArray(entry[name]))
		return [];

	return entry[name].filter(function(value) { return typeof(value) == 'string'; });
}

/* Reads a floating point field, tolerating missing fields. */
function doubleField(entry, name, fallback) {
	if (entry == null || typeof(entry) != 'object')
		return fallback || 0;

	return toDouble(entry[name], fallback || 0);
}

/*
 * Turns the answer of a scheduler setter into one shape.
 *
 * The daemon validates and applies before it answers, so `ok` describes what
 * really happened and `error` carries its reason. A missing answer means the
 * daemon or the rpcd plugin is unreachable, which is not a rejection and
 * therefore has no error text.
 */
function setterResult(res) {
	return {
		ok: (res != null && toInt(res.ok, 0) == 1),
		error: (res != null && typeof(res.error) == 'string') ? res.error : ''
	};
}

/* Reads one integer field of a schedule element, tolerating missing fields. */
function field(entry, name, fallback) {
	if (entry == null || typeof(entry) != 'object')
		return fallback || 0;

	return toInt(entry[name], fallback || 0);
}

return baseclass.extend({
	/* Raw ubus calls; they reject when the object is missing. */
	getStatus: function() {
		return callPmuStatus();
	},

	getFirmwareVersion: function() {
		return callFirmwareVersion();
	},

	getSchedule: function() {
		return callScheduleGet();
	},

	getAutoStart: function() {
		return callAutoStartGet();
	},

	/*
	 * Setters resolve to an object with an `ok` property; `ok` is false when
	 * the daemon answered with a non-zero code or did not answer at all.
	 */
	setSchedule: function(list) {
		return L.resolveDefault(callScheduleSet(list), null).then(function(res) {
			return { ok: (res != null && toInt(res.code, 0) == 0) };
		});
	},

	setAutoStart: function(state, timeout) {
		return L.resolveDefault(callAutoStartSet(state ? 1 : 0, toInt(timeout, 0)), null).then(function(res) {
			return { ok: (res != null && toInt(res.code, 0) == 0) };
		});
	},

	setNetStatusLed: function(onTime, offTime, repeat) {
		return L.resolveDefault(callNetStatusLedSet(
			toInt(onTime, 0), toInt(offTime, 0), toInt(repeat, 0)), null).then(function(res) {
			return { ok: (res != null && toInt(res.code, 0) == 0) };
		});
	},

	/*
	 * Scheduler setters. `values` holds every key of the method in ubus
	 * spelling; the arguments are picked in the order of the declared params.
	 */
	setCpuSchedulerConfig: function(values) {
		var args = SCHEDULER_SET_KEYS.map(function(key) { return values[key]; });

		return L.resolveDefault(callCpuSchedulerConfigSet.apply(null, args), null)
			.then(setterResult);
	},

	setCpuThermalConfig: function(values) {
		var args = THERMAL_SET_KEYS.map(function(key) { return values[key]; });

		return L.resolveDefault(callCpuThermalConfigSet.apply(null, args), null)
			.then(setterResult);
	},

	setCpuSchedulerEnabled: function(enabled) {
		return L.resolveDefault(callCpuSchedulerEnableSet(enabled ? 1 : 0), null)
			.then(setterResult);
	},

	/* Resolved snapshots; they never reject. */
	readStatus: function() {
		return L.resolveDefault(callPmuStatus(), null);
	},

	readFirmwareVersion: function() {
		return L.resolveDefault(callFirmwareVersion(), null).then(function(res) {
			return (res != null && typeof(res.version) == 'string') ? res.version : '';
		});
	},

	readSchedule: function() {
		return L.resolveDefault(callScheduleGet(), null).then(function(res) {
			var list = (res != null && Array.isArray(res['event-list'])) ? res['event-list'] : [];

			return list.map(function(entry) {
				var enableBits = field(entry, 'enable-bits', 0);

				return {
					enabled: field(entry, 'enabled', 0) != 0,
					action: field(entry, 'action', 0) != 0,
					enableBits: enableBits,
					year: field(entry, 'year', 2000),
					month: field(entry, 'month', 1),
					day: field(entry, 'day', 1),
					hour: field(entry, 'hour', 0),
					minute: field(entry, 'minute', 0),
					dowBits: field(entry, 'dow-bits', 0)
				};
			});
		});
	},

	readAutoStart: function() {
		return L.resolveDefault(callAutoStartGet(), null).then(function(res) {
			if (res == null)
				return null;

			return {
				state: toInt(res.state, 0) != 0,
				timeout: toInt(res.timeout, 0),
				countdown: toInt(res.countdown, 0)
			};
		});
	},

	/*
	 * The three scheduler snapshots resolve to `null` when the daemon or the
	 * plugin is unavailable, so that a view can render a placeholder instead
	 * of breaking the page. Every field the daemon does not send falls back
	 * to the value a disabled scheduler reports.
	 */
	readCpuSchedulerStatus: function() {
		return L.resolveDefault(callCpuSchedulerStatus(), null).then(function(res) {
			if (res == null)
				return null;

			return {
				enabled: toInt(res.enabled, 0) != 0,
				governor: text(res, 'governor'),
				kernelThermal: text(res, 'kernel-thermal', 'Keep'),
				kernelThermalRaised: toInt(res['kernel-thermal-raised'], 0) != 0,
				currentFrequencyKHz: toInt(res['current-freq-khz'], 0),
				targetFrequencyKHz: toInt(res['target-freq-khz'], 0),
				minFrequencyKHz: toInt(res['min-freq-khz'], 0),
				maxFrequencyKHz: toInt(res['max-freq-khz'], 0),
				sweetSpotFrequencyKHz: toInt(res['sweet-spot-freq-khz'], 0),
				onlineCpus: intArray(res, 'online-cpus'),
				targetOnlineCores: toInt(res['target-online-cores'], 0),
				cpuUtilization: (Array.isArray(res['cpu-utilization'])
					? res['cpu-utilization'] : []).map(function(value) { return toDouble(value, 0); }),
				measuredWorkRateKHz: toDouble(res['measured-work-rate-khz'], 0),
				predictedWorkRateKHz: toDouble(res['predicted-work-rate-khz'], 0),
				temperatureCelsius: toInt(res['temperature-celsius'], 0),
				thermalMaxFrequencyKHz: toInt(res['thermal-max-freq-khz'], 0),
				thermalMaxOnlineCores: toInt(res['thermal-max-online-cores'], 0),
				thermalEmergency: toInt(res['thermal-emergency'], 0) != 0,
				lastDecision: text(res, 'last-decision'),
				lastError: text(res, 'last-error'),
				tickCount: toInt(res['tick-count'], 0),
				updatedAtUnixMs: toInt(res['updated-at-unix-ms'], 0)
			};
		});
	},

	readCpuSchedulerConfig: function() {
		return L.resolveDefault(callCpuSchedulerConfigGet(), null).then(function(res) {
			if (res == null)
				return null;

			var opPoints = (Array.isArray(res['op-points']) ? res['op-points'] : []).map(function(point) {
				return {
					frequencyKHz: field(point, 'freq-khz', 0),
					microvolts: field(point, 'microvolts', 0)
				};
			});

			return {
				options: {
					enable: toInt(res.enable, 0) != 0,
					minFreqKHz: toInt(res['min-freq-khz'], 0),
					maxFreqKHz: toInt(res['max-freq-khz'], 0),
					minOnlineCores: toInt(res['min-online-cores'], 1),
					maxOnlineCores: toInt(res['max-online-cores'], 0),
					allowCpu0Offline: toInt(res['allow-cpu0-offline'], 0) != 0,
					sampleIntervalMs: toInt(res['sample-interval-ms'], 100),
					targetUtilization: toInt(res['target-utilization'], 75),
					idleUtilization: toInt(res['idle-utilization'], 10),
					downHoldMs: toInt(res['down-hold-ms'], 2000),
					coreCooldownMs: toInt(res['core-cooldown-ms'], 3000),
					predictionHorizonMs: toInt(res['prediction-horizon-ms'], 200),
					ewmaAlpha: doubleField(res, 'ewma-alpha', 0.5),
					trendBeta: doubleField(res, 'trend-beta', 0.2),
					spikeThreshold: toInt(res['spike-threshold'], 25),
					skipInefficientFrequencies: toInt(res['skip-inefficient-frequencies'], 1) != 0,
					voltageTableMicrovolts: text(res, 'voltage-table-microvolts'),
					onBatteryMaxFreqKHz: toInt(res['on-battery-max-freq-khz'], 0)
				},
				capabilities: {
					availableFrequenciesKHz: intArray(res, 'available-frequencies-khz'),
					availableGovernors: stringArray(res, 'available-governors'),
					deviceMinFreqKHz: toInt(res['device-min-freq-khz'], 0),
					deviceMaxFreqKHz: toInt(res['device-max-freq-khz'], 0),
					transitionLatencyNs: toInt(res['transition-latency-ns'], 0),
					presentCpus: intArray(res, 'present-cpus'),
					sweetSpotFreqKHz: toInt(res['sweet-spot-freq-khz'], 0),
					canChangeGovernor: toInt(res['can-change-governor'], 0) != 0,
					canSetSpeed: toInt(res['can-set-speed'], 0) != 0,
					canHotplug: toInt(res['can-hotplug'], 0) != 0,
					opPoints: opPoints
				}
			};
		});
	},

	readCpuThermalConfig: function() {
		return L.resolveDefault(callCpuThermalConfigGet(), null).then(function(res) {
			if (res == null)
				return null;

			return {
				options: {
					thermalEnabled: toInt(res['thermal-enabled'], 1) != 0,
					thermalZones: text(res, 'thermal-zones'),
					thermalIntervalMs: toInt(res['thermal-interval-ms'], 1000),
					thermalCurve: text(res, 'thermal-curve'),
					thermalCoreCurve: text(res, 'thermal-core-curve'),
					thermalHysteresisCelsius: toInt(res['thermal-hysteresis-celsius'], 3),
					thermalEmergencyCelsius: toInt(res['thermal-emergency-celsius'], 88),
					kernelThermal: text(res, 'kernel-thermal', 'Raise'),
					kernelPassiveTripCelsius: toInt(res['kernel-passive-trip-celsius'], 90)
				},
				capabilities: {
					zoneTypes: stringArray(res, 'thermal-zone-types'),
					policies: stringArray(res, 'thermal-policies'),
					canWriteTripTemperatures: toInt(res['can-write-trip-temperatures'], 0) != 0,
					/* The daemon reports -1 when the managed zone has no critical trip. */
					criticalTripCelsius: toInt(res['critical-trip-celsius'], -1)
				}
			};
		});
	},

	/*
	 * Builds the payload accepted by `schedule_power_event_set`. Only entries
	 * that take part in the comparison are sent; the daemon derives the minute
	 * bit from `enabled` and keeps the rest of the mask as given.
	 */
	buildScheduleEntry: function(entry) {
		return {
			action: entry.action ? 1 : 0,
			enabled: entry.enabled ? 1 : 0,
			'enable-bits': toInt(entry.enableBits, 0) & 0xff,
			year: toInt(entry.year, 2000),
			month: toInt(entry.month, 1),
			day: toInt(entry.day, 1),
			hour: toInt(entry.hour, 0),
			minute: toInt(entry.minute, 0),
			'dow-bits': toInt(entry.dowBits, 0) & 0xff
		};
	},

	/* Masks of the comparison fields the daemon evaluates in UTC. */
	bits: {
		year: BIT_YEAR,
		month: BIT_MONTH,
		day: BIT_DAY,
		hour: BIT_HOUR,
		minute: BIT_MINUTE,
		dow: BIT_DOW
	},

	days: DOW_ORDER,

	maxEventsPerAction: MAX_EVENTS_PER_ACTION
});
