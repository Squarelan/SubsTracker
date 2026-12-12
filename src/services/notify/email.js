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
  return escapeHtml(s).replace(/\*\*([^\n]+?)\*\*/g, '<strong style="color:#0f172a;font-weight:700;">$1</strong>');
}

/**
 * 将通知正文解析为结构化 DStatus 邮件卡片，兼容多订阅聚合、单条测试及纯文本消息。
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
  const cards = [];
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

    if (hasKv) {
      const isDanger = firstLine.startsWith('🚨');
      const isWarn = firstLine.startsWith('⚠️');
      const accent = isDanger ? '#ef4444' : isWarn ? '#f59e0b' : '#3b82f6';
      const titleClean = stripMarkdown(firstLine);
      const rows = kvLines
        .map((line) => {
          const m = line.match(/^([^:：]{1,12})[:：]\s*(.*)$/);
          if (!m) {
            return `<tr><td colspan="2" class="ds-kv-val" style="padding:5px 0;font-size:13.5px;line-height:1.55;color:#1e293b;">${renderInlineBold(line)}</td></tr>`;
          }
          const [, k, v] = m;
          const isStatus = k === '到期状态';
          const valColor = isStatus
            ? (isDanger ? '#dc2626' : isWarn ? '#d97706' : '#059669')
            : '#0f172a';
          const valWeight = isStatus || k === '到期日期' || k === '金额' ? '600' : '400';
          return (
            `<tr>` +
              `<td class="ds-kv-key" style="padding:5px 12px 5px 0;width:82px;vertical-align:top;font-size:12.5px;line-height:1.55;color:#64748b;white-space:nowrap;">${escapeHtml(k)}</td>` +
              `<td class="${isStatus ? 'ds-kv-status' : 'ds-kv-val'}" style="padding:5px 0;vertical-align:top;font-size:13.5px;line-height:1.55;color:${valColor};font-weight:${valWeight};word-break:break-word;">${renderInlineBold(v)}</td>` +
            `</tr>`
          );
        })
        .join('');

      cards.push(
        `<div class="ds-sub-card" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-left:3px solid ${accent};border-radius:10px;padding:14px 16px;margin-bottom:12px;">` +
          `<div class="ds-sub-title" style="font-size:15px;font-weight:700;line-height:1.4;color:#0f172a;padding-bottom:10px;margin-bottom:8px;border-bottom:1px solid #e2e8f0;">${escapeHtml(titleClean)}</div>` +
          `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${rows}</table>` +
        `</div>`
      );
    } else {
      cards.push(
        `<div class="ds-sub-card" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin-bottom:12px;font-size:14px;line-height:1.65;color:#1e293b;">` +
          lines.map((l) => renderInlineBold(l)).join('<br>') +
        `</div>`
      );
    }
  }

  return { bodyHtml: cards.join(''), metaLines };
}

/**
 * 构造 DStatus 风格 HTML 邮件模板（兼容桌面与移动端邮箱客户端，支持暗黑模式自适应）。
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
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
  @media (max-width: 600px) {
    .ds-outer { padding: 14px 10px !important; }
    .ds-head { padding: 18px 18px 15px !important; }
    .ds-body { padding: 16px 16px 10px !important; }
    .ds-foot { padding: 12px 18px !important; }
    .ds-sub-card { padding: 12px 14px !important; }
  }
  @media (prefers-color-scheme: dark) {
    body, .ds-outer { background-color: #000000 !important; color: #ededed !important; }
    .ds-card { background-color: #0a0a0a !important; border-color: #262626 !important; }
    .ds-head { border-bottom-color: #1f1f1f !important; }
    .ds-title { color: #ededed !important; }
    .ds-sub-card { background-color: #121214 !important; border-top-color: #262626 !important; border-right-color: #262626 !important; border-bottom-color: #262626 !important; }
    .ds-sub-title { color: #f5f5f5 !important; border-bottom-color: #262626 !important; }
    .ds-kv-key { color: #8a8a8a !important; }
    .ds-kv-val { color: #e5e5e5 !important; }
    .ds-note { color: #8a8a8a !important; }
    .ds-foot { background-color: #111113 !important; border-top-color: #1f1f1f !important; color: #8a8a8a !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:#f8f8f9;color:#1e293b;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="ds-outer" style="background-color:#f8f8f9;padding:28px 14px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="ds-card" style="max-width:580px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(15,23,42,0.06);">
        <tr>
          <td class="ds-head" style="padding:20px 24px 16px;border-bottom:1px solid #f1f5f9;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;color:#3b82f6;text-transform:uppercase;margin-bottom:4px;">SUBSTRACKER</div>
            <h1 class="ds-title" style="margin:0;font-size:18px;font-weight:700;line-height:1.35;color:#0f172a;letter-spacing:-0.015em;">${escapeHtml(title)}</h1>
          </td>
        </tr>
        <tr>
          <td class="ds-body" style="padding:20px 24px 12px;">
            ${bodyHtml}
            <p class="ds-note" style="margin:8px 0 4px;font-size:12.5px;line-height:1.6;color:#64748b;">此邮件由 SubsTracker 自动发送，请及时确认相关订阅与续费状态。</p>
          </td>
        </tr>
        <tr>
          <td class="ds-foot" style="padding:13px 24px;background-color:#f8fafc;border-top:1px solid #f1f5f9;font-size:12px;line-height:1.5;color:#64748b;">
            <span style="display:inline-block;width:7px;height:7px;border-radius:50%;background-color:#10b981;margin-right:7px;vertical-align:middle;"></span><span style="vertical-align:middle;">${escapeHtml(metaText)}</span>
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
