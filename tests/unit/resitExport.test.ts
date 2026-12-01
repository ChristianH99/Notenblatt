/** Resits in the exam model and the overview; the Excel tables; resit labels. */
import { describe, expect, it } from 'vitest';
import { buildExamModel, errorsText, isMovedRow, partText, resultText, statusText, studentResult, sumText } from '@shared/examModel';
import { examWorkbook, overviewWorkbook, sheetName, type XCell } from '@shared/exportTables';
import { examTitle, exportBaseName } from '@shared/labels';
import { buildOverview } from '@shared/overview';
import type { Course, Exam, ExamData, ExamStudent, GradeCategory, OverviewData, SchoolClass } from '@shared/types';

const cls: SchoolClass = { id: 1, name: '10a', schoolYear: '2025/26', createdAt: '', updatedAt: '' };
const course = (over: Partial<Course> = {}): Course => ({
  id: 7, classId: 1, subject: 'Physik', gradingSystem: 'LIN6', rounding: 'truncate', showFinal: true, finalDigits: 1,
  pointsWeightC: 100, errorsWeightC: 100, createdAt: '', updatedAt: '', ...over,
});
const exam = (over: Partial<Exam> = {}): Exam => ({
  id: 1, courseId: 7, classId: 1, kind: 'Schulaufgabe', number: '1', subject: 'Physik', examDate: '2026-03-10', teacher: 'K', scheme: 'LIN6',
  stepQp: 2, notes: '', categoryId: 1, entryMode: 'points', errorGrading: false, perTask: true, rounding: 'truncate', parentExamId: null, ...over,
});
const st = (id: number, lastName: string, nr: number, status: ExamStudent['status'] = 'present'): ExamStudent => ({ id, classId: 1, lastName, firstName: 'X', nr, status });
const data = (over: Partial<ExamData> & { exam: Exam }): ExamData => ({
  schoolClass: cls, course: course(), tasks: [], students: [], scores: [], marks: [], totals: [], errors: [], resits: [], ...over,
});

/**
 * Main exam (2 tasks of 10 points): Adler 20 → 1,0 · Berg 10 → 3,5 · Dietz absent → resit · Engel → resit.
 * Resit (total-only, 20 points, error grading 1 : 1): Dietz 18 → 1,5 with 2 errors (1,6) → 1,5 (truncated) · Engel only points.
 */
function withResit(): ExamData {
  const resit = data({
    exam: exam({ id: 2, examDate: '2026-03-24', parentExamId: 1, perTask: false, errorGrading: true, rounding: 'half_up' }),
    tasks: [{ id: 21, examId: 2, position: 0, label: 'Gesamt', maxQp: 80 }],
    students: [st(13, 'Dietz', 1), st(14, 'Engel', 2)],
    scores: [
      { taskId: 21, studentId: 13, qp: 72 },
      { taskId: 21, studentId: 14, qp: 16 },
    ],
    errors: [{ studentId: 13, halfErrors: 4 }],
  });
  return data({
    exam: exam(),
    tasks: [
      { id: 11, examId: 1, position: 0, label: 'A', maxQp: 40 },
      { id: 12, examId: 1, position: 1, label: 'B', maxQp: 40 },
    ],
    students: [st(10, 'Adler', 1), st(11, 'Berg', 2), st(13, 'Dietz', 3, 'absent'), st(14, 'Engel', 4)],
    scores: [
      { taskId: 11, studentId: 10, qp: 40 },
      { taskId: 12, studentId: 10, qp: 40 },
      { taskId: 11, studentId: 11, qp: 20 },
      { taskId: 12, studentId: 11, qp: 20 },
    ],
    resits: [resit],
  });
}

