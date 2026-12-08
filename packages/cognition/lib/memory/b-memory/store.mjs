// store.mjs — 一个后端：经历 SQLite + 长期记忆同库
//
// M0 只证明三件事：重放不重复、事务四件套一起提交、重启后还能查。
// 表：experience / candidate / memory / source_ref / receipt / index_job / done_activity / flow
//
// 事务纪律（v0.2 §2）：入库那一下，memory + source_ref + receipt + index_job 必须一起成或一起败。
import { DatabaseSync } from 'node:sqlite';
import { experienceId, memKey, fingerprint } from './keys.mjs';

export function openStore(file = ':memory:') {
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    create table if not exists experience(
      id text primary key,
      eventId text unique not null,
      origin text not null default 'dshai-local',
      activityId text,
      occurredAt integer not null,
      actor text not null,
      kind text not null,
      scope text not null,
      text text not null,
      outcome text
    );
    create table if not exists candidate(
      id text primary key,
      subject text,
      gist text,
      sourceRefs text not null,
      proposedKind text,
      reason text,
      status text not null default 'pending',
      score real,
      createdAt integer not null
    );
    create table if not exists memory(
      id text primary key,
      gist text not null,
      layer text not null,
      sourceRefs text not null,
      occurredAt integer,
      createdAt integer not null,
      status text not null default 'committed',
      version integer not null default 1,
      supersedes text,
      supersededBy text,
      reason text,
      subject text,
      action text,
      detail text,
      legacyId text,
      legacyRefs text,
      at integer
    );
    create table if not exists source_ref(
      memoryId text not null,
      type text not null,
      refId text not null,
      primary key (memoryId, type, refId)
    );
    create table if not exists receipt(
      key text primary key,
      fingerprint text not null,
      kind text not null,
      at integer not null
    );
    create table if not exists index_job(
      id text primary key,
      memoryId text not null,
      state text not null default 'pending',
      attempts integer not null default 0
    );
    create table if not exists done_activity(
      key text primary key,
      experienceId text,
      at integer not null
    );
    create table if not exists flow(
      at integer not null,
      kind text not null,
      ref text,
      note text
    );
  `);

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  const api = {
    raw: db,
    tx,

    /** 经历落盘：同 eventId 重放只留一条，返回 stored=false */
    putExperience(ev) {
      const id = experienceId(ev);
      const exists = db.prepare('select id from experience where eventId = ?').get(ev.eventId);
      if (exists) return { stored: false, id: exists.id, reused: true };
      db.prepare(`insert into experience(id,eventId,origin,activityId,occurredAt,actor,kind,scope,text,outcome)
                  values(?,?,?,?,?,?,?,?,?,?)`).run(
        id, ev.eventId, ev.origin ?? 'dshai-local', ev.activityId ?? null, ev.occurredAt, ev.actor, ev.kind,
        ev.scope ?? 'local', ev.text, ev.outcome ? JSON.stringify(ev.outcome) : null,
      );
      return { stored: true, id, reused: false };
    },

    listExperiences({ limit = 50 } = {}) {
      return db.prepare('select * from experience order by occurredAt desc limit ?').all(limit);
    },

    /**
     * 全量扫描（查证用，不截断）。
     * 为什么必须单独一个方法：listExperiences(limit) 是"日常想起几条"的口径，
     * 拿它去判"有没有做过"，第 61 条就永远看不见 —— 这是 ChatGPT 复现的那个反例。
     */
    scanExperiences({ since = -Infinity, until = Infinity, origin = null, kind = null } = {}) {
      const lo = Number.isFinite(since) ? since : -8.64e15;
      const hi = Number.isFinite(until) ? until : 8.64e15;
      const rows = db.prepare('select * from experience where occurredAt >= ? and occurredAt <= ? order by occurredAt asc').all(lo, hi);
      return rows.filter(r => (!origin || r.origin === origin) && (!kind || r.kind === kind));
    },
    getExperience(id) {
      return db.prepare('select * from experience where id = ?').get(id);
    },

    /** 候选：待审真源 */
    putCandidate(c) {
      db.prepare(`insert into candidate(id,subject,gist,sourceRefs,proposedKind,reason,status,score,createdAt)
                  values(?,?,?,?,?,?,?,?,?)`).run(
        c.id, c.subject ?? null, c.gist ?? null, JSON.stringify(c.sourceRefs ?? []),
        c.proposedKind ?? null, c.reason ?? null, c.status ?? 'pending', c.score ?? null, c.createdAt ?? Date.now(),
      );
      return c.id;
    },
    pendingCandidates() {
      return db.prepare("select * from candidate where status = 'pending'").all();
    },

    /**
     * 准入：一次事务写齐 memory / source_ref / receipt / index_job。
     * 幂等：同 memKey 且指纹相同 → 返回 reused；指纹不同 → 报冲突，不覆盖。
     */
    admitCandidate({ candidateId, gist, layer = 'episodic', sourceRefs = [], occurredAt = null }) {
      const key = memKey({ kind: layer, sourceRefs });
      const fp = fingerprint({ gist, layer, sourceRefs: [...sourceRefs].sort() });
      const prev = db.prepare('select * from receipt where key = ?').get(key);
      if (prev) {
        if (prev.fingerprint !== fp) return { ok: false, reason: 'conflict', key };
        return { ok: true, reused: true, key, memoryId: db.prepare('select memoryId from source_ref where refId = ? limit 1').get(sourceRefs[0])?.memoryId ?? null };
      }
      return tx(() => {
        db.prepare(`insert into memory(id,gist,layer,sourceRefs,occurredAt,createdAt,status,version)
                    values(?,?,?,?,?,?,?,1)`).run(key, gist, layer, JSON.stringify(sourceRefs), occurredAt, Date.now(), 'committed');
        for (const r of sourceRefs) {
          db.prepare('insert or ignore into source_ref(memoryId,type,refId) values(?,?,?)').run(key, 'experience', r);
        }
        db.prepare('insert into receipt(key,fingerprint,kind,at) values(?,?,?,?)').run(key, fp, 'admit', Date.now());
        db.prepare('insert into index_job(id,memoryId,state) values(?,?,?)').run('job_' + key.slice(4, 16), key, 'pending');
        db.prepare("update candidate set status = 'admitted' where id = ?").run(candidateId);
        return { ok: true, reused: false, key, memoryId: key };
      });
    },

    listMemories() {
      return db.prepare("select * from memory where status = 'committed'").all();
    },

    getMemory(id) {
      return db.prepare('select * from memory where id = ?').get(id);
    },

    /**
     * 显式更正：不覆盖、不删除，开新一代。
     * 为什么必须单独开一条路：M0 的回执幂等规定"同键异内容 = 冲突"，
     * 那是防重放覆盖用的；更正恰恰是"同键异内容"的正当场景。
     * 两者混在一起，要么更正不了，要么重放能把更正冲掉。
     */
    correctMemory({ memoryId, gist, layer = null, sourceRefs = null, reason = null }) {
      const old = db.prepare('select * from memory where id = ?').get(memoryId);
      if (!old) return { ok: false, reason: 'missing' };
      if (old.status !== 'committed') return { ok: false, reason: 'not-effective', status: old.status };
      const refs = sourceRefs ?? JSON.parse(old.sourceRefs || '[]');
      const nextVersion = Number(old.version) + 1;
      const newId = memKey({ kind: layer ?? old.layer, sourceRefs: refs, namespace: `dshai-local#v${nextVersion}` });
      if (db.prepare('select 1 as x from memory where id = ?').get(newId)) {
        return { ok: false, reason: 'conflict', memoryId: newId };
      }
      return tx(() => {
        db.prepare(`insert into memory(id,gist,layer,sourceRefs,occurredAt,createdAt,status,version,supersedes,supersededBy,reason)
                    values(?,?,?,?,?,?,?,?,?,?,?)`).run(
          newId, gist, layer ?? old.layer, JSON.stringify(refs), old.occurredAt, Date.now(),
          'committed', nextVersion, old.id, null, reason,
        );
        db.prepare("update memory set status = 'superseded', supersededBy = ? where id = ?").run(newId, old.id);
        for (const r of refs) {
          db.prepare('insert or ignore into source_ref(memoryId,type,refId) values(?,?,?)').run(newId, 'experience', r);
        }
        // 反向索引：由"更正那条经历"能查到它改的是哪条记忆
        for (const r of refs) {
          if (JSON.parse(old.sourceRefs || '[]').includes(r)) continue;
          db.prepare('insert or ignore into source_ref(memoryId,type,refId) values(?,?,?)').run(newId, 'correction', r);
        }
        db.prepare('insert into receipt(key,fingerprint,kind,at) values(?,?,?,?)').run(
          newId, fingerprint({ gist, layer: layer ?? old.layer, sourceRefs: [...refs].sort() }), 'correction', Date.now(),
        );
        db.prepare('insert into index_job(id,memoryId,state) values(?,?,?)').run('job_' + newId.slice(4, 16), newId, 'pending');
        return { ok: true, memoryId: newId, version: nextVersion, superseded: old.id };
      });
    },

    /** 一条记忆的版本链（旧版永远留着，可查） */
    memoryHistory(memoryId) {
      const out = [];
      let cur = db.prepare('select * from memory where id = ?').get(memoryId);
      while (cur) {
        out.push({ id: cur.id, version: cur.version, status: cur.status, gist: cur.gist, reason: cur.reason, sourceRefs: JSON.parse(cur.sourceRefs || '[]') });
        if (!cur.supersedes) break;
        cur = db.prepare('select * from memory where id = ?').get(cur.supersedes);
      }
      return out;
    },

    /** 反向：这条经历更正了哪条记忆（"今天这条应指向它更正的那条记忆"） */
    memoryCorrectedBy(experienceIdValue) {
      return db.prepare("select memoryId from source_ref where type = 'correction' and refId = ?").all(experienceIdValue).map(r => r.memoryId);
    },

    /** 一条记忆的证据来源（原话 id），供"你怎么知道"类追问核对 */
    evidenceOf(memoryId) {
      return db.prepare("select refId from source_ref where memoryId = ? and type = 'experience'").all(memoryId).map(r => r.refId);
    },

    /** 整条版本链上引用过的全部经历 id（去重与"同一件事"判定用） */
    refsInChain(memoryId) {
      const refs = new Set();
      const seen = new Set();
      const walk = (id) => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        const m = db.prepare('select * from memory where id = ?').get(id);
        if (!m) return;
        for (const r of JSON.parse(m.sourceRefs || '[]')) refs.add(r);
        for (const row of db.prepare("select refId from source_ref where memoryId = ? and type = 'experience'").all(id)) refs.add(row.refId);
        walk(m.supersedes);
        walk(m.supersededBy);
      };
      walk(memoryId);
      return [...refs];
    },

    /** 一条经历属于哪条记忆的版本链（"同一件事"判定用） */
    chainOfRef(experienceIdValue) {
      const rows = db.prepare("select memoryId from source_ref where refId = ?").all(experienceIdValue);
      return rows.map(r => r.memoryId);
    },

    /** M0 没有按窗口丢弃经历；留成接口，将来有淘汰时这里返回非零，闭合度自动降级 */
    droppedExperience() { return 0; },
    countOf(table) {
      return db.prepare(`select count(*) as c from ${table}`).get().c;
    },

    /** 执行幂等：活动键进 done 表，第 2 步不会因为换了 stepId 再执行 */
    hasActivity(key) { return Boolean(db.prepare('select 1 as x from done_activity where key = ?').get(key)); },
    markActivity(key, experienceIdValue = null) {
      db.prepare('insert or ignore into done_activity(key,experienceId,at) values(?,?,?)').run(key, experienceIdValue, Date.now());
    },

    log(kind, ref = null, note = null) {
      db.prepare('insert into flow(at,kind,ref,note) values(?,?,?,?)').run(Date.now(), kind, ref, note);
    },
    flowLog(limit = 40) {
      return db.prepare('select * from flow order by at desc limit ?').all(limit);
    },

    close() { try { db.close(); } catch {} },
  };
  return api;
}
