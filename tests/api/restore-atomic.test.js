import { it, expect } from 'vitest';
import { handleImportBackup, handleExportBackup } from '../../src/api/handlers/backup.js';
import * as repo from '../../src/data/subscriptions.repo.js';
import * as reminders from '../../src/data/reminders.repo.js';
import { getCategories, addCategory } from '../../src/data/categories.js';
import { getConfig } from '../../src/data/config.js';
import { getAllSubscriptions } from '../../src/data/subscriptions.js';
import { scopedData } from '../../src/data/restore-store.js';

const item = id => ({ id, name: id, expiryDate:'2028-01-01' });
function db() {
  const map = new Map([['config', JSON.stringify({JWT_SECRET:'test', TIMEZONE:'UTC'})],
    ['sub_index','["A"]'],['sub:A',JSON.stringify(item('A'))],
    ['reminder_rules:A','[]'],['categories','["Old"]']]);
  const state = { fail:'', ops:0, map };
  state.SUBSCRIPTIONS_KV = {
    async get(k) {
      state.ops++;
      if (Array.isArray(k)) return new Map(k.map(x => [x,map.get(x) ?? null]));
      return map.get(k) ?? null;
    },
    async put(k,v) {
      state.ops++;
      if (state.fail && k.startsWith(state.fail)) throw Error('模拟失败');
      map.set(k,v);
    },
    async delete(k) { map.delete(k); }
  };
  return state;
}
function restore(env, backup, mode='replace') {
  return handleImportBackup(new Request('https://example.test/api/restore',{
    method:'POST', body:JSON.stringify({backup,mode})
  }),env);
}
const backup={subscriptions:[item('B')], reminderRules:{B:[{value:2}]},categories:['New'],config:{TIMEZONE:'Asia/Tokyo'}};
for(const fail of ['restore:', 'config']) {
  it('恢复失败仍能读取整套旧订阅、分类与提醒：'+fail, async()=>{
    const env=db();
    env.fail=fail;
    expect((await restore(env,backup)).status).toBe(500);
    expect(await repo.listIds(env)).toEqual(['A']);
    expect(await repo.getById(env,'B')).toBeNull();
    expect(await reminders.listForSubscriptionRaw(env,'A')).toEqual([]);
    expect(await getCategories(env)).toEqual(['Old']);
    expect((await getConfig(env)).TIMEZONE).toBe('UTC');
  });
}
it('500 条含提醒的覆盖恢复和再次导出不逐条请求 KV',async()=>{
  const env=db();
  const subscriptions=Array.from({length:500},(_,i)=>item('id'+i));
  const reminderRules=Object.fromEntries(subscriptions.map(s=>[s.id,[{value:5}]]));
  expect((await restore(env,{subscriptions,reminderRules})).status).toBe(200);
  expect(env.ops).toBeLessThan(50);
  const body=await (await handleExportBackup(new Request('https://example.test/api/backup'),env)).json();
  expect(body.subscriptions).toHaveLength(500);
  expect(body.reminderRules.id499[0].value).toBe(5);
  expect(body.config).not.toHaveProperty('_restore');
  expect(env.ops).toBeLessThan(100);
});
it('合并保留原静音规则，恢复后增删改及二次恢复保持一致',async()=>{
  const env=db();
  expect((await restore(env,backup,'merge')).status).toBe(200);
  await repo.save(env,{...item('B'),name:'edited'});
  await repo.save(env,item('C'));
  await reminders.replaceForSubscription(env,'B',[]);
  await addCategory(env,'Later');
  expect(await repo.deleteById(env,'C')).toBe(true);
  const body=await (await handleExportBackup(new Request('https://example.test/api/backup'),env)).json();
  expect(body.subscriptions.map(s=>s.name)).toEqual(['A','edited']);
  expect(body.reminderRules.A).toEqual([]);
  expect(body.reminderRules.B).toEqual([]);
  expect(body.categories).toEqual(['Later','New','Old']);
  expect((await restore(env,{subscriptions:[item('D')]},'merge')).status).toBe(200);
  expect(await repo.listIds(env)).toEqual(['A','B','D']);
});

it('旧格式 500 条订阅的合并恢复也按批读取', async () => {
  const env = db();
  const ids = Array.from({ length: 500 }, (_, i) => 'old-' + i);
  env.map.set('sub_index', JSON.stringify(ids));
  for (const id of ids) env.map.set('sub:' + id, JSON.stringify(item(id)));
  expect((await restore(env, backup, 'merge')).status).toBe(200);
  expect(env.ops).toBeLessThan(50);
  expect(await repo.listIds(env)).toHaveLength(501);
});

it('快照回读不一致、索引损坏或提醒破损均不能切换版本', async () => {
  const env = db();
  const read = env.SUBSCRIPTIONS_KV.get;
  env.SUBSCRIPTIONS_KV.get = k => typeof k === 'string' && k.startsWith('restore:') ? null : read(k);
  expect((await restore(env, backup)).status).toBe(500);
  env.SUBSCRIPTIONS_KV.get = read;
  expect(await repo.listIds(env)).toEqual(['A']);
  env.map.set('sub_index', '{');
  expect((await restore(env, backup, 'merge')).status).toBe(500);
  env.map.set('sub_index', '["A"]');
  env.map.set('reminder_rules:A', 'bad');
  expect((await restore(env, backup, 'merge')).status).toBe(500);
  expect((await getConfig(env))._restore).toBeUndefined();
  expect((await handleExportBackup(new Request('https://example.test/api/backup'),env)).status).toBe(500);
});

it('两次恢复交错完成，较早的请求不能覆盖已提交的新版本', async () => {
  const env = db();
  const put = env.SUBSCRIPTIONS_KV.put;
  let first = true;
  env.SUBSCRIPTIONS_KV.put = async (key, value) => {
    if (key.startsWith('restore:') && first) {
      first = false;
      expect((await restore(env, { subscriptions: [item('C')] })).status).toBe(200);
    }
    return put(key, value);
  };
  expect((await restore(env, backup)).status).toBe(500);
  expect(await repo.listIds(env)).toEqual(['C']);
});

it('拒绝格式错误的提醒和分类，不发布不完整快照', async () => {
  const env = db();
  for (const patch of [{reminderRules: {B: 'bad'}}, {reminderRules: []}, {categories: 'bad'}]) {
    expect((await restore(env, {...backup, ...patch})).status).toBe(400);
  }
  expect(await repo.listIds(env)).toEqual(['A']);
});

it('已开始读取的请求保持原版本，新的请求看到替换后的版本', async () => {
  const env = db();
  await restore(env, backup);
  const before = scopedData(env, await getConfig(env));
  await restore(env, { subscriptions: [item('C')], categories: ['Next'] });
  expect(await repo.listIds(before)).toEqual(['B']);
  expect(await getCategories(before)).toEqual(['New']);
  expect(await repo.listIds(env)).toEqual(['C']);
  expect(await getCategories(env)).toEqual(['Next']);
});

it('快照暂不可读时返回错误，不显示为空库，也不回退到旧订阅', async () => {
  const env = db();
  await restore(env, backup);
  const config = await getConfig(env);
  env.map.delete('restore:' + config._restore);
  await expect(getAllSubscriptions(scopedData(env, config))).rejects.toThrow('快照');
  // 具备完整数据的覆盖备份可以修复缺失的活动快照。
  expect((await restore(env, backup)).status).toBe(200);
  expect(await repo.listIds(env)).toEqual(['B']);
});