describe('exam model with resits', () => {
  it('moved rows have no result in the main sheet and the resit result for the student', () => {
    const m = buildExamModel(withResit());
    expect([...m.moved].sort()).toEqual([13, 14]);
    expect(m.resits).toHaveLength(1);
    expect([0, 1, 2, 3].map((r) => isMovedRow(m, r))).toEqual([false, false, true, true]);
    expect([0, 1, 2, 3].map((r) => resultText(m, r))).toEqual(['1,0', '3,5', '', '']);
    expect([0, 1, 2, 3].map((r) => statusText(m, r))).toEqual(['teilgenommen', 'teilgenommen', 'Nachschreibtermin', 'Nachschreibtermin']);
    expect([2, 3].map((r) => [sumText(m, r), partText(m, r, 'points'), errorsText(m, r)])).toEqual([['', '', ''], ['', '', '']]);
    // 18 of 20 → 1,5; 2 errors → 1,6; (1,5 + 1,6) / 2 = 1,55 → kaufmännisch (the resit's rule) 1,6
    expect(studentResult(m, 13)?.grade10).toBe(16);
    expect(studentResult(m, 14)?.participant).toBe(false);
    expect(studentResult(m, 10)?.grade10).toBe(10);
    expect(studentResult(m, 99)).toBeUndefined();
    // combined: 1,0 3,5 1,6 (Engel without errors has no grade yet) → 6,1 / 3 = 2,03
    expect(m.combined.participants).toBe(3);
    expect(m.combined.listed).toBe(4);
    expect(m.combined.absent).toBe(0);
    expect(m.combined.gradeAvgHundredths).toBe(203);
    expect(m.combined.counts).toEqual([1, 1, 0, 1, 0, 0]);
    // the main sheet alone keeps its own figures
    expect(m.stats.participants).toBe(2);
    expect(m.stats.absent).toBe(1);
  });

  it('without resits the combined statistics are the exam statistics', () => {
    const d = withResit();
    const m = buildExamModel({ ...d, resits: [] });
    expect(m.combined).toBe(m.stats);
    expect(m.moved.size).toBe(0);
    const r = buildExamModel(d.resits[0] as ExamData);
    expect(r.combined).toBe(r.stats);
  });

  it('with error grading the averages of both part grades cover the exam and its resit', () => {
    const d = withResit();
    // as in the app: the main exam has error grading like its resit (one task of 20 points here)
    const main: ExamData = {
      ...d,
      exam: { ...d.exam, errorGrading: true, perTask: false },
      tasks: [{ id: 11, examId: 1, position: 0, label: 'Gesamt', maxQp: 80 }],
      scores: [{ taskId: 11, studentId: 10, qp: 80 }, { taskId: 11, studentId: 11, qp: 40 }],
      errors: [{ studentId: 10, halfErrors: 0 }, { studentId: 11, halfErrors: 8 }],
    };
    const m = buildExamModel(main);
    // points part: 1,0 · 3,5 · 1,5 (Dietz) · 5,0 (Engel, points only) → 11,0 / 4 = 2,75
    expect(m.combined.pointsGradeAvgHundredths).toBe(275);
    // errors part: 1,0 · 2,2 (4 errors) · 1,6 (2 errors) → 4,8 / 3 = 1,60
    expect(m.combined.errorsGradeAvgHundredths).toBe(160);
    expect(m.stats.pointsGradeAvgHundredths).toBe(225);
  });

  it('a moved student whose resit is missing has no result', () => {
    const d = withResit();
    const m = buildExamModel(d);
    m.resits.splice(0, 1);
    expect(studentResult(m, 13)).toBeUndefined();
  });

  it('mark-only exams and Notenpunkte with resits', () => {
    const main = data({
      exam: exam({ entryMode: 'grade', scheme: 'NP15', perTask: false }),
      course: course({ gradingSystem: 'NP15' }),
      students: [st(10, 'Adler', 1), st(11, 'Berg', 2), st(12, 'Cramer', 3)],
      marks: [{ studentId: 10, value: 12 }, { studentId: 11, value: 3 }],
      resits: [
        data({
          exam: exam({ id: 2, entryMode: 'grade', scheme: 'NP15', parentExamId: 1 }),
          students: [st(12, 'Cramer', 1)],
          marks: [{ studentId: 12, value: 9 }],
        }),
      ],
    });
    const m = buildExamModel(main);
    expect(resultText(m, 2)).toBe('');
    // (12 + 3 + 9) / 3 = 8 NP; one "Note 5 und 6" (3 NP)
    expect(m.combined.gradeAvgHundredths).toBe(800);
    expect(m.combined.lowPctTenths).toBe(333);
    expect(studentResult(m, 12)?.np).toBe(9);
  });

  it('the overview takes the resit result into the exam column and its average', () => {
    const d = withResit();
    const cats: GradeCategory[] = [{ id: 1, courseId: 7, name: 'Schriftlich', weightC: 300, defaultMode: 'points', position: 0 }];
    const ov: OverviewData = { schoolClass: cls, course: course(), categories: cats, students: d.students, exams: [d] };
    const o = buildOverview(ov);
    expect(o.columns.map((c) => c.avgHundredths)).toEqual([203]);
    expect(o.rows.map((r) => r.cells[0]?.text)).toEqual(['1,0', '3,5', '1,6', '']);
    expect(o.rows.map((r) => r.finalText)).toEqual(['1,0', '3,5', '1,6', '']);
  });
});

