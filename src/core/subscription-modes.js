// @ts-check
/**
 * 订阅四模式纯函数契约（subscriptionModes v1）
 *
 * 唯一真理源：归一化、日历日资格判定、UI 能力投影与自动生命周期状态机。
 * 纯函数不访问 KV / DO / 网络 / 系统时钟（now 与 timezone 必须显式注入）。
 */

export const SUBSCRIPTION_MODES_VERSION = 1;
export const SUBSCRIPTION_MODES = /** @type {const} */ (['cycle', 'reset', 'once', 'lifetime']);
export const EXPIRY_ACTIONS = /** @type {const} */ (['delete', 'archive', 'keep']);
export const LIFECYCLE_STATES = /** @type {const} */ (['normal', 'archived', 'trashed', 'purged']);
export const DEFAULT_RETENTION_DAYS = 7;
export const RETENTION_HOURS = 168;
export const RETENTION_MS = RETENTION_HOURS * 3600 * 1000;
export const MODES_HEADER_NAME = 'X-SubsTracker-Modes';

const VALID_MODE_SET = new Set(SUBSCRIPTION_MODES);
const VALID_ACTION_SET = new Set(EXPIRY_ACTIONS);
const VALID_STATE_SET = new Set(['normal', 'archived', 'trashed']);
const VALID_PERIOD_UNITS = new Set(['day', 'month', 'year']);

/**
 * 严格校验公历 YYYY-MM-DD（拒绝 2027-02-30，允许 2028-02-29）。
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidCalendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ts = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ts)) return false;
  return new Date(ts).toISOString().slice(0, 10) === value;
}

/**
 * 将 Date / ISO / YYYY-MM-DD 转为指定 IANA 时区的 YYYY-MM-DD。
 * 无效日期或无效时区返回 null，绝不抛错或回退今天。
 * @param {string | Date | number | null | undefined} value
 * @param {string | null | undefined} timezone
 * @returns {string | null}
 */
export function getLocalDayInTimezone(value, timezone) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof timezone !== 'string' || !timezone.trim()) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return isValidCalendarDay(value.trim()) ? value.trim() : null;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone.trim(),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      })
        .formatToParts(date)
        .map((p) => [p.type, p.value])
    );
    const day = `${parts.year}-${parts.month}-${parts.day}`;
    return isValidCalendarDay(day) ? day : null;
  } catch {
    return null;
  }
}

/**
 * 将公历 YYYY-MM-DD 按指定 IANA 时区构造当日 00:00:00 的 UTC ISO 字符串。
 * @param {string} day
 * @param {string} timezone
 * @returns {string | null}
 */
export function calendarDayToUtcIso(day, timezone) {
  if (!isValidCalendarDay(day) || typeof timezone !== 'string' || !timezone.trim()) return null;
  const [y, m, d] = day.split('-').map(Number);
  // 用 UTC 零点作为初始猜测，迭代修正两次以精确匹配夏令时偏移
  let guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone.trim(),
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    for (let i = 0; i < 2; i++) {
      const map = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
      const asUtc = Date.UTC(
        Number(map.year),
        Number(map.month) - 1,
        Number(map.day),
        Number(map.hour) % 24,
        Number(map.minute),
        Number(map.second)
      );
      const targetUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
      guess -= asUtc - targetUtc;
    }
    return new Date(guess).toISOString();
  } catch {
    return null;
  }
}

/**
 * 计算两个 YYYY-MM-DD 自然日差（toDay - fromDay）。
 * @param {string | null | undefined} fromDay
 * @param {string | null | undefined} toDay
 * @returns {number | null}
 */
