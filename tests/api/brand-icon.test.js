import { describe, expect, it } from 'vitest';
import { adminPage, configPage, dashboardPage, loginPage, notifyLogsPage } from '../../src/views/pages.js';

describe('shared transparent Web branding', () => {
  for (const [name, page] of Object.entries({
    loginPage, adminPage, configPage, dashboardPage: dashboardPage(), notifyLogsPage
  })) {
    it('uses one favicon and transparent logo across themes on ' + name, () => {
      expect(page).toContain('rel="manifest" href="/manifest.webmanifest?v=5"');
      expect(page).toContain('rel="icon" type="image/x-icon" href="/favicon.ico?v=5"');
      expect(page).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png?v=5" sizes="180x180"');
      const images = page.match(/<img src="\/icon\.png\?v=5"/g);
      expect(images).toHaveLength(name === 'loginPage' ? 2 : 1);
      expect(page).not.toContain('syncBrandIcons');
    });
  }
});
