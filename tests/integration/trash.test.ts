import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbManager } from '../../src/main/db/manager';
import { UserError, type Repo } from '../../src/main/db/repo';
import { expiresAt } from '../../src/main/db/trash';
import type { NewExamInput } from '@shared/types';
import { createLegacyDb } from '../fixtures/legacyDb';
import { snapshotResults } from '../fixtures/legacySnapshot';

let dir: string;
let mgr: DbManager;
let repo: Repo;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-trash-'));
});
afterEach(() => {
  mgr.shutdown(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

const open = (): void => {
  mgr = new DbManager(dir, { logN: 12, heartbeatMs: 3_600_000 });
  repo = mgr.open();
};
/** The realistic legacy database (3 classes, 6 subjects, 38 exams), migrated. */
const openLegacy = (): void => {
  createLegacyDb(path.join(dir, 'notenblatt.db'));
  open();
};
const examInput = (courseId: number, over: Partial<NewExamInput> = {}): NewExamInput => ({
  courseId, kind: 'Test', number: '', examDate: '2026-02-02', teacher: '', stepQp: 2, taskCount: 2,
  copyFromExamId: null, categoryId: null, entryMode: 'points', errorGrading: false, ...over,
});
const rowCounts = (): Record<string, number> =>
  Object.fromEntries(
    ['school_class', 'student', 'course', 'course_student', 'grade_category', 'exam', 'task', 'participation', 'score', 'mark', 'score_total', 'error_count'].map((t) => [
      t,
      (repo.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n,
    ]),
  );

describe('recycle bin with a realistic database', () => {
  it('a deleted class comes back exactly as it was', () => {
    openLegacy();
    const snap = snapshotResults(repo);
    const counts = rowCounts();
    const cls = repo.classTree().find((c) => c.name === '10a')!;
    repo.deleteClass(cls.id);
    expect(repo.classTree().some((c) => c.id === cls.id)).toBe(false);
    const [item] = repo.trashItems();
    expect(item).toMatchObject({ kind: 'class', title: '10a', context: 'Schuljahr 2025/26' });
    expect(item!.entries).toBeGreaterThan(300);
    expect(repo.restoreTrash(item!.id)).toMatchObject({ kind: 'class', id: cls.id, classId: cls.id });
    expect(rowCounts()).toEqual(counts);
    expect(snapshotResults(repo)).toEqual(snap);
    expect(repo.trashItems()).toEqual([]);
  });

  it('deleted subjects, students and exams come back exactly as they were, in any order', () => {
    openLegacy();
    const snap = snapshotResults(repo);
    const counts = rowCounts();
    const tree = repo.classTree();
    const q11 = tree.find((c) => c.name === 'Q11')!;
    const physik = q11.courses.find((k) => k.subject === 'Physik')!;
    const bio = tree.find((c) => c.name === '9b')!.courses[0]!;
    repo.deleteCourse(physik.id);
    repo.deleteStudents(repo.listStudents(q11.id).slice(0, 3).map((s) => s.id));
    repo.deleteExam(bio.exams[0]!.id);
    repo.deleteExam(bio.exams[2]!.id);
    expect(repo.trashItems().map((t) => t.kind)).toEqual(['exam', 'exam', 'student', 'student', 'student', 'course']);
    // Restored newest first, then oldest first: the result is the same.
    const items = repo.trashItems();
    for (const t of [items[0], items[5], items[2], items[1], items[4], items[3]]) repo.restoreTrash(t!.id);
    expect(rowCounts()).toEqual(counts);
    expect(snapshotResults(repo)).toEqual(snap);
  });
});

describe('recycle bin rules', () => {
  function small(): { cls: number; course: number; st: number[]; exam: number } {
    open();
    const cls = repo.createClass('7c', '2025/26');
    const st = repo.addStudents(cls, [{ lastName: 'Albrecht', firstName: 'A' }, { lastName: 'Brück', firstName: 'B' }, { lastName: 'Celik', firstName: 'C' }]);
    const course = repo.createCourse(cls, 'Englisch');
    const exam = repo.createExam(examInput(course));
    const t = repo.tasks(exam);
    repo.setScores(exam, st.flatMap((s, i) => t.map((x) => ({ taskId: x.id, studentId: s, qp: 2 * i }))));
    return { cls, course, st, exam };
  }

  it('an exam cannot come back before its subject; the message names the subject in the bin', () => {
    const { course, exam } = small();
    repo.deleteExam(exam);
    repo.deleteCourse(course);
    const [courseItem, examItem] = repo.trashItems();
    expect(() => repo.restoreTrash(examItem!.id)).toThrow(/erst wiederhergestellt werden, wenn das Fach „Englisch“/);
    expect(repo.trashItems()).toHaveLength(2);
    repo.restoreTrash(courseItem!.id);
    repo.restoreTrash(examItem!.id);
    expect(repo.getExamData(exam).scores).toHaveLength(6);
    // Once the subject is erased for good, the exam can never come back.
  });

  it('a subject erased for good: its exam cannot be restored', () => {
    const { course, exam } = small();
    repo.deleteExam(exam);
    repo.deleteCourse(course);
    repo.eraseTrash(repo.trashItems().find((t) => t.kind === 'course')!.id);
    expect(() => repo.restoreTrash(repo.trashItems()[0]!.id)).toThrow(/endgültig gelöscht/);
  });

  it('ids taken meanwhile are replaced and every reference follows', () => {
    const { cls, st, exam } = small();
    const last = st[2]!;
    repo.deleteStudents([last]);
    // SQLite gives the next student the free highest id again.
    const [neu] = repo.addStudents(cls, [{ lastName: 'Neu', firstName: 'N' }]);
    expect(neu).toBe(last);
    const r = repo.restoreTrash(repo.trashItems()[0]!.id);
    expect(r.id).not.toBe(last);
    const d = repo.getExamData(exam);
    expect(d.students.map((s) => s.lastName)).toEqual(['Albrecht', 'Brück', 'Celik', 'Neu']);
    expect(d.scores.filter((s) => s.studentId === r.id).map((s) => s.qp)).toEqual([4, 4]);
    expect(d.scores.filter((s) => s.studentId === neu)).toEqual([]);
  });

  it('a restored student keeps what still exists, skips what is gone and joins exams added meanwhile', () => {
    const { course, st, exam } = small();
    repo.deleteStudents([st[1]!]);
    const t = repo.tasks(exam);
    repo.deleteTask(t[0]!.id);
    const later = repo.createExam(examInput(course));
    repo.restoreTrash(repo.trashItems()[0]!.id);
    expect(repo.getExamData(exam).scores.filter((s) => s.studentId === st[1])).toEqual([{ taskId: t[1]!.id, studentId: st[1]!, qp: 2 }]);
    expect(repo.getExamData(later).students.some((s) => s.id === st[1])).toBe(true);
    expect(repo.memberIds(course)).toContain(st[1]);
  });

  it('a restored exam gets students who joined meanwhile and a category if its own is gone', () => {
    const { cls, course, exam } = small();
    const cat = repo.addCategory(course, { name: 'Extra', weightC: 100, defaultMode: 'points' });
    repo.updateExam(exam, { categoryId: cat });
    repo.deleteExam(exam);
    repo.deleteCategory(cat);
    const [neu] = repo.addStudents(cls, [{ lastName: 'Dorn', firstName: 'D' }]);
    repo.restoreTrash(repo.trashItems()[0]!.id);
    const d = repo.getExamData(exam);
    expect(d.students.map((s) => s.id)).toContain(neu);
    expect(d.exam.categoryId).toBe(repo.categories(course)[0]!.id);
  });

  it('a subject restored next to a new subject of the same name is renamed', () => {
    const { cls, course } = small();
    repo.deleteCourse(course);
    repo.createCourse(cls, 'englisch');
    const r = repo.restoreTrash(repo.trashItems()[0]!.id);
    expect(repo.getCourse(r.id).subject).toBe('Englisch (wiederhergestellt)');
  });

  it('a student cannot come back without the class', () => {
    const { cls, st } = small();
    repo.deleteStudents([st[0]!]);
    repo.deleteClass(cls);
    const student = repo.trashItems().find((t) => t.kind === 'student')!;
    expect(student).toMatchObject({ title: 'Albrecht, A', context: '7c · 2025/26', entries: 2 });
    expect(() => repo.restoreTrash(student.id)).toThrow(UserError);
    expect(() => repo.restoreTrash(student.id)).toThrow(/Klasse „7c“/);
  });

  it('erasing and emptying; names for clipboard scrubbing', () => {
    const { cls, st } = small();
    repo.deleteStudents([st[0]!]);
    expect(repo.eraseTrash(repo.trashItems()[0]!.id)).toEqual(['Albrecht']);
    repo.deleteClass(cls);
    expect(repo.trashCount()).toBe(1);
    expect(repo.emptyTrash().sort()).toEqual(['Brück', 'Celik']);
    expect(repo.trashCount()).toBe(0);
    expect(() => repo.restoreTrash(1)).toThrow(/nicht mehr im Papierkorb/);
  });
});

describe('retention', () => {
  it('expiry dates per setting', () => {
    const d = new Date('2026-01-31T10:00:00.000Z');
    expect(expiresAt('1d', d)?.toISOString()).toBe('2026-02-01T10:00:00.000Z');
    expect(expiresAt('1w', d)?.toISOString()).toBe('2026-02-07T10:00:00.000Z');
    expect(expiresAt('1m', d)?.toISOString()).toBe('2026-03-03T10:00:00.000Z');
    expect(expiresAt('6m', d)?.toISOString()).toBe('2026-07-31T10:00:00.000Z');
    expect(expiresAt('1y', d)?.toISOString()).toBe('2027-01-31T10:00:00.000Z');
    expect(expiresAt('2y', d)?.toISOString()).toBe('2028-01-31T10:00:00.000Z');
    expect(expiresAt('forever', d)).toBeNull();
  });

  it('expired items are erased; the setting applies to items already in the bin', () => {
    open();
    const cls = repo.createClass('A', '2025/26');
    const [s1, s2] = repo.addStudents(cls, [{ lastName: 'Alt', firstName: '' }, { lastName: 'Jung', firstName: '' }]);
    repo.deleteStudents([s1!]);
    repo.deleteStudents([s2!]);
    const [jung, alt] = repo.trashItems();
    repo.db.prepare('UPDATE trash SET deleted_at = ? WHERE id = ?').run('2025-11-15T08:00:00.000Z', alt!.id);
    repo.db.prepare('UPDATE trash SET deleted_at = ? WHERE id = ?').run('2026-11-25T08:00:00.000Z', jung!.id);
    const now = new Date('2026-12-01T12:00:00.000Z');
    expect(repo.getSettings().trashRetention).toBe('1y');
    expect(repo.purgeTrash(now)).toBe(1);
    expect(repo.trashItems().map((t) => t.title)).toEqual(['Jung']);
    repo.setSetting('trashRetention', 'forever');
    expect(repo.trashItems()[0]!.expiresAt).toBeNull();
    expect(repo.purgeTrash(new Date('2099-01-01T00:00:00Z'))).toBe(0);
    repo.setSetting('trashRetention', '1w');
    expect(repo.trashItems()[0]!.expiresAt).toBe('2026-12-02T08:00:00.000Z');
    expect(repo.purgeTrash(now)).toBe(0);
    repo.setSetting('trashRetention', '1d');
    expect(repo.purgeTrash(now)).toBe(1);
    expect(repo.trashCount()).toBe(0);
  });
});