export function diffCalendarDays(fromDay, toDay) {
  if (!isValidCalendarDay(fromDay) || !isValidCalendarDay(toDay)) return null;
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/**
 * 检查请求值是否明确提供了某个字段。
 * @param {Record<string, any> | null | undefined} obj
 * @param {string} key
 */
function hasOwn(obj, key) {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

/**
 * 归一化并返回四模式合法化对象或 422 结构化错误。
 *
 * 原则：
 * - 缺失 subscriptionMode 的历史记录默认 'cycle'；显式未知值拒绝 (422)。
 * - 跨模式转换时清空不相关旧字段；若请求主动提交矛盾字段则返回 422。
 * - deleteConfirmed 仅用于校验，永不落库。
 *
 * @param {Record<string, any>} input
 * @param {Record<string, any> | null} [existing]
 * @param {{ now?: Date | string, timezone?: string, isCreate?: boolean, isV1?: boolean, isClone?: boolean, isImport?: boolean }} [options]
 * @returns {{ ok: true, value: Record<string, any>, switchedMode: boolean, previousMode: string | null, clearedReminderCount: number } | { ok: false, status: number, code: string, field?: string, message: string }}
 */
export function normalizeMode(input, existing = null, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, status: 400, code: 'INVALID_PAYLOAD', message: '请求体必须为 JSON 对象' };
  }

  const timezone = (typeof options.timezone === 'string' && options.timezone.trim()) || 'Asia/Shanghai';
  const nowDate = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const todayDay = getLocalDayInTimezone(nowDate, timezone);
  const isCreate = options.isCreate !== undefined ? !!options.isCreate : !existing;

  const previousMode = existing
    ? (existing.subscriptionMode === undefined || existing.subscriptionMode === null || existing.subscriptionMode === ''
        ? 'cycle'
        : String(existing.subscriptionMode))
    : null;

  let mode;
  if (hasOwn(input, 'subscriptionMode')) {
    if (typeof input.subscriptionMode !== 'string' || !VALID_MODE_SET.has(/** @type {any} */ (input.subscriptionMode))) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'subscriptionMode',
        message: '不支持的订阅模式'
      };
    }
    mode = input.subscriptionMode;
  } else if (previousMode) {
    if (!VALID_MODE_SET.has(/** @type {any} */ (previousMode))) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'subscriptionMode',
        message: '当前记录模式暂不支持修改'
      };
    }
    mode = previousMode;
  } else {
    mode = 'cycle';
  }

  const switchedMode = previousMode !== null && previousMode !== mode;

  // 金额校验（禁止负价；null/空表示未定价；0 表示免费）
  let amount = existing ? (existing.amount === undefined ? null : existing.amount) : null;
  if (hasOwn(input, 'amount')) {
    if (input.amount === null || input.amount === '') {
      amount = null;
    } else {
      const num = Number(input.amount);
      if (!Number.isFinite(num) || num < 0) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_MODE_FIELDS',
          field: 'amount',
          message: '金额必须为非负数字或留空'
        };
      }
      amount = num;
    }
  }

  // startDate（购买日期/开始日期）
  let startDate = existing ? (existing.startDate ?? null) : null;
  let startDay = startDate ? getLocalDayInTimezone(startDate, timezone) : null;
  if (hasOwn(input, 'startDate')) {
    if (input.startDate === null || input.startDate === '') {
      startDate = null;
      startDay = null;
    } else {
      const parsedStartDay = getLocalDayInTimezone(input.startDate, timezone);
      if (!parsedStartDay) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_MODE_FIELDS',
          field: 'startDate',
          message: '开始日期格式无效'
        };
      }
      startDay = parsedStartDay;
      startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.startDate).trim())
        ? (calendarDayToUtcIso(parsedStartDay, timezone) || String(input.startDate).trim())
        : new Date(input.startDate).toISOString();
    }
  }

  // initialPaymentDate（仅新建非周期且收费时校验）
  /** @type {string | null} */
  let initialPaymentDate = null;
  if (hasOwn(input, 'initialPaymentDate') && input.initialPaymentDate !== null && input.initialPaymentDate !== '') {
    const payDay = getLocalDayInTimezone(input.initialPaymentDate, timezone);
    if (!payDay || (todayDay && payDay > todayDay)) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'initialPaymentDate',
        message: '实际付款日期无效或不能晚于今天'
      };
    }
    initialPaymentDate = payDay;
  }

  // 检查非周期模式禁止未来开始日期在无明确付款日时提前计费
  if ((mode === 'once' || mode === 'lifetime') && isCreate && amount !== null && amount > 0) {
    if (startDay && todayDay && startDay > todayDay && !initialPaymentDate) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'initialPaymentDate',
        message: '未来开始日期收费时请先留空金额或明确已付款日期'
      };
    }
  }

  const reminderInputProvided = hasOwn(input, 'reminderRules');
  const incomingRules = reminderInputProvided ? input.reminderRules : undefined;
  const previousRuleCount = Array.isArray(existing?.reminderRules) ? existing.reminderRules.length : 0;

  // ========== cycle / reset ==========
  if (mode === 'cycle' || mode === 'reset') {
    if (hasOwn(input, 'expiryAction') && input.expiryAction !== null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'expiryAction',
        message: '循环或重置模式不支持一次性过期处理策略'
      };
    }
    if (hasOwn(input, 'retentionDays') && input.retentionDays !== null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'retentionDays',
        message: '循环或重置模式不允许设置回收保留天数'
      };
    }

    const rawExpiry = hasOwn(input, 'expiryDate') ? input.expiryDate : existing?.expiryDate;
    const expiryDay = getLocalDayInTimezone(rawExpiry, timezone);
    if (!expiryDay) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'expiryDate',
        message: '循环或重置模式必须提供有效到期日期'
      };
    }

    const wasRecurring = previousMode === 'cycle' || previousMode === 'reset';
    const rawPv = hasOwn(input, 'periodValue') ? input.periodValue : (switchedMode && !wasRecurring ? undefined : existing?.periodValue);
    const rawPu = hasOwn(input, 'periodUnit') ? input.periodUnit : (switchedMode && !wasRecurring ? undefined : existing?.periodUnit);
    const pv = rawPv !== undefined && rawPv !== null ? Number(rawPv) : (isCreate || !switchedMode ? 1 : NaN);
    const pu = rawPu !== undefined && rawPu !== null ? String(rawPu) : (isCreate || !switchedMode ? 'month' : '');
    if (!Number.isInteger(pv) || pv < 1 || !VALID_PERIOD_UNITS.has(pu)) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'periodValue',
        message: '循环或重置模式必须提供有效周期'
      };
    }

    // 非周期转周期时 autoRenew 预设 false（除非调用方明确传入 true）
    const defaultAutoRenew = switchedMode && (previousMode === 'once' || previousMode === 'lifetime')
      ? false
      : (existing ? existing.autoRenew !== false : true);
    const autoRenew = hasOwn(input, 'autoRenew') ? input.autoRenew !== false : defaultAutoRenew;
    const useLunar = hasOwn(input, 'useLunar') ? !!input.useLunar : (switchedMode ? false : !!existing?.useLunar);
    const endOfMonth = useLunar
      ? false
      : (hasOwn(input, 'endOfMonth') ? !!input.endOfMonth : (switchedMode ? false : !!existing?.endOfMonth));

    const { deleteConfirmed: _dc, initialPaymentDate: _ipd, ...cleanRest } = input;
    return {
      ok: true,
      switchedMode,
      previousMode,
      clearedReminderCount: 0,
      value: {
        ...cleanRest,
        subscriptionMode: mode,
        startDate,
        expiryDate: /^\d{4}-\d{2}-\d{2}$/.test(String(rawExpiry).trim())
          ? calendarDayToUtcIso(expiryDay, timezone) || new Date(`${expiryDay}T00:00:00Z`).toISOString()
          : new Date(rawExpiry).toISOString(),
        expiryDay: null,
        periodValue: pv,
        periodUnit: pu,
        autoRenew,
        useLunar,
        endOfMonth,
        amount,
        expiryAction: null,
        retentionDays: null,
        initialPaymentDate
      }
    };
  }

  // ========== 公共非周期约束（once / lifetime） ==========
  if (hasOwn(input, 'autoRenew') && input.autoRenew !== false) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'autoRenew',
      message: '一次性或永久模式禁止开启自动续订'
    };
  }
  if (hasOwn(input, 'periodValue') && input.periodValue !== null) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'periodValue',
      message: '一次性或永久模式不支持续订周期'
    };
  }
  if (hasOwn(input, 'periodUnit') && input.periodUnit !== null) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'periodUnit',
      message: '一次性或永久模式不支持续订周期单位'
    };
  }
  if (hasOwn(input, 'useLunar') && input.useLunar === true) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'useLunar',
      message: '一次性或永久模式不支持农历周期'
    };
  }
  if (hasOwn(input, 'endOfMonth') && input.endOfMonth === true) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'endOfMonth',
      message: '一次性或永久模式不支持月底对齐'
    };
  }

  // ========== lifetime ==========
  if (mode === 'lifetime') {
    if (hasOwn(input, 'expiryDate') && input.expiryDate !== null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'expiryDate',
        message: '永久模式不能设置到期日期'
      };
    }
    if (hasOwn(input, 'expiryDay') && input.expiryDay !== null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'expiryDay',
        message: '永久模式不能设置到期日'
      };
    }
    if (hasOwn(input, 'expiryAction') && input.expiryAction !== null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'expiryAction',
        message: '永久模式不能设置过期处理策略'
      };
    }
    if (hasOwn(input, 'retentionDays') && input.retentionDays !== null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'retentionDays',
        message: '永久模式不能设置回收保留天数'
      };
    }
    if (reminderInputProvided && Array.isArray(incomingRules) && incomingRules.length > 0) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'reminderRules',
        message: '永久模式不允许设置到期提醒规则'
      };
    }

    const { deleteConfirmed: _dc, initialPaymentDate: _ipd, ...cleanRest } = input;
    return {
      ok: true,
      switchedMode,
      previousMode,
      clearedReminderCount: previousRuleCount,
      value: {
        ...cleanRest,
        subscriptionMode: 'lifetime',
        startDate,
        expiryDate: null,
        expiryDay: null,
        periodValue: null,
        periodUnit: null,
        autoRenew: false,
        useLunar: false,
        endOfMonth: false,
        amount,
        expiryAction: null,
        retentionDays: null,
        reminderRules: [],
        initialPaymentDate
      }
    };
  }

  // ========== once ==========
  const rawExpiry = hasOwn(input, 'expiryDate')
    ? input.expiryDate
    : hasOwn(input, 'expiryDay')
      ? input.expiryDay
      : (switchedMode ? existing?.expiryDate : existing?.expiryDay || existing?.expiryDate);

  if (rawExpiry === null || rawExpiry === undefined || rawExpiry === '') {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'expiryDate',
      message: '一次性模式必须提供有效到期日期'
    };
  }
  const expiryDay = getLocalDayInTimezone(rawExpiry, timezone);
  if (!expiryDay) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'expiryDate',
      message: '一次性模式到期日期无效'
    };
  }
  if (startDay && expiryDay < startDay) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'expiryDate',
      message: '到期日期不能早于开始日期'
    };
  }

  // 一次性禁止 after_expiry 规则
  if (reminderInputProvided && Array.isArray(incomingRules)) {
    const hasAfterExpiry = incomingRules.some((r) => r && r.type === 'after_expiry');
    if (hasAfterExpiry) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'reminderRules',
        message: '一次性模式不支持到期后重复提醒规则'
      };
    }
  }

  /** @type {'delete' | 'archive' | 'keep'} */
  let expiryAction;
  if (hasOwn(input, 'expiryAction')) {
    if (typeof input.expiryAction !== 'string' || !VALID_ACTION_SET.has(/** @type {any} */ (input.expiryAction))) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'expiryAction',
        message: '不支持的过期处理策略'
      };
    }
    expiryAction = /** @type {'delete' | 'archive' | 'keep'} */ (input.expiryAction);
  } else if (!isCreate && !switchedMode && existing?.expiryAction && VALID_ACTION_SET.has(existing.expiryAction)) {
    expiryAction = existing.expiryAction;
  } else {
    // 契约：v1 缺失、跨模式转入、复制与历史导入一律默认 keep
    expiryAction = 'keep';
  }

  let retentionDays = null;
  if (expiryAction === 'delete') {
    if (hasOwn(input, 'retentionDays') && input.retentionDays !== DEFAULT_RETENTION_DAYS) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_MODE_FIELDS',
        field: 'retentionDays',
        message: '自动删除回收保留天数固定为 7 天'
      };
    }
    retentionDays = DEFAULT_RETENTION_DAYS;
  } else if (hasOwn(input, 'retentionDays') && input.retentionDays !== null) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_MODE_FIELDS',
      field: 'retentionDays',
      message: '仅自动删除策略可设置保留天数'
    };
  }

  // 风险确认检查：首次设 delete、把清理日提前、或已过期/停用后重新启用 delete
  const prevAction = !switchedMode && existing ? existing.expiryAction : null;
  const prevExpiryDay = !switchedMode && existing ? (existing.expiryDay || getLocalDayInTimezone(existing.expiryDate, timezone)) : null;
  const prevActive = existing ? existing.isActive !== false : true;
  const nextActive = hasOwn(input, 'isActive') ? input.isActive !== false : prevActive;
  const isExpiredNow = !!(todayDay && expiryDay < todayDay);

  const needsDeleteConfirm =
    expiryAction === 'delete' &&
    (isCreate ||
      switchedMode ||
      prevAction !== 'delete' ||
      (prevExpiryDay && expiryDay < prevExpiryDay) ||
      (!prevActive && nextActive && isExpiredNow) ||
      (hasOwn(input, 'deleteConfirmed') && input.deleteConfirmed === false));

  if (needsDeleteConfirm && input.deleteConfirmed !== true) {
    return {
      ok: false,
      status: 422,
      code: 'DELETE_CONFIRM_REQUIRED',
      field: 'deleteConfirmed',
      message: isExpiredNow
        ? '该一次性订阅已过期，确认后保存可能立即移入回收站'
        : '启用自动删除或提前清理日期前必须显式确认'
    };
  }

  const expiryIso =
    calendarDayToUtcIso(expiryDay, timezone) || new Date(`${expiryDay}T00:00:00Z`).toISOString();

  const { deleteConfirmed: _dc, initialPaymentDate: _ipd, ...cleanRest } = input;
  return {
    ok: true,
    switchedMode,
    previousMode,
    clearedReminderCount: 0,
    value: {
      ...cleanRest,
      subscriptionMode: 'once',
      startDate,
      expiryDate: expiryIso,
      expiryDay,
      periodValue: null,
      periodUnit: null,
      autoRenew: false,
      useLunar: false,
      endOfMonth: false,
      amount,
      expiryAction,
      retentionDays,
      initialPaymentDate
    }
  };
}