describe('Excel tables', () => {
  const cellsOf = (row: XCell[] | undefined): unknown[] => (row ?? []).map((c) => (c === null ? null : c.v));

  it('exam workbook: results with maxima, resit sheet, figures including the resit', () => {
    const wb = examWorkbook(withResit());
    expect(wb.map((s) => s.name)).toEqual(['Ergebnisse', 'Nachschreibtermin 24.03.2026', 'Auswertung']);
    const res = wb[0]!;
    expect(res.headerRows).toBe(2);
    expect(cellsOf(res.rows[0])).toEqual(['Nr', 'Name', 'Vorname', 'A', 'B', 'Summe', 'Note', 'Status']);
    expect(cellsOf(res.rows[1])).toEqual([null, 'Höchstpunktzahl', null, 10, 10, 20, null, null]);
    expect(cellsOf(res.rows[2])).toEqual([1, 'Adler', 'X', 10, 10, 20, 1, 'teilgenommen']);
    expect(cellsOf(res.rows[3])).toEqual([2, 'Berg', 'X', 5, 5, 10, 3.5, 'teilgenommen']);
    // absent and moved: no values
    expect(cellsOf(res.rows[4])).toEqual([3, 'Dietz', 'X', null, null, null, null, 'Nachschreibtermin']);
    expect(res.rows[3]?.[6]).toEqual({ t: 'n', v: 3.5, fmt: 'dec1' });
    // resit sheet: total only, with error grading
    const nt = wb[1]!;
    expect(cellsOf(nt.rows[0])).toEqual(['Nr', 'Name', 'Vorname', 'Summe', 'Note Punkte', 'Fehler', 'Note Fehler', 'Note', 'Status']);
    expect(cellsOf(nt.rows[2])).toEqual([1, 'Dietz', 'X', 18, 1.5, 2, 1.6, 1.6, 'teilgenommen']);
    expect(cellsOf(nt.rows[3])).toEqual([2, 'Engel', 'X', 4, 5, null, null, null, 'unvollständig']);
    // figures of the whole exam
    const sum = wb[2]!.rows.map(cellsOf);
    expect(sum).toContainEqual(['Nachschreibtermin', '24.03.2026 · K · 2 Schüler/innen']);
    expect(sum).toContainEqual(['Gesamt (mit Nachschreibtermin)']);
    expect(sum).toContainEqual(['Mitgeschrieben', 3]);
    expect(sum).toContainEqual(['Ø Note', 2.03]);
    expect(sum).toContainEqual(['Ø Punkte (ohne Nachschreibtermin)', 15]);
    expect(sum).toContainEqual(['1 (sehr gut)', 1, 0.333]);
  });

  it('a resit on its own, a mark-only exam and Notenpunkte', () => {
    const d = withResit();
    // A resit on its own has no evaluation: its grades count for the exam.
    expect(examWorkbook(d.resits[0] as ExamData).map((s) => s.name)).toEqual(['Nachschreibtermin']);
    const marks = data({
      exam: exam({ entryMode: 'grade', scheme: 'NP15' }),
      course: course({ gradingSystem: 'NP15' }),
      students: [st(10, 'Adler', 1), st(11, 'Berg', 2, 'absent')],
      marks: [{ studentId: 10, value: 13 }],
    });
    const wb = examWorkbook(marks);
    expect(wb[0]?.rows.map(cellsOf)).toEqual([
      ['Nr', 'Name', 'Vorname', 'Note', 'Status'],
      [1, 'Adler', 'X', 13, 'teilgenommen'],
      [2, 'Berg', 'X', null, 'fehlt'],
    ]);
    const sum = wb[1]!.rows.map(cellsOf);
    expect(sum).toContainEqual(['Ø Notenpunkte', 13]);
    expect(sum).toContainEqual([13, 1, null]);
    expect(sum).not.toContainEqual(['Ø Punkte (ohne Nachschreibtermin)', null]);
  });

  it('overview workbook: numbers with formats, absent, excluded exams, final mark', () => {
    const d = withResit();
    const cats: GradeCategory[] = [
      { id: 1, courseId: 7, name: 'Schriftlich', weightC: 300, defaultMode: 'points', position: 0 },
      { id: 2, courseId: 7, name: 'Mündlich', weightC: 100, defaultMode: 'grade', position: 1 },
    ];
    const oral = data({
      exam: exam({ id: 5, kind: 'Abfrage', number: '', entryMode: 'grade', categoryId: 2 }),
      students: [st(10, 'Adler', 1), st(11, 'Berg', 2, 'absent'), st(13, 'Dietz', 3), st(14, 'Engel', 4)],
      marks: [{ studentId: 10, value: 25 }],
    });
    const none = data({ exam: exam({ id: 6, kind: 'Test', number: '', categoryId: null }), students: d.students });
    const wb = overviewWorkbook({ schoolClass: cls, course: course(), categories: cats, students: d.students, exams: [d, oral, none] });
    const rows = wb[0]!.rows.map(cellsOf);
    expect(wb[0]!.name).toBe('Notenübersicht');
    expect(rows[0]).toEqual([
      'Nr', 'Name', 'Vorname', 'Schriftlich: Schulaufgabe 1 · Physik · 10.03.2026', 'Mündlich: Abfrage · Physik · 10.03.2026',
      'Test · Physik · 10.03.2026 (nicht gewertet)', 'Ø Schriftlich (×3)', 'Ø Mündlich (×1)', 'Ø gesamt', 'Endnote',
    ]);
    // Adler: 1,0 written ×3, 2,5 oral ×1 → (3·1,0 + 2,5) / 4 = 1,375 → 1,37 (truncated); final 1,3
    expect(rows[1]).toEqual([1, 'Adler', 'X', 1, 2.5, null, 1, 2.5, 1.37, 1.3]);
    expect(rows[2]).toEqual([2, 'Berg', 'X', 3.5, 'fehlt', null, 3.5, null, 3.5, 3.5]);
    expect(rows[3]?.[3]).toBe(1.6);
    expect(rows.at(-1)).toEqual([null, 'Ø Klasse', null, 2.03, 2.5, null, null, null, null, null]);
    expect(wb[0]!.rows[1]?.[9]).toEqual({ t: 'n', v: 1.3, fmt: 'dec1' });
    // Notenpunkte and no final mark column
    const np = overviewWorkbook({
      schoolClass: cls,
      course: course({ gradingSystem: 'NP15', showFinal: false }),
      categories: cats,
      students: [st(10, 'Adler', 1)],
      exams: [data({ exam: exam({ entryMode: 'grade', scheme: 'NP15' }), course: course({ gradingSystem: 'NP15' }), students: [st(10, 'Adler', 1)], marks: [{ studentId: 10, value: 11 }] })],
    });
    expect(np[0]!.rows.map(cellsOf)[1]).toEqual([1, 'Adler', 'X', 11, 11, null, 11]);
    expect(np[0]!.rows[1]?.[3]).toEqual({ t: 'n', v: 11, fmt: 'int' });
  });

  it('sheet names are valid and unique', () => {
    const taken = new Set<string>();
    expect(sheetName('A/B:C*D?[E]\\F', taken)).toBe('ABCDEF');
    expect(sheetName('abcdef', taken)).toBe('abcdef 2');
    expect(sheetName('x'.repeat(40), taken)).toHaveLength(31);
    expect(sheetName('x'.repeat(40), taken)).toBe(`${'x'.repeat(29)} 2`);
    expect(sheetName('  ', taken)).toBe('Tabelle');
  });
});

describe('resit labels', () => {
  it('title and file name say Nachschreibtermin', () => {
    const e = exam({ parentExamId: 1, examDate: '2026-03-24' });
    expect(examTitle(e)).toBe('Schulaufgabe 1 · Nachschreibtermin · Physik · 24.03.2026');
    expect(exportBaseName(e, '10a')).toBe('2026-03-24_10a_Physik_Schulaufgabe-1_Nachschreibtermin');
    expect(examTitle(exam())).toBe('Schulaufgabe 1 · Physik · 10.03.2026');
  });
});
