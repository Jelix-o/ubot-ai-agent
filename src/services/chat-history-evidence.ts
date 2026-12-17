import type { SharedDb } from "../shared/sqlite.js";
import { beijingClock, beijingDateKey,  } from "../utils/beijing-calendar.js";

export interface HistoryQuery {
  groupId: string;
  sourceRowId: number;
  receivedAt: number;
  start: number;
  end: number;
  question: string;
  target?: { id: string; name: string };
  quoteId?: string;
  preferToday?: boolean;
  excludedUserIds: string[];
  requestIds: number[];
  allQuotes?: boolean;
}

type Row = {
  id: number; msg_id: string; user_id: string; text: string; created_at: number; name: string;
  reply_to: string | null; mentioned: number;
};
export interface HistoryLine {
  time: string; speaker: string; text: string; target?: boolean; replyTo?: number; mentionsTarget?: boolean;
}

const clock = (ms: number) => beijingDateKey(new Date(ms)) + " " + beijingClock(new Date(ms));
export function selectHistoryEvidence(db: SharedDb, query: HistoryQuery) {
  const excluded = new Set(query.excludedUserIds);
  const target = query.target;

  const statement = db.db.prepare(
    "SELECT m.id,m.msg_id,m.user_id,m.created_at,m.reply_to,m.text, " +
    "coalesce(nullif(trim(m.sender_card),''),m.sender_nickname,'') name, " +
    "CASE WHEN ? IS NOT NULL AND json_valid(m.verified_mention_user_ids_json) THEN " +
    "EXISTS (SELECT 1 FROM json_each(m.verified_mention_user_ids_json) WHERE CAST(value AS TEXT)=?) ELSE 0 END mentioned " +
    "FROM messages m WHERE m.group_id=? AND m.id<? AND m.created_at BETWEEN ? AND ? " +
    "AND m.is_bot_msg=0 AND (m.processable=1 OR m.drop_reason='rate_limited') AND m.has_at_bot=0 " +
    "AND trim(m.text)<>'' AND ltrim(m.text) NOT LIKE '#%' AND lower(ltrim(m.text)) NOT LIKE '/bt%' " +
    "AND NOT EXISTS (SELECT 1 FROM participation_decisions p WHERE p.source_row_id=m.id AND p.action='admin_command') " +
    "AND NOT EXISTS (SELECT 1 FROM retracted r WHERE r.msg_key=m.group_id||':'||m.msg_id) " +
    "ORDER BY m.created_at,m.id"
  );
    const lines: HistoryLine[] = [];
    const authors = new Map<string, number>();
    const names = new Map<string, Set<string>>();
    const records: Row[] = [];
    const positions = new Map<string, number>();
    for (const item of statement.iterate(target?.id ?? null, target?.id ?? null, query.groupId, query.sourceRowId, query.start, query.end)) {
      const row = item as unknown as Row;
      if (excluded.has(row.user_id) || query.requestIds.includes(row.id) || (query.allQuotes && target && target.id !== row.user_id)) continue;
      if (!authors.has(row.user_id)) authors.set(row.user_id, authors.size + 1);
      const name = (target?.id === row.user_id ? target.name : row.name.trim()) || "群友" + authors.get(row.user_id);
      if (!names.has(name)) names.set(name, new Set());
      names.get(name)!.add(row.user_id);
      const replyTo = positions.get(row.reply_to ?? "");
      lines.push({ time: clock(row.created_at), speaker: name, text: row.text.replace(/@\d{5,}/gu, "@群友"), replyTo, target: target?.id === row.user_id || undefined, mentionsTarget: Boolean(row.mentioned) || undefined });
      records.push(row);
      positions.set(row.msg_id, lines.length);
    }
    lines.forEach((line, i) => {
      if (names.get(line.speaker)!.size > 1) line.speaker += "（群友" + authors.get(records[i]!.user_id) + "）";
    });
    return { lines, valid: (blocked: string[], indices?: number[]) =>
      (indices ?? lines.map((_, i) => i)).every(i => {
        const row = records[i]!;
        return !blocked.includes(row.user_id) && !db.isRetracted(query.groupId, row.msg_id);
      }) };
}