/**
 * 投影订阅模式对应的 UI 与业务能力（不产生任何副作用）。
 * @param {Record<string, any> | null | undefined} sub
 * @param {string | null | undefined} todayDay YYYY-MM-DD（实例时区）
 */
export function projectMode(sub, todayDay) {
  if (!sub || typeof sub !== 'object') {
    return {
      mode: 'unknown',
      isUnknownMode: true,
      renewable: false,
      recurring: false,
      upcomingEligible: false,
      expired: false,
      action: null,
      canScheduleExpiry: false,
      canRestore: false,
      daysDiff: null
    };
  }
  const rawMode =
    sub.subscriptionMode === undefined || sub.subscriptionMode === null || sub.subscriptionMode === ''
      ? 'cycle'
      : String(sub.subscriptionMode);
  const isUnknownMode = !VALID_MODE_SET.has(/** @type {any} */ (rawMode));
  const state = VALID_STATE_SET.has(sub.lifecycleState) ? sub.lifecycleState : (sub.lifecycleState || 'normal');
  const isNormal = state === 'normal';
  const isActive = sub.isActive !== false;
  const canRestore = state === 'archived' || state === 'trashed';

  if (isUnknownMode) {
    return {
      mode: rawMode,
      isUnknownMode: true,
      renewable: false,
      recurring: false,
      upcomingEligible: false,
      expired: false,
      action: null,
      canScheduleExpiry: false,
      canRestore,
      daysDiff: null
    };
  }

  if (rawMode === 'lifetime') {
    return {
      mode: 'lifetime',
      isUnknownMode: false,
      renewable: false,
      recurring: false,
      upcomingEligible: false,
      expired: false,
      action: null,
      canScheduleExpiry: false,
      canRestore,
      daysDiff: null
    };
  }

  const expiryDay = sub.expiryDay && isValidCalendarDay(sub.expiryDay)
    ? sub.expiryDay
    : (typeof sub.expiryDate === 'string' && isValidCalendarDay(sub.expiryDate.slice(0, 10))
        ? sub.expiryDate.slice(0, 10)
        : null);
  const daysDiff = expiryDay && todayDay && isValidCalendarDay(todayDay)
    ? diffCalendarDays(todayDay, expiryDay)
    : null;
  const expired = daysDiff !== null ? daysDiff < 0 : false;
  const upcomingEligible = isNormal && isActive && daysDiff !== null && daysDiff >= 0 && daysDiff <= 7;

  if (rawMode === 'once') {
    return {
      mode: 'once',
      isUnknownMode: false,
      renewable: false,
      recurring: false,
      upcomingEligible,
      expired,
      action: sub.expiryAction || 'keep',
      canScheduleExpiry: isNormal && isActive && !expired && !!expiryDay,
      canRestore,
      daysDiff
    };
  }

  return {
    mode: rawMode,
    isUnknownMode: false,
    renewable: isNormal,
    recurring: isNormal && isActive,
    upcomingEligible,
    expired,
    action: null,
    canScheduleExpiry: isNormal && isActive && !!expiryDay,
    canRestore,
    daysDiff
  };
}

