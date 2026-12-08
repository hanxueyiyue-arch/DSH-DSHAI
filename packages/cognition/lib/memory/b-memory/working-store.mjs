// working-store.mjs — 把 working 落库：近期经历 + 手头事项
//
// 口径（ChatGPT 2026-12-07）：
//   · 存事项编号、当前状态、有效值、出处
//   · 近期经历按原始时间读回，重启后照常淡出（衰减仍是读时结算，不落库）
//   · 恢复时沿用旧编号和状态，**不能当成新经历重新触发主旨**
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openWorkingStore(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    create table if not exists work_entry(
      eventId text primary key,
      itemId text,
      subject text,
      text text not null,
      at integer not null,
      kind text,
      restored integer default 0
    );
    create table if not exists work_item(
      itemId text primary key,
      subject text,
      state text not null,
      current text,
      text text,
      at integer not null,
      done integer default 0
    );
    create table if not exists work_meta(k text primary key, v text);
    create table if not exists mem_blob(id text primary key, json text not null);
  `);

  const api = {
    db,
    /** 记一条经历（恢复时 restored=true，避免再触发主旨） */
    addEntry(e) {
      db.prepare(`insert or replace into work_entry(eventId,itemId,subject,text,at,kind,restored)
                   values(?,?,?,?,?,?,?)`).run(
        e.eventId, e.itemId ?? null, e.subject ?? null, String(e.text ?? ''),
        Number(e.at ?? Date.now()), e.kind ?? null, e.restored ? 1 : 0);
      return e;
    },
    entries() {
      return db.prepare(`select * from work_entry order by at asc`).all()
        .map(r => ({ ...r, restored: r.restored === 1 }));
    },
    /**
     * 恢复进 working。
     * 两步：① 重放经历（沿用原编号/时间，restored=1 不再触发主旨）
     *       ② **应用已保存的事项状态**——`closeItem()` 不是事件，光重放拿不回来
     */
    restoreInto(wm) {
      const rows = api.entries();
      for (const r of rows) wm.add({ ...r, restored: true });

      // ② 把"已完成"的状态补回去（否则完成后重启会复活）
      const stored = api.items({ includeDone: true });
      const liveAll = wm.open({ includeDone: true });
      for (const it of stored) {
        const live = liveAll.find(x => (x.itemId ?? null) === (it.itemId ?? null));
        if (it.done === 1 && live && !live.done) {
          wm.closeItem(x => (x.itemId ?? null) === (it.itemId ?? null));
        }
        if (it.done === 0 && !live && it.itemId) {
          // 库里有、内存里没有（事项是直接写入而非由事件重建的）
          wm.openItems?.push?.({ itemId: it.itemId, subject: it.subject, state: it.state, current: it.current, text: it.text, at: it.at, done: false });
        }
      }
      return rows.length;
    },

    /** 存/更新一条手头事项 */
    putItem(i) {
      db.prepare(`insert or replace into work_item(itemId,subject,state,current,text,at,done)
                   values(?,?,?,?,?,?,?)`).run(
        i.itemId, i.subject ?? null, i.state ?? 'confirmed', i.current ?? '',
        String(i.text ?? ''), Number(i.at ?? Date.now()), i.done ? 1 : 0);
      return i;
    },
    items({ includeDone = false } = {}) {
      const sql = includeDone ? `select * from work_item order by at asc`
                              : `select * from work_item where done=0 order by at asc`;
      return db.prepare(sql).all();
    },
    /** 从 working 同步一次（幂等） */
    syncFrom(wm) {
      for (const e of wm.all()) api.addEntry(e);
      for (const i of wm.open({ includeDone: true })) {
        api.putItem({ ...i, done: i.done === true });
      }
    },
    /** 记忆条目的完整快照（含 uncertainty / 版本链等字段），证明能从磁盘读回来 */
    putMemoryBlob(id, obj) {
      db.prepare(`insert or replace into mem_blob(id,json) values(?,?)`).run(id, JSON.stringify(obj));
      return obj;
    },
    getMemoryBlob(id) {
      const r = db.prepare(`select json from mem_blob where id=?`).get(id);
      return r ? JSON.parse(r.json) : null;
    },
    allMemoryBlobs() {
      return db.prepare(`select json from mem_blob`).all().map(r => JSON.parse(r.json));
    },
    meta(k, v) {
      if (v === undefined) {
        const r = db.prepare(`select v from work_meta where k=?`).get(k);
        return r?.v ?? null;
      }
      db.prepare(`insert or replace into work_meta(k,v) values(?,?)`).run(k, String(v));
      return v;
    },
    close() { db.close(); },
  };
  return api;
}
