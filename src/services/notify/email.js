// @ts-check
/**
 * 邮件通知渠道（Resend API）
 */
import { ok, fail, errorMessage, stripMarkdown, fetchWithTimeout, redactSecrets } from './channel.js';
import { formatLocalDate } from '../../core/time.js';

/**
 * HTML 实体转义（防 XSS）。
 * @param {string} s
 * @returns {string}
 */
function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c)
  );
}

/**
 * 将转义后的单行文本中的 **加粗** 转为 <strong>。
 * @param {string} s
 * @param {boolean} dark
 * @returns {string}
 */
function renderInlineBold(s, dark) {
  const boldColor = dark ? '#f5f5f5' : '#0f172a';
  return escapeHtml(s).replace(
    /\*\*([^\n]+?)\*\*/g,
    `<strong class="ds-bold" style="color:${boldColor};font-weight:700;">$1</strong>`
  );
}

/**
 * 将通知正文解析为扁平单层 DStatus 邮件区块（无嵌套卡片），兼容多订阅聚合、单条测试及纯文本消息。
 * @param {string} content
 * @param {boolean} dark
 * @returns {{ bodyHtml: string, metaLines: string[] }}
 */
function renderContentBlocks(content, dark) {
  const blocks = String(content || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const divider = dark ? '#1f1f1f' : '#eef2f6';
  const sectionSep = dark ? '#262626' : '#e5e7eb';
  const titleColor = dark ? '#f5f5f5' : '#0f172a';
  const keyColor = dark ? '#8e8e95' : '#64748b';
  const valDefault = dark ? '#e5e5e5' : '#0f172a';
  const plainColor = dark ? '#e5e5e5' : '#1e293b';

  /** @type {string[]} */
  const sections = [];
  /** @type {string[]} */
  const metaLines = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;

    // 末尾发送时间/时区块收纳到页脚元数据，避免正文重复
    if (lines.every((l) => /^(?:发送时间|当前时区)[:：]/.test(l))) {
      metaLines.push(...lines);
      continue;
    }

    const firstLine = lines[0];
    const kvLines = lines.slice(1);
    const hasKv = kvLines.length > 0 && kvLines.some((l) => /^[^:：]{1,12}[:：]\s*/.test(l));
    const sepStyle = sections.length > 0
      ? `margin-top:18px;padding-top:18px;border-top:1px solid ${sectionSep};`
      : '';

    if (hasKv) {
      const isDanger = firstLine.startsWith('🚨');
      const isWarn = firstLine.startsWith('⚠️');
      const accent = isDanger ? '#ef4444' : isWarn ? '#f59e0b' : '#3b82f6';
      const statusCls = isDanger ? 'ds-status-danger' : isWarn ? 'ds-status-warn' : 'ds-status-ok';
      const titleClean = stripMarkdown(firstLine);
      const rows = kvLines
        .map((line, idx) => {
          const rowBorder = idx < kvLines.length - 1 ? `border-bottom:1px solid ${divider};` : '';
          const m = line.match(/^([^:：]{1,12})[:：]\s*(.*)$/);
          if (!m) {
            return `<tr><td colspan="2" class="ds-kv-val ds-row-line" style="padding:7px 0;${rowBorder}font-size:13.5px;line-height:1.55;color:${plainColor};">${renderInlineBold(line, dark)}</td></tr>`;
          }
          const [, k, v] = m;
          const isStatus = k === '到期状态';
          const valColor = isStatus
            ? (dark
                ? (isDanger ? '#f87171' : isWarn ? '#fbbf24' : '#34d399')
                : (isDanger ? '#dc2626' : isWarn ? '#d97706' : '#059669'))
            : valDefault;
          const valWeight = isStatus || k === '到期日期' || k === '金额' ? '600' : '400';
          return (
            `<tr>` +
              `<td class="ds-kv-key ds-row-line" style="padding:7px 14px 7px 0;${rowBorder}width:84px;vertical-align:top;font-size:12.5px;line-height:1.55;color:${keyColor};white-space:nowrap;">${escapeHtml(k)}</td>` +
              `<td class="${isStatus ? statusCls : 'ds-kv-val'} ds-row-line" style="padding:7px 0;${rowBorder}vertical-align:top;font-size:13.5px;line-height:1.55;color:${valColor};font-weight:${valWeight};word-break:break-word;">${renderInlineBold(v, dark)}</td>` +
            `</tr>`
          );
        })
        .join('');

      sections.push(
        `<div class="ds-sub-section" style="${sepStyle}">` +
          `<div class="ds-sub-title" style="font-size:15.5px;font-weight:700;line-height:1.4;color:${titleColor};padding-left:10px;border-left:3px solid ${accent};margin-bottom:10px;">${escapeHtml(titleClean)}</div>` +
          `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${rows}</table>` +
        `</div>`
      );
    } else {
      sections.push(
        `<div class="ds-sub-section ds-kv-val" style="${sepStyle}font-size:14px;line-height:1.65;color:${plainColor};">` +
          lines.map((l) => renderInlineBold(l, dark)).join('<br>') +
        `</div>`
      );
    }
  }

  return { bodyHtml: sections.join(''), metaLines };
}