/**
 * 判定一次性订阅在给定时刻的自动生命周期转移动作（严格匹配 transitions.json）。
 * 注意：none 仅表示不执行本轮自动生命周期转移，不代表周期订阅停止续订。
 *
 * @param {Record<string, any>} sub
 * @param {string | Date | number} now
 * @param {string} timezone
 * @returns {'none' | 'archive' | 'trash' | 'purge'}
 */
export function decideTransition(sub, now, timezone) {
  if (!sub || typeof sub !== 'object') return 'none';
  if (sub.taskRevision !== undefined && sub.taskRevision !== sub.revision) return 'none';
  if (sub.subscriptionMode !== 'once') return 'none';
  if (!isValidCalendarDay(sub.expiryDay)) return 'none';
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  if (!Number.isFinite(nowMs)) return 'none';

  const todayDay = getLocalDayInTimezone(new Date(nowMs), timezone);
  if (!todayDay) return 'none';

  if (sub.lifecycleState === 'trashed') {
    if (sub.expiryAction !== 'delete') return 'none';
    const processedMs = Date.parse(String(sub.processedAt || ''));
    const purgeMs = Date.parse(String(sub.purgeAt || ''));
    if (!Number.isFinite(processedMs) || !Number.isFinite(purgeMs)) return 'none';
    if (purgeMs - processedMs !== RETENTION_MS) return 'none';
    return nowMs >= purgeMs ? 'purge' : 'none';
  }

  if (sub.isActive === false || sub.lifecycleState !== 'normal') return 'none';
  if (todayDay <= sub.expiryDay) return 'none';
  if (sub.expiryAction === 'delete') return 'trash';
  if (sub.expiryAction === 'archive') return 'archive';
  return 'none';
}

