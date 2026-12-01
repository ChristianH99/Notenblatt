/**
 * Recycle bin. Deleting a class, course, student or exam first copies every row that the delete
 * removes (the item and everything that cascades from it) into `trash.payload` as JSON, then
 * deletes as before. Restoring inserts the rows again, parents first: with their old ids where
 * these are still free (otherwise new ids, and every reference is remapped), and without the rows
 * whose parent no longer exists (e.g. scores of a task that was deleted meanwhile).
 * Erasing (by hand, emptying the bin, or after the retention period) deletes the trash row; the
 * caller then runs the secure cleanup (VACUUM), so the data is physically gone.
 */
import type Database from 'better-sqlite3';
import type { TrashKind, TrashRetention } from '@shared/types';

export type Row = Record<string, unknown>;

/** Tables in restore order (every referenced table comes before the tables that reference it). */
export const TRASH_TABLES = [
  'school_class',
  'student',
  'course',
  'course_student',
  'grade_category',
  'exam',
  'task',
  'participation',
  'score',
  'mark',
  'score_total',
  'error_count',
] as const;
export type TrashTable = (typeof TRASH_TABLES)[number];

/** Tables with an INTEGER PRIMARY KEY `id` (the others have composite keys). */
const ID_TABLES = new Set<TrashTable>(['school_class', 'student', 'course', 'grade_category', 'exam', 'task']);

/** Foreign keys: column → referenced table. `optional`: a missing target becomes NULL instead of dropping the row. */
const REFS: Record<TrashTable, { col: string; table: TrashTable; optional?: boolean }[]> = {
  school_class: [],
  student: [{ col: 'class_id', table: 'school_class' }],
  course: [{ col: 'class_id', table: 'school_class' }],
  course_student: [
    { col: 'course_id', table: 'course' },
    { col: 'student_id', table: 'student' },
  ],
  grade_category: [{ col: 'course_id', table: 'course' }],
  exam: [
    { col: 'course_id', table: 'course' },
    { col: 'category_id', table: 'grade_category', optional: true },
    { col: 'parent_exam_id', table: 'exam' },
  ],
  task: [{ col: 'exam_id', table: 'exam' }],
  participation: [
    { col: 'exam_id', table: 'exam' },
    { col: 'student_id', table: 'student' },
  ],
  score: [
    { col: 'task_id', table: 'task' },
    { col: 'student_id', table: 'student' },
  ],
  mark: [
    { col: 'exam_id', table: 'exam' },
    { col: 'student_id', table: 'student' },
  ],
  score_total: [
    { col: 'exam_id', table: 'exam' },
    { col: 'student_id', table: 'student' },
  ],
  error_count: [
    { col: 'exam_id', table: 'exam' },
    { col: 'student_id', table: 'student' },
  ],
};

export interface TrashPayload {
  /** Schema version of the rows (for future migrations of the payload). */
  v: 1;
  kind: TrashKind;
  /** Id of the deleted item itself (class, course, student or exam). */
  rootId: number;
  rows: Partial<Record<TrashTable, Row[]>>;
}

const RESULT_TABLES: TrashTable[] = ['score', 'mark', 'score_total', 'error_count'];

/** Number of results (points, marks, sums, error counts) in a payload. */
export function payloadEntries(p: TrashPayload): number {
  return RESULT_TABLES.reduce((n, t) => n + (p.rows[t]?.length ?? 0), 0);
}

function list(ids: number[]): string {
  return ids.length ? ids.join(',') : 'NULL';
}

/** Collects every row that deleting the item removes (by ON DELETE CASCADE). */
export function captureRows(db: Database.Database, kind: TrashKind, id: number): TrashPayload {
  const all = (sql: string): Row[] => db.prepare(sql).all() as Row[];
  const ids = (rows: Row[], col = 'id'): number[] => rows.map((r) => r[col] as number);
  const rows: Partial<Record<TrashTable, Row[]>> = {};

  /** Exams with everything that hangs off them. */
  const examTree = (exams: Row[]): void => {
    rows.exam = exams;
    const e = list(ids(exams));
    rows.task = all(`SELECT * FROM task WHERE exam_id IN (${e})`);
    rows.participation = all(`SELECT * FROM participation WHERE exam_id IN (${e})`);
    rows.score = all(`SELECT * FROM score WHERE task_id IN (${list(ids(rows.task))})`);
    rows.mark = all(`SELECT * FROM mark WHERE exam_id IN (${e})`);
    rows.score_total = all(`SELECT * FROM score_total WHERE exam_id IN (${e})`);
    rows.error_count = all(`SELECT * FROM error_count WHERE exam_id IN (${e})`);
  };
  /** Courses with members, categories and exams. */
  const courseTree = (courses: Row[]): void => {
    rows.course = courses;
    const c = list(ids(courses));
    rows.course_student = all(`SELECT * FROM course_student WHERE course_id IN (${c})`);
    rows.grade_category = all(`SELECT * FROM grade_category WHERE course_id IN (${c})`);
    examTree(all(`SELECT * FROM exam WHERE course_id IN (${c})`));
  };

  if (kind === 'class') {
    rows.school_class = all(`SELECT * FROM school_class WHERE id = ${id}`);
    rows.student = all(`SELECT * FROM student WHERE class_id = ${id}`);
    courseTree(all(`SELECT * FROM course WHERE class_id = ${id}`));
  } else if (kind === 'course') {
    courseTree(all(`SELECT * FROM course WHERE id = ${id}`));
  } else if (kind === 'exam') {
    // The exam and its resits (a resit has no resits of its own).
    examTree(all(`SELECT * FROM exam WHERE id = ${id} OR parent_exam_id = ${id} ORDER BY parent_exam_id IS NOT NULL, id`));
  } else {
    rows.student = all(`SELECT * FROM student WHERE id = ${id}`);
    for (const t of ['course_student', 'participation', 'score', 'mark', 'score_total', 'error_count'] as const) {
      rows[t] = all(`SELECT * FROM ${t} WHERE student_id = ${id}`);
    }
  }
  return { v: 1, kind, rootId: id, rows };
}

