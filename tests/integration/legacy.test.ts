/**
 * An existing database from schema version 6 (before per-exam rounding, resits and the recycle
 * bin) is migrated without changing any stored value or any computed result. The expected results
 * in tests/fixtures/legacy-v6.expected.json were computed by the program version that still used
 * schema 6, from the same generated database.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbManager } from '../../src/main/db/manager';
import type { Repo } from '../../src/main/db/repo';
import { SCHEMA_VERSION } from '../../src/main/db/schema';
import { buildExamModel } from '@shared/examModel';
import { buildOverview } from '@shared/overview';
import { createLegacyDb, LEGACY_VERSION } from '../fixtures/legacyDb';
import { snapshotResults } from '../fixtures/legacySnapshot';

const EXPECTED = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/legacy-v6.expected.json'), 'utf8')) as unknown;
const TABLES = ['setting', 'school_class', 'student', 'course', 'course_student', 'grade_category', 'exam', 'task', 'participation', 'score', 'mark', 'score_total', 'error_count'];

let dir: string;
let mgr: DbManager;
let repo: Repo;
let before: Record<string, Record<string, unknown>[]>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-legacy-'));
  const file = path.join(dir, 'notenblatt.db');
  createLegacyDb(file);
  const raw = new Database(file, { readonly: true });
  expect(raw.pragma('user_version', { simple: true })).toBe(LEGACY_VERSION);
  before = Object.fromEntries(TABLES.map((t) => [t, raw.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Record<string, unknown>[]]));
  raw.close();
  mgr = new DbManager(dir, { logN: 12, heartbeatMs: 3_600_000 });
  repo = mgr.open();
});
afterEach(() => {
  mgr.shutdown(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('migration of an existing schema-6 database', () => {
  it('keeps every stored row and value', () => {
    expect(repo.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    for (const t of TABLES) {
      const rows = repo.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Record<string, unknown>[];
      // Only the columns that existed before are compared; new columns are checked below.
      const old = before[t] as Record<string, unknown>[];
      expect(rows.length, t).toBe(old.length);
      rows.forEach((r, i) => {
        const o = old[i] as Record<string, unknown>;
        expect(Object.fromEntries(Object.keys(o).map((k) => [k, r[k]])), `${t} row ${i}`).toEqual(o);
      });
    }
    expect(before.exam!.length).toBe(38);
    expect(before.score!.length).toBeGreaterThan(500);
  });

  it('gives every existing exam the rounding rule of its subject, as no resit and nothing in the bin', () => {
    const rows = repo.db.prepare('SELECT e.rounding, c.rounding AS course_rounding, e.parent_exam_id FROM exam e JOIN course c ON c.id = e.course_id').all() as {
      rounding: string;
      course_rounding: string;
      parent_exam_id: number | null;
    }[];
    expect(rows).toHaveLength(38);
    for (const r of rows) {
      expect(r.rounding).toBe(r.course_rounding);
      expect(r.parent_exam_id).toBeNull();
    }
    expect(new Set(rows.map((r) => r.rounding))).toEqual(new Set(['half_up', 'half_favor', 'truncate']));
    expect(repo.trashItems()).toEqual([]);
  });

  it('computes exactly the same points, grades, averages and final marks as before', () => {
    expect(snapshotResults(repo)).toEqual(EXPECTED);
  });

  it('keeps the old settings; the default rounding of new exams follows the old default', () => {
    const st = repo.getSettings();
    expect(st).toMatchObject({ teacher: 'Frau Beispiel', school: 'Testgymnasium', defaultGradingSystem: 'NP15', defaultRounding: 'half_up', defaultRoundingDigits: 0 });
    expect(st.defaultExamRounding).toBe('half_up');
    expect(st.trashRetention).toBe('1y');
  });

  it('new exams use the new options; old exams keep theirs', () => {
    const math = repo.classTree()[0]!.courses.find((k) => k.subject === 'Mathematik')!;
    expect(math.rounding).toBe('truncate');
    const oldExams = repo.overview(math.id).exams.map((d) => [d.exam.id, d.exam.rounding]);
    const input = {
      courseId: math.id, kind: 'Kurzarbeit', number: '', examDate: '2026-05-04', teacher: '', stepQp: 2 as const,
      taskCount: 3, copyFromExamId: null, categoryId: null, entryMode: 'points' as const, errorGrading: false,
    };
    // Default for new exams after the migration: the old default rule (kaufmännisch here) …
    const a = repo.createExam(input);
    expect(repo.getExamData(a).exam).toMatchObject({ rounding: 'half_up', parentExamId: null });
    // … and the new setting once it is changed.
    repo.setSetting('defaultExamRounding', 'half_favor');
    const b = repo.createExam(input);
    expect(repo.getExamData(b).exam.rounding).toBe('half_favor');
    expect(repo.overview(math.id).exams.filter((d) => d.exam.id !== a && d.exam.id !== b).map((d) => [d.exam.id, d.exam.rounding])).toEqual(oldExams);
  });

  it('changing the final rounding of a subject leaves the results of its exams alone', () => {
    const k = repo.classTree()[0]!.courses.find((x) => x.subject === 'Deutsch')!;
    const examAvgs = (): (number | null)[] => repo.overview(k.id).exams.map((d) => buildExamModel(d).stats.gradeAvgHundredths);
    const cells = (): unknown => buildOverview(repo.overview(k.id)).rows.map((r) => r.cells.map((c) => c.value));
    const a = examAvgs();
    const c = cells();
    const finalsBefore = buildOverview(repo.overview(k.id)).rows.map((r) => r.final);
    repo.updateCourseGrading(k.id, { rounding: 'truncate', finalDigits: 1 });
    expect(examAvgs()).toEqual(a);
    expect(cells()).toEqual(c);
    expect(buildOverview(repo.overview(k.id)).rows.map((r) => r.final)).not.toEqual(finalsBefore);
  });

  it('a resit added to an old exam changes nothing else', () => {
    const snap = snapshotResults(repo) as { courses: { id: number; exams: { id: number; rows: unknown[][] }[] }[] }[];
    const k = repo.classTree()[1]!.courses[0]!;
    const d = repo.overview(k.id).exams.find((x) => x.exam.entryMode === 'points' && x.students.some((s) => s.status === 'absent'))!;
    const absent = d.students.filter((s) => s.status === 'absent').map((s) => s.id);
    // Students without results can be moved; the absent ones have none.
    const resit = repo.createResit({
      parentExamId: d.exam.id, examDate: '2026-06-01', teacher: '', stepQp: 2, structure: 'total', taskCount: 0, totalMaxQp: 80,
      errorGrading: false, rounding: 'truncate', studentIds: absent,
    });
    const after = snapshotResults(repo) as typeof snap;
    // Every other course is unchanged; in this course only the exam with the resit differs.
    expect(after.map((c) => c.courses.filter((x) => x.id !== k.id))).toEqual(snap.map((c) => c.courses.filter((x) => x.id !== k.id)));
    const exOld = snap.flatMap((c) => c.courses).find((x) => x.id === k.id)!.exams.filter((x) => x.id !== d.exam.id);
    const exNew = after.flatMap((c) => c.courses).find((x) => x.id === k.id)!.exams.filter((x) => x.id !== d.exam.id);
    expect(exNew).toEqual(exOld);
    expect(repo.getExamData(d.exam.id).resits.map((r) => r.exam.id)).toEqual([resit]);
    expect(repo.classTree()[1]!.courses[0]!.exams.some((e) => e.id === resit)).toBe(false);
  });
});
