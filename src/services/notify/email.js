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
 * @returns {string}
 */
function renderInlineBold(s) {
  return escapeHtml(s).replace(
    /\*\*([^\n]+?)\*\*/g,
    '<strong class="ds-bold">$1</strong>'
  );
}

/**
 * 将通知正文解析为扁平单层 DStatus 邮件区块（无嵌套卡片），兼容多订阅聚合、单条测试及纯文本消息。
 * 所有背景与文字颜色均放在 <style> 类中（不写行内 background-color / color），
 * 以确保 QQ 邮箱 iOS / Android 等客户端能够原生自动识别白天与黑夜模式。
 * @param {string} content
 * @returns {{ bodyHtml: string, metaLines: string[] }}
 */
function renderContentBlocks(content) {
  const blocks = String(content || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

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
    const secCls = sections.length > 0 ? 'ds-sub-section ds-sub-section--sep' : 'ds-sub-section';

    if (hasKv) {
      const isDanger = firstLine.startsWith('🚨');
      const isWarn = firstLine.startsWith('⚠️');
      const accentCls = isDanger ? 'ds-accent-danger' : isWarn ? 'ds-accent-warn' : 'ds-accent-ok';
      const statusCls = isDanger ? 'ds-status-danger' : isWarn ? 'ds-status-warn' : 'ds-status-ok';
      const titleClean = stripMarkdown(firstLine);
      const rows = kvLines
        .map((line, idx) => {
          const lineCls = idx < kvLines.length - 1 ? ' ds-row-line' : '';
          const m = line.match(/^([^:：]{1,12})[:：]\s*(.*)$/);
          if (!m) {
            return `<tr><td colspan="2" class="ds-kv-val${lineCls}">${renderInlineBold(line)}</td></tr>`;
          }
          const [, k, v] = m;
          const isStatus = k === '到期状态';
          const isStrong = isStatus || k === '到期日期' || k === '金额';
          const valCls = (isStatus ? statusCls : 'ds-kv-val') + (isStrong ? ' ds-kv-strong' : '') + lineCls;
          return (
            `<tr>` +
              `<td class="ds-kv-key${lineCls}">${escapeHtml(k)}</td>` +
              `<td class="${valCls}">${renderInlineBold(v)}</td>` +
            `</tr>`
          );
        })
        .join('');

      sections.push(
        `<div class="${secCls}">` +
          `<div class="ds-sub-title ${accentCls}">${escapeHtml(titleClean)}</div>` +
          `<table role="presentation" class="ds-kv" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>` +
        `</div>`
      );
    } else {
      sections.push(
        `<div class="${secCls} ds-plain">` +
          lines.map((l) => renderInlineBold(l)).join('<br>') +
        `</div>`
      );
    }
  }

  return { bodyHtml: sections.join(''), metaLines };
}

/**
 * 构造扁平单层 DStatus 风格 HTML 邮件模板（无容器套容器）。
 * 遵循与原模板一致的纯 <style> 类配色方案（不声明 color-scheme meta、不锁定行内背景/文字色），
 * 使 QQ 邮箱 iOS/Android 在白天/黑夜模式间原生自动切换，同时附带 @media (prefers-color-scheme: dark)
 * 与 Outlook [data-ogsc] 规则适配支持媒体查询的客户端。
 * @param {string} title
 * @param {string} content
 * @param {string} timezone
 */
