/** Turns raw ExamData into an aligned grid model with computed statistics. */
import { formatErrors } from './grading/errors';
import { computeMarkStats } from './grading/marks';
import { computeStats, computeStatsFromResults, type ExamStats, type RowResult } from './grading/stats';
import { idivRule } from './grading/units';
import { formatGrade10, formatQp } from './parse/number';
import type { ExamData, ParticipationStatus } from './types';

export interface ExamModel {
  data: ExamData;
  /** values[row][taskIndex] in qp or null. */
  values: (number | null)[][];
  /** marks[row] for mark-only exams (NP or grade × 10), else empty. */
  marks: (number | null)[];
  /** totals[row]: directly entered sum in qp, or null. */
  totals: (number | null)[];
  /** errors[row]: error count × 2 (exams with error grading), or null. */
  errors: (number | null)[];
  stats: ExamStats;
  maxQp: number;
  /** Main exam: the models of its resits (empty for a resit or without resits). */
  resits: ExamModel[];
  /** Main exam: ids of the students who write a resit instead. */
  moved: Set<number>;
  /**
   * Grade statistics of the exam including its resits (participants, average, distribution,
   * "Note 5 und 6"): the main exam's rows without the moved students plus every resit row.
   * Identical to `stats` for an exam without resits.
   */
  combined: ExamStats;
}

export function scoreKey(taskId: number, studentId: number): string {
  return `${taskId}:${studentId}`;
}

/** The exam is graded with an additional error count (only possible with grades 1–6). */
export function hasErrorGrading(data: ExamData): boolean {
  return data.exam.entryMode === 'points' && data.exam.errorGrading && data.exam.scheme === 'LIN6';
}

export function buildExamModel(data: ExamData): ExamModel {
  const base = buildSheetModel(data);
  const resitData = data.resits ?? [];
  if (resitData.length === 0) return base;
  const resits = resitData.map(buildSheetModel);
  const moved = new Set(resitData.flatMap((r) => r.students.map((st) => st.id)));
  const grade = (r: RowResult): number | null => (data.exam.scheme === 'NP15' ? r.np : r.grade10);
  const rows: { status: ParticipationStatus; grade: number | null }[] = [];
  data.students.forEach((st, i) => {
    if (moved.has(st.id)) return;
    const r = base.stats.rows[i] as RowResult;
    rows.push({ status: r.status, grade: r.participant ? grade(r) : null });
  });
  const parts: RowResult[] = data.students.flatMap((st, i) => (moved.has(st.id) ? [] : [base.stats.rows[i] as RowResult]));
  for (const m of resits) {
    for (const r of m.stats.rows) {
      rows.push({ status: r.status, grade: r.participant ? grade(r) : null });
      parts.push(r);
    }
  }
  const combined = computeStatsFromResults(data.exam.scheme, rows, data.exam.rounding);
  if (hasErrorGrading(data)) {
    // Error grading: the averages of both part grades also cover every sheet.
    const avg = (vals: (number | null)[]): number | null => {
      const v = vals.filter((x): x is number => x !== null);
      return v.length ? idivRule(v.reduce((a, b) => a + b, 0) * 10, v.length, data.exam.rounding, true) : null;
    };
    combined.pointsGradeAvgHundredths = avg(parts.map((r) => r.pointsGrade10));
    combined.errorsGradeAvgHundredths = avg(parts.map((r) => r.errorsGrade10));
  }
  return { ...base, resits, moved, combined };
}

/** The result of a student in a main exam: from the resit they were moved to, else from the exam itself. */
export function studentResult(model: ExamModel, studentId: number): RowResult | undefined {
  if (model.moved.has(studentId)) {
    for (const m of model.resits) {
      const i = m.data.students.findIndex((x) => x.id === studentId);
      if (i >= 0) return m.stats.rows[i];
    }
    return undefined;
  }
  const i = model.data.students.findIndex((x) => x.id === studentId);
  return i >= 0 ? model.stats.rows[i] : undefined;
}

