import { describe, it, expect } from 'vitest';
import catalog from '../../contracts/subscription-icons/v1/icon-catalog.v1.json' with { type: 'json' };
import adminPageHtml from '../../src/views/adminPage.html';
import dashboardPageHtml from '../../src/views/dashboardPage.html';
import configPageHtml from '../../src/views/configPage.html';

describe('W3 Web icon picker and safe rendering', () => {
  it('embeds all 36 semantic symbols and 10 colors in adminPage.html and dashboardPage.html', () => {
    for (const sym of catalog.symbols) {
      expect(adminPageHtml, `adminPage missing symbol ${sym.id}`).toContain(`id: '${sym.id}'`);
      expect(adminPageHtml, `adminPage missing FA class ${sym.web}`).toContain(`web: '${sym.web}'`);
      expect(dashboardPageHtml, `dashboardPage missing symbol ${sym.id}`).toContain(`${sym.id}:'${sym.web}'`);
    }
    for (const col of catalog.colors) {
      expect(adminPageHtml, `adminPage missing color ${col.id}`).toContain(`${col.id}: { light: '${col.light}'`);
      expect(dashboardPageHtml, `dashboardPage missing color ${col.id}`).toContain(`${col.id}:'${col.light}'`);
    }
  });

  it('uses XSS-safe textContent for character mode and supports standalone PUT + 409 conflict UI', () => {
    const adminLf = adminPageHtml.replace(/\r\n/g, '\n');
    const dashLf = dashboardPageHtml.replace(/\r\n/g, '\n');
    expect(adminLf).toContain("if (resolved.mode === 'character') {\n          el.textContent = resolved.value;");
    expect(adminLf).toContain('hydrateTable(tbody, filtered)');
    expect(adminLf).toContain('/api/subscriptions/\' + encodeURIComponent(subscriptionId) + \'/icon');
    expect(adminLf).toContain("res.data?.code === 'revision_conflict'");
    expect(adminLf).toContain('ipAdoptServerBtn');
    expect(adminLf).toContain('ipForceOverwriteBtn');
    expect(adminLf).toContain('BroadcastChannel');
    expect(adminLf).toContain('订阅已保存，图标待同步');
    expect(dashLf).toContain("if (resolved.mode === 'character') {\n              slot.textContent = String(resolved.value || '');");
  });

  it('displays separate icon restore counters in configPage.html', () => {
    expect(configPageHtml).toContain('stats.icons.applied');
    expect(configPageHtml).toContain('stats.icons.skipped');
    expect(configPageHtml).toContain('stats.icons.conflicts');
    expect(configPageHtml).toContain('stats.icons.failed');
  });
});
