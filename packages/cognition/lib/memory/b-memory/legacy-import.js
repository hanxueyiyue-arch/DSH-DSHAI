import { createHash } from 'node:crypto';

const memoryIdOf = id => `mem_${createHash('sha256').update(id).digest('hex').slice(0, 48)}`;
const eventFields = ['occurredAt', 'actor', 'kind', 'scope', 'text'];
const sameEvent = (a, b) => eventFields.every(key => a[key] === b[key]);

function legacyExperiences(records, projectExperience) {
  const events = new Map();
  for (const record of records) {
    const event = projectExperience(record?.event);
    if (!event || !Number.isFinite(Number(record?.event?.at))) continue;
    const previous = events.get(event.eventId);
    if (previous === undefined) events.set(event.eventId, event);
    else if (previous && !sameEvent(previous, event)) events.set(event.eventId, null);
  }
  return events;
}

export function importLegacyMemory(store, rows, { records, episodes, now, projectExperience }) {
  if (!Array.isArray(rows)) throw new Error('旧记忆条目必须是数组');
  const ids = new Map();
  for (const row of rows) {
    const legacyId = row?.id;
    if (typeof legacyId !== 'string' || !legacyId.trim() || ids.has(legacyId)) {
      throw new Error('旧记忆存在缺失或重复的编号');
    }
    ids.set(legacyId, memoryIdOf(legacyId));
  }

  const events = legacyExperiences(records, projectExperience);
  const episodeEvents = new Map(episodes.map(episode => [episode.id, episode.eventIds]));
  const raw = store.raw;
  const existingMemory = raw.prepare('select id, sourceRefs from memory where legacyId = ?');
  for (const id of ids.keys()) {
    const previous = existingMemory.get(id);
    if (previous) ids.set(id, previous.id);
  }

  const preceding = new Map();
  for (const row of rows) {
    if (!ids.has(row.supersededBy)) continue;
    const id = preceding.has(row.supersededBy) ? null : ids.get(row.id);
    preceding.set(row.supersededBy, id);
  }

  const existingEvent = raw.prepare('select id, occurredAt, actor, kind, scope, text from experience where eventId = ?');
  const insertMemory = raw.prepare(`
    insert into memory(id,gist,layer,sourceRefs,occurredAt,createdAt,status,version,supersedes,supersededBy,reason,subject,action,detail,legacyId,legacyRefs,at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const addRef = raw.prepare("insert or ignore into source_ref(memoryId,type,refId) values(?,'experience',?)");
  const updateRefs = raw.prepare('update memory set sourceRefs = ? where id = ?');
  const completeLinks = raw.prepare(`
    update memory set supersedes = coalesce(supersedes, ?), supersededBy = coalesce(supersededBy, ?)
    where id = ?`);

  return store.tx(() => {
    const eventRefs = new Map();
    for (const [eventId, event] of events) {
      if (!event) continue;
      const current = existingEvent.get(eventId);
      if (current && !sameEvent(current, event)) continue;
      eventRefs.set(eventId, current?.id ?? store.putExperience(event).id);
    }

    let imported = 0;
    let linked = 0;
    for (const row of rows) {
      const previous = existingMemory.get(row.id);
      const id = ids.get(row.id);
      const title = String(row.title ?? '');
      const text = String(row.content ?? '');
      const time = Number(row.occurredAt ?? row.createdAt ?? now);
      const at = Number.isFinite(time) ? time : now;
      const source = row.source ?? {};
      const rawIds = Array.isArray(source.rawEventIds) ? source.rawEventIds : [];
      const episodeIds = Array.isArray(source.episodeIds) ? source.episodeIds : [];
      const referenced = [...rawIds, ...episodeIds.flatMap(episodeId => {
        const eventIds = episodeEvents.get(episodeId);
        return Array.isArray(eventIds) ? eventIds : [];
      })];
      const refs = [...new Set(referenced.map(eventId => eventRefs.get(eventId)).filter(Boolean))];
      const supersedes = preceding.get(row.id) ?? null;
      const supersededBy = ids.get(row.supersededBy) ?? null;

      if (previous) {
        const merged = JSON.stringify([...new Set([...JSON.parse(previous.sourceRefs), ...refs])]);
        if (merged !== previous.sourceRefs) updateRefs.run(merged, id);
        if (supersedes || supersededBy) completeLinks.run(supersedes, supersededBy, id);
      } else {
        const version = Number(row.version);
        insertMemory.run(
          id, title || text.slice(0, 80), row.layer || 'episodic', JSON.stringify(refs), at, now,
          row.supersededBy ? 'superseded' : 'committed', Number.isSafeInteger(version) && version > 0 ? version : 1,
          supersedes, supersededBy, row.supersededBy ?? null, title, '', text, row.id, JSON.stringify(source), at
        );
        imported += 1;
      }
      for (const ref of refs) linked += Number(addRef.run(id, ref).changes);
    }
    return { ok: true, imported, linked, skipped: rows.length - imported, total: rows.length };
  });
}