export interface RestoreResult {
  /** New id of the restored item (equal to the old one unless it was taken meanwhile). */
  rootId: number;
  /** Old id → new id per table, for the rows whose id had to change. */
  idMap: Map<TrashTable, Map<number, number>>;
  /**
   * Rows left out because a row they reference is missing (references already remapped). The
   * caller hands them to the bin entry that holds the missing row, so restoring that entry later
   * brings them back too (e.g. a subject restored before a student deleted after it).
   */
  skipped: { table: TrashTable; row: Row; missing: { table: TrashTable; id: number } }[];
}

/**
 * Inserts the rows of a payload again. The root row must be insertable (its parents exist),
 * otherwise `missingParent` names the table and id that is missing; nothing is written then.
 */
export function restoreRows(db: Database.Database, p: TrashPayload, renameCourse: (row: Row) => void): RestoreResult | { missingParent: { table: TrashTable; id: number } } {
  const rootTable: TrashTable = p.kind === 'class' ? 'school_class' : p.kind === 'course' ? 'course' : p.kind === 'student' ? 'student' : 'exam';
  const idMap = new Map<TrashTable, Map<number, number>>(TRASH_TABLES.map((t) => [t, new Map()]));
  const exists = (table: TrashTable, id: number): boolean => db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined;
  const columns = new Map<TrashTable, Set<string>>(
    TRASH_TABLES.map((t) => [t, new Set((db.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name))]),
  );
  const mapRef = (table: TrashTable, v: number): number => idMap.get(table)?.get(v) ?? v;
  const skipped: RestoreResult['skipped'] = [];

  // The root row's parents (other than rows in the payload) must exist.
  const root = p.rows[rootTable]?.find((r) => r.id === p.rootId);
  if (!root) throw new Error('TRASH_PAYLOAD_INVALID');
  for (const ref of REFS[rootTable]) {
    const v = root[ref.col];
    if (ref.optional || v === null || v === undefined) continue;
    if (!exists(ref.table, v as number)) return { missingParent: { table: ref.table, id: v as number } };
  }

  for (const table of TRASH_TABLES) {
    const cols = columns.get(table) as Set<string>;
    // Main exams before their resits, so a resit's parent_exam_id can be remapped.
    const srcRows = table === 'exam' ? [...(p.rows.exam ?? [])].sort((x, y) => Number(x.parent_exam_id != null) - Number(y.parent_exam_id != null)) : (p.rows[table] ?? []);
    for (const src of srcRows) {
      const row: Row = {};
      for (const [k, v] of Object.entries(src)) if (cols.has(k)) row[k] = v;
      let missing: { table: TrashTable; id: number } | null = null;
      for (const ref of REFS[table]) {
        const v = row[ref.col];
        if (v === null || v === undefined) continue;
        const mapped = mapRef(ref.table, v as number);
        row[ref.col] = mapped;
        if (exists(ref.table, mapped)) continue;
        if (ref.optional) row[ref.col] = null;
        else missing ??= { table: ref.table, id: mapped };
      }
      if (missing) {
        skipped.push({ table, row, missing });
        continue;
      }
      if (table === 'course') renameCourse(row);
      if (ID_TABLES.has(table)) {
        const oldId = row.id as number;
        if (exists(table, oldId)) delete row.id;
        const keys = Object.keys(row);
        const r = db.prepare(`INSERT INTO ${table}(${keys.join(', ')}) VALUES (${keys.map((k) => `@${k}`).join(', ')})`).run(row);
        const newId = Number(r.lastInsertRowid);
        if (newId !== oldId) idMap.get(table)?.set(oldId, newId);
      } else {
        const keys = Object.keys(row);
        db.prepare(`INSERT OR IGNORE INTO ${table}(${keys.join(', ')}) VALUES (${keys.map((k) => `@${k}`).join(', ')})`).run(row);
      }
    }
  }
  return { rootId: mapRef(rootTable, p.rootId), idMap, skipped };
}

/** Moment an item deleted at `deletedAt` is erased, or null (forever). */
export function expiresAt(retention: TrashRetention, deletedAt: Date): Date | null {
  const d = new Date(deletedAt.getTime());
  switch (retention) {
    case '1d':
      d.setUTCDate(d.getUTCDate() + 1);
      return d;
    case '1w':
      d.setUTCDate(d.getUTCDate() + 7);
      return d;
    case '1m':
      d.setUTCMonth(d.getUTCMonth() + 1);
      return d;
    case '6m':
      d.setUTCMonth(d.getUTCMonth() + 6);
      return d;
    case '1y':
      d.setUTCFullYear(d.getUTCFullYear() + 1);
      return d;
    case '2y':
      d.setUTCFullYear(d.getUTCFullYear() + 2);
      return d;
    default:
      return null;
  }
}