/**
 * 判断客户端请求是否声明了 subscriptionModes v1 能力。
 * @param {Request | Headers | null | undefined} reqOrHeaders
 * @returns {boolean}
 */
export function clientSupportsModesV1(reqOrHeaders) {
  if (!reqOrHeaders) return false;
  const headers = reqOrHeaders instanceof Headers ? reqOrHeaders : reqOrHeaders.headers;
  if (!headers || typeof headers.get !== 'function') return false;
  return headers.get(MODES_HEADER_NAME) === '1';
}

/**
 * 判断记录是否为旧客户端无法安全理解的新模式或非 normal 状态。
 * @param {Record<string, any> | null | undefined} sub
 * @returns {boolean}
 */
export function isExtendedModeRecord(sub) {
  if (!sub || typeof sub !== 'object') return false;
  const m = sub.subscriptionMode;
  if (m === 'once' || m === 'lifetime') return true;
  if (m && m !== 'cycle' && m !== 'reset') return true;
  const state = sub.lifecycleState;
  if (state && state !== 'normal') return true;
  return false;
}

/**
 * 构造 bootstrap 暴露的 capabilities.subscriptionModes 声明对象。
 * @param {{ automationReady: boolean, timezone: string, serverNow?: string, enabled?: boolean }} params
 */
export function buildModesCapability({ automationReady, timezone, serverNow, enabled = true }) {
  if (!enabled) return null;
  return {
    version: SUBSCRIPTION_MODES_VERSION,
    modes: [...SUBSCRIPTION_MODES],
    actions: [...EXPIRY_ACTIONS],
    retentionDays: DEFAULT_RETENTION_DAYS,
    automationReady: !!automationReady,
    serverNow: serverNow || new Date().toISOString(),
    timezone: timezone || 'Asia/Shanghai'
  };
}