function buildHtml(title, content, timezone) {
  const ts = formatLocalDate(new Date(), timezone || 'UTC', 'datetime');
  const { bodyHtml, metaLines } = renderContentBlocks(content);
  const metaText = metaLines.length > 0 ? metaLines.join(' · ') : `发送时间: ${ts}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
  body {
    margin: 0;
    padding: 0;
    background-color: #f5f5f5;
    color: #1e293b;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .ds-outer {
    padding: 24px 12px;
  }
  .ds-card {
    max-width: 580px;
    margin: 0 auto;
    background-color: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 12px;
    overflow: hidden;
  }
  .ds-head {
    padding: 20px 24px 16px;
    border-bottom: 1px solid #f1f5f9;
  }
  .ds-eyebrow {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    color: #3b82f6;
    text-transform: uppercase;
    margin-bottom: 4px;
  }
  .ds-title {
    margin: 0;
    font-size: 18px;
    font-weight: 700;
    line-height: 1.35;
    color: #0f172a;
    letter-spacing: -0.015em;
  }
  .ds-body {
    padding: 18px 24px 14px;
  }
  .ds-sub-section--sep {
    margin-top: 18px;
    padding-top: 18px;
    border-top: 1px solid #e5e7eb;
  }
  .ds-sub-title {
    font-size: 15.5px;
    font-weight: 700;
    line-height: 1.4;
    color: #0f172a;
    padding-left: 10px;
    border-left: 3px solid #3b82f6;
    margin-bottom: 10px;
  }
  .ds-accent-ok { border-left-color: #3b82f6; }
  .ds-accent-warn { border-left-color: #f59e0b; }
  .ds-accent-danger { border-left-color: #ef4444; }
  .ds-kv {
    width: 100%;
    border-collapse: collapse;
  }
  .ds-kv-key {
    padding: 7px 14px 7px 0;
    width: 84px;
    vertical-align: top;
    font-size: 12.5px;
    line-height: 1.55;
    color: #64748b;
    white-space: nowrap;
  }
  .ds-kv-val, .ds-status-ok, .ds-status-warn, .ds-status-danger {
    padding: 7px 0;
    vertical-align: top;
    font-size: 13.5px;
    line-height: 1.55;
    color: #0f172a;
    word-break: break-word;
  }
  .ds-kv-strong { font-weight: 600; }
  .ds-bold { color: #0f172a; font-weight: 700; }
  .ds-row-line { border-bottom: 1px solid #eef2f6; }
  .ds-status-ok { color: #059669; }
  .ds-status-warn { color: #d97706; }
  .ds-status-danger { color: #dc2626; }
  .ds-plain {
    font-size: 14px;
    line-height: 1.65;
    color: #1e293b;
  }
  .ds-note {
    margin: 16px 0 2px;
    font-size: 12px;
    line-height: 1.6;
    color: #64748b;
  }
  .ds-foot {
    padding: 13px 24px;
    background-color: #f8fafc;
    border-top: 1px solid #f1f5f9;
    font-size: 12px;
    line-height: 1.5;
    color: #64748b;
  }
  .ds-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background-color: #10b981;
    margin-right: 7px;
    vertical-align: middle;
  }
  @media (max-width: 600px) {
    .ds-outer { padding: 12px 8px; }
    .ds-head { padding: 16px 16px 13px; }
    .ds-body { padding: 14px 16px 10px; }
    .ds-foot { padding: 11px 16px; }
  }
  @media (prefers-color-scheme: dark) {
    body { background-color: #000000 !important; color: #ededed !important; }
    .ds-card { background-color: #0a0a0a !important; border-color: #262626 !important; }
    .ds-head { border-bottom-color: #1f1f1f !important; }
    .ds-title, .ds-sub-title, .ds-bold { color: #f5f5f5 !important; }
    .ds-sub-section--sep { border-top-color: #262626 !important; }
    .ds-row-line { border-bottom-color: #1f1f1f !important; }
    .ds-kv-key, .ds-note { color: #8e8e95 !important; }
    .ds-kv-val, .ds-plain { color: #e5e5e5 !important; }
    .ds-status-ok { color: #34d399 !important; }
    .ds-status-warn { color: #fbbf24 !important; }
    .ds-status-danger { color: #f87171 !important; }
    .ds-foot { background-color: #111113 !important; border-top-color: #1f1f1f !important; color: #8e8e95 !important; }
  }
  [data-ogsc] .ds-card, [data-ogsb] .ds-card { background-color: #0a0a0a !important; border-color: #262626 !important; }
  [data-ogsc] .ds-title, [data-ogsc] .ds-sub-title, [data-ogsc] .ds-bold { color: #f5f5f5 !important; }
  [data-ogsc] .ds-kv-key, [data-ogsc] .ds-note, [data-ogsc] .ds-foot { color: #8e8e95 !important; }
  [data-ogsc] .ds-kv-val, [data-ogsc] .ds-plain { color: #e5e5e5 !important; }
  [data-ogsc] .ds-status-ok { color: #34d399 !important; }
  [data-ogsc] .ds-status-warn { color: #fbbf24 !important; }
  [data-ogsc] .ds-status-danger { color: #f87171 !important; }
</style>
</head>
<body>
<div class="ds-outer">
  <div class="ds-card">
    <div class="ds-head">
      <div class="ds-eyebrow">SUBSTRACKER</div>
      <h1 class="ds-title">${escapeHtml(title)}</h1>
    </div>
    <div class="ds-body">
      ${bodyHtml}
      <p class="ds-note">此邮件由 SubsTracker 自动发送，请及时确认相关订阅与续费状态。</p>
    </div>
    <div class="ds-foot"><span class="ds-dot"></span><span>${escapeHtml(metaText)}</span></div>
  </div>
</div>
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
          html: buildHtml(payload.title, payload.content, config.TIMEZONE),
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
