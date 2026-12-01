import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbManager } from '../../src/main/db/manager';
import { UserError, type Repo } from '../../src/main/db/repo';
import { buildExamModel, statusText } from '@shared/examModel';
import { buildOverview } from '@shared/overview';
import type { NewExamInput, NewResitInput } from '@shared/types';

let dir: string;
let mgr: DbManager;
let repo: Repo;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-resit-'));
  mgr = new DbManager(dir, { logN: 12, heartbeatMs: 3_600_000 });
  repo = mgr.open();
});
afterEach(() => {
  mgr.shutdown(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

const examInput = (courseId: number, over: Partial<NewExamInput> = {}): NewExamInput => ({
  courseId, kind: 'Schulaufgabe', number: '1', examDate: '2026-03-10', teacher: 'Frau A', stepQp: 2, taskCount: 2,
  copyFromExamId: null, categoryId: null, entryMode: 'points', errorGrading: false, ...over,
});
const resitInput = (parentExamId: number, studentIds: number[], over: Partial<NewResitInput> = {}): NewResitInput => ({
  parentExamId, examDate: '2026-03-24', teacher: 'Herr B', stepQp: 2, structure: 'copy', taskCount: 0, errorGrading: false,
  rounding: 'half_up', studentIds, ...over,
});

/** Class 10a with 5 students and the subject Mathematik in grades 1–6 (linear). */
function setup(): { cls: number; course: number; st: number[]; exam: number; tasks: number[] } {
  const cls = repo.createClass('10a', '2025/26');
  const st = repo.addStudents(cls, ['Adler', 'Bauer', 'Cramer', 'Dietz', 'Engel'].map((n) => ({ lastName: n, firstName: 'X' })));
  const course = repo.createCourse(cls, 'Mathematik');
  repo.updateCourseGrading(course, { gradingSystem: 'LIN6' });
  const exam = repo.createExam(examInput(course));
  const tasks = repo.tasks(exam).map((t) => t.id);
  repo.updateTask(tasks[0]!, { maxQp: 40 });
  repo.updateTask(tasks[1]!, { maxQp: 40 });
  // Adler 20/20 (1,0) · Bauer 10/10 (3,5) · Cramer 15/5 (3,5) · Dietz absent · Engel not written yet
  repo.setScores(exam, [
    { taskId: tasks[0]!, studentId: st[0]!, qp: 40 }, { taskId: tasks[1]!, studentId: st[0]!, qp: 40 },
    { taskId: tasks[0]!, studentId: st[1]!, qp: 20 }, { taskId: tasks[1]!, studentId: st[1]!, qp: 20 },
    { taskId: tasks[0]!, studentId: st[2]!, qp: 30 }, { taskId: tasks[1]!, studentId: st[2]!, qp: 10 },
  ]);
  repo.setParticipation(exam, st[3]!, 'absent');
  return { cls, course, st, exam, tasks };
}

describe('resits', () => {
  it('a resit has its own date, structure and settings and only the moved students', () => {
    const { st, exam, course } = setup();
    const r = repo.createResit(resitInput(exam, [st[3]!, st[4]!], { stepQp: 1, rounding: 'half_favor', errorGrading: true }));
    const d = repo.getExamData(r);
    expect(d.exam).toMatchObject({ parentExamId: exam, courseId: course, kind: 'Schulaufgabe', number: '1', examDate: '2026-03-24', teacher: 'Herr B', stepQp: 1, rounding: 'half_favor', errorGrading: true, scheme: 'LIN6' });
    expect(d.exam.categoryId).toBe(repo.getExamData(exam).exam.categoryId);
    expect(d.tasks.map((t) => [t.label, t.maxQp])).toEqual([['1', 40], ['2', 40]]);
    expect(d.students.map((s) => [s.lastName, s.status])).toEqual([['Dietz', 'present'], ['Engel', 'present']]);
    expect(d.resits).toEqual([]);
    const main = repo.getExamData(exam);
    expect(main.resits.map((x) => x.exam.id)).toEqual([r]);
    // The main exam still lists every student; the moved ones are marked.
    const m = buildExamModel(main);
    expect(main.students).toHaveLength(5);
    expect([...m.moved].sort()).toEqual([st[3]!, st[4]!].sort());
    expect(main.students.map((_, i) => statusText(m, i))).toEqual(['teilgenommen', 'teilgenommen', 'teilgenommen', 'Nachschreibtermin', 'Nachschreibtermin']);
  });

  it('total-only and new-task structures; resits are not in the lists but in the copy list', () => {
    const { st, exam, course } = setup();
    const r1 = repo.createResit(resitInput(exam, [st[3]!], { structure: 'total', totalMaxQp: 100 }));
    expect(repo.getExamData(r1).exam.perTask).toBe(false);
    expect(repo.tasks(r1).map((t) => [t.label, t.maxQp])).toEqual([['Gesamt', 100]]);
    const r2 = repo.createResit(resitInput(exam, [st[4]!], { structure: 'tasks', taskCount: 3 }));
    expect(repo.tasks(r2)).toHaveLength(3);
    expect(() => repo.createResit(resitInput(exam, [], { structure: 'total', totalMaxQp: 0 }))).toThrow(UserError);
    expect(repo.classTree()[0]!.courses.find((k) => k.id === course)!.exams.map((e) => e.id)).toEqual([exam]);
    expect(repo.allExams().find((e) => e.id === r1)!.title).toContain('Nachschreibtermin');
    expect(() => repo.createResit(resitInput(r1, []))).toThrow(/keinen eigenen/);
    expect(() => repo.duplicateExam(r1)).toThrow(UserError);
  });

  it('moving is refused while the student has results; results go into the right exam only', () => {
    const { st, exam, tasks } = setup();
    const r = repo.createResit(resitInput(exam, [st[3]!]));
    expect(() => repo.moveToResit(r, [st[0]!])).toThrow(/bereits Ergebnisse/);
    // A moved student gets no results in the main exam …
    expect(() => repo.setScores(exam, [{ taskId: tasks[0]!, studentId: st[3]!, qp: 4 }])).toThrow(/Nachschreibtermin/);
    expect(() => repo.setTotals(exam, [{ studentId: st[3]!, qp: 4 }])).toThrow(/Nachschreibtermin/);
    expect(() => repo.setParticipation(exam, st[3]!, 'present')).toThrow(/Nachschreibtermin/);
    // … but in the resit; students not moved get none there.
    const rt = repo.tasks(r).map((t) => t.id);
    repo.setScores(r, [{ taskId: rt[0]!, studentId: st[3]!, qp: 30 }, { taskId: rt[1]!, studentId: st[3]!, qp: 30 }]);
    expect(() => repo.setScores(r, [{ taskId: rt[0]!, studentId: st[4]!, qp: 4 }])).toThrow(/gehört nicht/);
    // Moving back is refused while the resit holds results.
    expect(() => repo.moveBackFromResit(r, [st[3]!])).toThrow(/bereits Ergebnisse/);
    repo.moveToResit(r, [st[4]!]);
    repo.moveBackFromResit(r, [st[4]!]);
    expect(repo.getExamData(r).students.map((s) => s.id)).toEqual([st[3]!]);
    // A second resit cannot take a student of the first.
    const r2 = repo.createResit(resitInput(exam, []));
    expect(() => repo.moveToResit(r2, [st[3]!])).toThrow(/anderen Nachschreibtermin/);
  });

  it('the exam average, distribution and overview include the resit results', () => {
    const { st, exam, course } = setup();
    const before = buildExamModel(repo.getExamData(exam));
    expect(before.combined).toBe(before.stats);
    expect(before.stats.participants).toBe(3);
    // (10 + 35 + 35) / 3 = 26,67 → 2,66 (truncated)
    expect(before.stats.gradeAvgHundredths).toBe(266);
    const r = repo.createResit(resitInput(exam, [st[3]!, st[4]!], { structure: 'total', totalMaxQp: 100 }));
    repo.setTotals(r, [{ studentId: st[3]!, qp: 100 }, { studentId: st[4]!, qp: 0 }]);
    const m = buildExamModel(repo.getExamData(exam));
    // The main sheet alone is unchanged …
    expect(m.stats.participants).toBe(3);
    expect(m.stats.gradeAvgHundredths).toBe(266);
    // … the exam as a whole has 5 grades: 1,0 3,5 3,5 1,0 6,0 → 15,0 / 5 = 3,00
    expect(m.combined.participants).toBe(5);
    expect(m.combined.gradeAvgHundredths).toBe(300);
    expect(m.combined.counts).toEqual([2, 0, 0, 2, 0, 1]);
    expect(m.combined.absent).toBe(0);
    const o = buildOverview(repo.overview(course));
    expect(o.columns.map((c) => c.exam.id)).toEqual([exam]);
    expect(o.columns[0]!.avgHundredths).toBe(300);
    expect(o.rows.map((row) => row.cells[0]!.text)).toEqual(['1,0', '3,5', '3,5', '1,0', '6,0']);
  });

  it('kind, number and category follow the main exam; the grading system switches resits too', () => {
    const { st, exam, course } = setup();
    const r = repo.createResit(resitInput(exam, [st[3]!], { structure: 'total', totalMaxQp: 20 }));
    const oral = repo.categories(course)[1]!.id;
    repo.updateExam(exam, { kind: 'Klausur', number: '2', categoryId: oral });
    expect(repo.getExamData(r).exam).toMatchObject({ kind: 'Klausur', number: '2', categoryId: oral });
    expect(() => repo.updateExam(r, { kind: 'X' })).toThrow(/Nachschreibtermins/);
    repo.updateExam(r, { examDate: '2026-04-01', teacher: 'C', rounding: 'truncate', perTask: true });
    expect(repo.getExamData(r).exam).toMatchObject({ examDate: '2026-04-01', teacher: 'C', rounding: 'truncate', perTask: true });
    repo.updateCourseGrading(course, { gradingSystem: 'NP15' });
    expect(repo.getExamData(r).exam.scheme).toBe('NP15');
  });

  it('new students and new members join main exams only', () => {
    const { cls, st, exam, course } = setup();
    const r = repo.createResit(resitInput(exam, [st[3]!]));
    const [neu] = repo.addStudents(cls, [{ lastName: 'Fuchs', firstName: 'Y' }]);
    expect(repo.getExamData(exam).students.some((s) => s.id === neu)).toBe(true);
    expect(repo.getExamData(r).students.some((s) => s.id === neu)).toBe(false);
    repo.setCourseMember(course, neu!, false);
    repo.setCourseMember(course, neu!, true);
    expect(repo.getExamData(r).students.map((s) => s.id)).toEqual([st[3]!]);
  });

  it('deleting a resit returns its students to the main exam; deleting the exam takes its resits along', () => {
    const { st, exam } = setup();
    const r = repo.createResit(resitInput(exam, [st[3]!]));
    repo.deleteExam(r);
    expect(buildExamModel(repo.getExamData(exam)).moved.size).toBe(0);
    expect(repo.trashItems().map((t) => t.title)).toEqual(['Schulaufgabe 1 · Nachschreibtermin · Mathematik · 24.03.2026']);
    repo.restoreTrash(repo.trashItems()[0]!.id);
    expect([...buildExamModel(repo.getExamData(exam)).moved]).toEqual([st[3]!]);
    repo.deleteExam(exam);
    expect(repo.examExists(r)).toBe(false);
    expect(repo.trashItems()).toHaveLength(1);
    repo.restoreTrash(repo.trashItems()[0]!.id);
    expect(repo.getExamData(exam).resits.map((x) => x.exam.id)).toEqual([r]);
  });
});