/**
 * 构造扁平单层 DStatus 风格 HTML 邮件模板（无容器套容器）。
 * - themeMode='system'（默认）：内联采用纯黑暗色基线（兼容剥离 <style> / 忽略 dark 媒体查询的 QQ 邮箱、Gmail、网易邮箱），
 *   同时附带 @media (prefers-color-scheme: light/dark) 与 Outlook [data-ogsc] 规则，支持 Apple Mail/Outlook 亮暗自适应；
 * - themeMode='dark'：始终纯黑内联样式；
 * - themeMode='light'：始终浅色内联样式。
 * @param {string} title
 * @param {string} content
 * @param {string} timezone
 * @param {string} [themeMode]
 */
function buildHtml(title, content, timezone, themeMode) {
  const mode = themeMode === 'dark' || themeMode === 'light' ? themeMode : 'system';
  const dark = mode !== 'light';
  const ts = formatLocalDate(new Date(), timezone || 'UTC', 'datetime');
  const { bodyHtml, metaLines } = renderContentBlocks(content, dark);
  const metaText = metaLines.length > 0 ? metaLines.join(' · ') : `发送时间: ${ts}`;

  const outerBg = dark ? '#000000' : '#f8f8f9';
  const bodyColor = dark ? '#ededed' : '#1e293b';
  const cardBg = dark ? '#0a0a0a' : '#ffffff';
  const cardBorder = dark ? '#262626' : '#e5e7eb';
  const divider = dark ? '#1f1f1f' : '#f1f5f9';
  const headTitle = dark ? '#ededed' : '#0f172a';
  const noteColor = dark ? '#8e8e95' : '#64748b';
  const footBg = dark ? '#111113' : '#f8fafc';
  const dotColor = dark ? '#34d399' : '#10b981';
  const colorScheme = mode === 'dark' ? 'dark' : (mode === 'light' ? 'light' : 'dark light');

  const darkRules = `
    body, .ds-outer, .ds-outer-cell { background-color: #000000 !important; color: #ededed !important; }
    .ds-card, .ds-head, .ds-body { background-color: #0a0a0a !important; border-color: #262626 !important; }
    .ds-head { border-bottom-color: #1f1f1f !important; }
    .ds-title, .ds-sub-title, .ds-bold { color: #f5f5f5 !important; }
    .ds-sub-section { border-top-color: #262626 !important; }
    .ds-row-line { border-bottom-color: #1f1f1f !important; }
    .ds-kv-key { color: #8e8e95 !important; }
    .ds-kv-val { color: #e5e5e5 !important; }
    .ds-status-ok { color: #34d399 !important; }
    .ds-status-warn { color: #fbbf24 !important; }
    .ds-status-danger { color: #f87171 !important; }
    .ds-note { color: #8e8e95 !important; }
    .ds-foot { background-color: #111113 !important; border-top-color: #1f1f1f !important; color: #8e8e95 !important; }`;

  const lightRules = `
    body, .ds-outer, .ds-outer-cell { background-color: #f8f8f9 !important; color: #1e293b !important; }
    .ds-card, .ds-head, .ds-body { background-color: #ffffff !important; border-color: #e5e7eb !important; }
    .ds-card { box-shadow: 0 4px 16px rgba(0,0,0,0.06) !important; }
    .ds-head { border-bottom-color: #f1f5f9 !important; }
    .ds-title, .ds-sub-title, .ds-bold { color: #0f172a !important; }
    .ds-sub-section { border-top-color: #e5e7eb !important; }
    .ds-row-line { border-bottom-color: #eef2f6 !important; }
    .ds-kv-key { color: #64748b !important; }
    .ds-kv-val { color: #0f172a !important; }
    .ds-status-ok { color: #059669 !important; }
    .ds-status-warn { color: #d97706 !important; }
    .ds-status-danger { color: #dc2626 !important; }
    .ds-note { color: #64748b !important; }
    .ds-foot { background-color: #f8fafc !important; border-top-color: #f1f5f9 !important; color: #64748b !important; }`;

  const adaptiveThemeCss = mode === 'system'
    ? `@media (prefers-color-scheme: light) {${lightRules}
  }
  @media (prefers-color-scheme: dark) {${darkRules}
  }
  [data-ogsc] .ds-outer, [data-ogsb] .ds-outer { background-color: #000000 !important; }
  [data-ogsc] .ds-card, [data-ogsb] .ds-card { background-color: #0a0a0a !important; border-color: #262626 !important; }
  [data-ogsc] .ds-title, [data-ogsc] .ds-sub-title, [data-ogsc] .ds-bold { color: #f5f5f5 !important; }
  [data-ogsc] .ds-kv-key, [data-ogsc] .ds-note, [data-ogsc] .ds-foot { color: #8e8e95 !important; }
  [data-ogsc] .ds-kv-val { color: #e5e5e5 !important; }
  [data-ogsc] .ds-status-ok { color: #34d399 !important; }
  [data-ogsc] .ds-status-warn { color: #fbbf24 !important; }
  [data-ogsc] .ds-status-danger { color: #f87171 !important; }`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="${colorScheme}">
<meta name="supported-color-schemes" content="${colorScheme}">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: ${colorScheme}; supported-color-schemes: ${colorScheme}; }
  @media (max-width: 600px) {
    .ds-outer { padding: 14px 10px !important; }
    .ds-head { padding: 18px 18px 14px !important; }
    .ds-body { padding: 16px 18px 12px !important; }
    .ds-foot { padding: 12px 18px !important; }
  }
  ${adaptiveThemeCss}