/** Model of one sheet (a main exam on its own, or a resit). */
function buildSheetModel(data: ExamData): ExamModel {
  // Each exam rounds its results by its own rule (set from the course's rule for older exams).
  const rounding = data.exam.rounding;
  const noResits = { resits: [] as ExamModel[], moved: new Set<number>() };
  if (data.exam.entryMode === 'grade') {
    const mm = new Map(data.marks.map((m) => [m.studentId, m.value]));
    const marks = data.students.map((st) => mm.get(st.id) ?? null);
    const stats = computeMarkStats(
      data.exam.scheme,
      data.students.map((st, i) => ({ status: st.status, value: marks[i] ?? null })),
      rounding,
    );
    const none = data.students.map(() => null);
    return { data, values: data.students.map(() => []), marks, totals: none, errors: none, stats, maxQp: 0, ...noResits, combined: stats };
  }
  const map = new Map<string, number>();
  for (const s of data.scores) map.set(scoreKey(s.taskId, s.studentId), s.qp);
  const values = data.students.map((st) => data.tasks.map((t) => map.get(scoreKey(t.id, st.id)) ?? null));
  const tm = new Map((data.totals ?? []).map((t) => [t.studentId, t.qp]));
  const totals = data.students.map((st) => tm.get(st.id) ?? null);
  const withErrors = hasErrorGrading(data);
  const em = new Map((data.errors ?? []).map((x) => [x.studentId, x.halfErrors]));
  const errors = data.students.map((st) => (withErrors ? (em.get(st.id) ?? null) : null));
  const stats = computeStats({
    scheme: data.exam.scheme,
    taskMaxQp: data.tasks.map((t) => t.maxQp),
    rows: data.students.map((st, i) => ({ status: st.status, values: values[i] as (number | null)[], totalQp: totals[i] ?? null, halfErrors: errors[i] ?? null })),
    rounding,
    errorWeights: withErrors ? { pointsWeightC: data.course.pointsWeightC, errorsWeightC: data.course.errorsWeightC } : null,
  });
  return { data, values, marks: [], totals, errors, stats, maxQp: stats.maxQp, ...noResits, combined: stats };
}

/** The student of this row writes a resit (main exam only). */
export function isMovedRow(model: ExamModel, row: number): boolean {
  const st = model.data.students[row];
  return st !== undefined && model.moved.has(st.id);
}

/** Result text of a row: "12" (NP) or "2,4" (linear), "" without result, "–" if absent. */
export function resultText(model: ExamModel, row: number): string {
  if (isMovedRow(model, row)) return '';
  const r = model.stats.rows[row];
  if (!r) return '';
  if (r.status === 'absent') return '–';
  if (!r.participant) return '';
  return model.data.exam.scheme === 'NP15' ? String(r.np) : formatGrade10(r.grade10 as number);
}

/** Error grading: grade of the points part or of the errors ("2,4"), "" without one, "–" if absent. */
export function partText(model: ExamModel, row: number, part: 'points' | 'errors'): string {
  if (isMovedRow(model, row)) return '';
  const r = model.stats.rows[row];
  if (!r) return '';
  if (r.status === 'absent') return '–';
  const g = part === 'points' ? r.pointsGrade10 : r.errorsGrade10;
  return g === null ? '' : formatGrade10(g);
}

/** Error count of a row ("3,5"), "" without one, "–" if absent. */
export function errorsText(model: ExamModel, row: number): string {
  if (isMovedRow(model, row)) return '';
  if (model.data.students[row]?.status === 'absent') return '–';
  const e = model.errors[row] ?? null;
  return e === null ? '' : formatErrors(e);
}

export function sumText(model: ExamModel, row: number): string {
  if (isMovedRow(model, row)) return '';
  const r = model.stats.rows[row];
  if (!r) return '';
  if (r.status === 'absent') return '–';
  return r.sumQp === null ? '' : formatQp(r.sumQp);
}

export function statusText(model: ExamModel, row: number): string {
  if (isMovedRow(model, row)) return 'Nachschreibtermin';
  const r = model.stats.rows[row];
  if (!r) return '';
  if (r.status === 'absent') return 'fehlt';
  if (r.participant) return 'teilgenommen';
  // Error grading: points or errors entered, but not both.
  return r.sumQp !== null || r.halfErrors !== null ? 'unvollständig' : 'nicht erfasst';
}