</style>
</head>
<body class="ds-body-wrap" bgcolor="${outerBg}" style="margin:0;padding:0;background-color:${outerBg};color:${bodyColor};font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${outerBg}" class="ds-outer" style="background-color:${outerBg};padding:28px 14px;">
  <tr>
    <td align="center" bgcolor="${outerBg}" class="ds-outer-cell" style="background-color:${outerBg};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${cardBg}" class="ds-card" style="max-width:580px;background-color:${cardBg};border:1px solid ${cardBorder};border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(0,0,0,${dark ? '0.45' : '0.06'});">
        <tr>
          <td class="ds-head" bgcolor="${cardBg}" style="padding:20px 24px 16px;background-color:${cardBg};border-bottom:1px solid ${divider};">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;color:#3b82f6;text-transform:uppercase;margin-bottom:4px;">SUBSTRACKER</div>
            <h1 class="ds-title" style="margin:0;font-size:18px;font-weight:700;line-height:1.35;color:${headTitle};letter-spacing:-0.015em;">${escapeHtml(title)}</h1>
          </td>
        </tr>
        <tr>
          <td class="ds-body" bgcolor="${cardBg}" style="padding:18px 24px 14px;background-color:${cardBg};">
            ${bodyHtml}
            <p class="ds-note" style="margin:16px 0 2px;font-size:12px;line-height:1.6;color:${noteColor};">此邮件由 SubsTracker 自动发送，请及时确认相关订阅与续费状态。</p>
          </td>
        </tr>
        <tr>
          <td class="ds-foot" bgcolor="${footBg}" style="padding:13px 24px;background-color:${footBg};border-top:1px solid ${divider};font-size:12px;line-height:1.5;color:${noteColor};">
            <span style="display:inline-block;width:7px;height:7px;border-radius:50%;background-color:${dotColor};margin-right:7px;vertical-align:middle;"></span><span style="vertical-align:middle;">${escapeHtml(metaText)}</span>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/** @type {import('./channel.js').Channel} */
export const emailChannel = {
  name: 'email',

  validateConfig(config) {
    if (!config.RESEND_API_KEY || !String(config.RESEND_API_KEY).trim()) {
      return { ok: false, error: '缺少 RESEND_API_KEY' };
    }
    if (!config.EMAIL_FROM || !String(config.EMAIL_FROM).trim()) {
      return { ok: false, error: '缺少 EMAIL_FROM' };
    }
    if (!config.EMAIL_TO || !String(config.EMAIL_TO).trim()) {
      return { ok: false, error: '缺少 EMAIL_TO' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = emailChannel.validateConfig(config);
    if (!v.ok) return fail('email', v.error || '配置无效');

    const apiKey = String(config.RESEND_API_KEY).trim();
    const emailFrom = String(config.EMAIL_FROM).trim();
    const fromName = config.EMAIL_FROM_NAME ? String(config.EMAIL_FROM_NAME).trim() : '';
    const fromEmail = fromName ? `${fromName} <${emailFrom}>` : emailFrom;

    const recipients = String(config.EMAIL_TO)
      .split(/[,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (recipients.length === 0) return fail('email', '缺少 EMAIL_TO');

    try {
      const r = await fetchWithTimeout('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromEmail,
          to: recipients.length === 1 ? recipients[0] : recipients,
          subject: payload.title,
          html: buildHtml(payload.title, payload.content, config.TIMEZONE, config.THEME_MODE),
          text: stripMarkdown(payload.content)
        })
      });
      const result = await r.json().catch(() => ({}));
      return r.ok && result && result.id
        ? ok('email', result)
        : fail('email', result?.message || `HTTP ${r.status ?? '?'}`, result);
    } catch (err) {
      return fail('email', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return emailChannel.send(
      { title: '订阅管理 - 测试通知', content: '这是一条邮件测试通知。' },
      config
    );
  }
};

/** @deprecated 旧版兼容函数 */
export async function sendEmailNotification(title, content, config) {
  const r = await emailChannel.send({ title, content }, config);
  if (!r.success) console.error('[Email]', r.error);
  return r.success;
}
