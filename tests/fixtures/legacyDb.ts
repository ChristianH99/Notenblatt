/**
 * A realistic database in schema version 6 (the last version before resits, the recycle bin and
 * per-exam rounding), generated deterministically with raw SQL so it never depends on the current
 * Repo code. Used to prove that migrating an existing database changes no points, marks, schemes
 * or results: `legacy-v6.expected.json` was computed from this database by the program version
 * that still used schema 6 (see tests/integration/legacy.test.ts).
 */
import Database from 'better-sqlite3';
import { MIGRATIONS } from '../../src/main/db/schema';

/** Schema version of the generated database. */
export const LEGACY_VERSION = 6;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LAST = ['Müller', 'Schmidt', 'Schneider', 'Fischer', 'Weber', 'Meyer', 'Wagner', 'Becker', 'Schulz', 'Hoffmann', 'Schäfer', 'Koch', 'Bauer', 'Richter', 'Klein', 'Wolf', 'Schröder', 'Neumann', 'Schwarz', 'Zimmermann', 'Braun', 'Krüger', 'Hofmann', 'Hartmann', 'Lange', 'Özdemir', 'Werner', 'Krause'];
const FIRST = ['Anna', 'Ben', 'Clara', 'David', 'Emma', 'Felix', 'Greta', 'Hannah', 'Ida', 'Jonas', 'Karl', 'Lea', 'Mia', 'Noah', 'Ole', 'Paula', 'Quentin', 'Rosa', 'Sophie', 'Tim', 'Uwe', 'Vera', 'Wiebke', 'Yusuf', 'Zoe'];

interface CourseSpec {
  subject: string;
  system: 'NP15' | 'LIN6';
  rounding: 'half_up' | 'half_favor' | 'truncate';
  showFinal: 0 | 1;
  digits: 0 | 1;
  pw: number;
  ew: number;
}

interface ClassSpec {
  name: string;
  year: string;
  students: number;
  courses: CourseSpec[];
}

const CLASSES: ClassSpec[] = [
  {
    name: '10a',
    year: '2025/26',
    students: 24,
    courses: [
      { subject: 'Mathematik', system: 'LIN6', rounding: 'truncate', showFinal: 1, digits: 1, pw: 100, ew: 100 },
      { subject: 'Deutsch', system: 'LIN6', rounding: 'half_favor', showFinal: 1, digits: 0, pw: 200, ew: 100 },
      { subject: 'Englisch', system: 'NP15', rounding: 'half_up', showFinal: 0, digits: 0, pw: 100, ew: 100 },
    ],
  },
  {
    name: 'Q11',
    year: '2025/26',
    students: 18,
    courses: [
      { subject: 'Physik', system: 'NP15', rounding: 'truncate', showFinal: 1, digits: 0, pw: 100, ew: 100 },
      { subject: 'Chemie', system: 'NP15', rounding: 'half_favor', showFinal: 1, digits: 1, pw: 100, ew: 100 },
    ],
  },
  {
    name: '9b',
    year: '2024/25',
    students: 20,
    courses: [{ subject: 'Biologie', system: 'LIN6', rounding: 'half_up', showFinal: 1, digits: 1, pw: 100, ew: 300 }],
  },
];

/** Creates the schema-6 database file and fills it. */
export function createLegacyDb(file: string, seed = 20251201): void {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  for (const m of MIGRATIONS.slice(0, LEGACY_VERSION)) {
    db.transaction(() => (typeof m === 'string' ? db.exec(m) : m(db)))();
  }
  db.pragma(`user_version = ${LEGACY_VERSION}`);
  fillLegacyDb(db, seed);
  db.close();
}

function fillLegacyDb(db: Database.Database, seed: number): void {
  const r = rng(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)] as T;
  const setting = db.prepare('INSERT INTO setting(key, value) VALUES (?, ?)');
  for (const [k, v] of [
    ['teacher', 'Frau Beispiel'],
    ['school', 'Testgymnasium'],
    ['defaultGradingSystem', 'NP15'],
    ['defaultRounding', 'half_up'],
    ['defaultShowFinal', '1'],
    ['defaultRoundingDigits', '0'],
    ['retentionMonths', '24'],
  ]) {
    setting.run(k, v);
  }

  const insClass = db.prepare('INSERT INTO school_class(name, school_year) VALUES (?, ?)');
  const insStudent = db.prepare('INSERT INTO student(class_id, last_name, first_name) VALUES (?, ?, ?)');
  const insCourse = db.prepare(
    'INSERT INTO course(class_id, subject, grading_system, final_digits, rounding, show_final, points_weight_c, errors_weight_c) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insMember = db.prepare('INSERT INTO course_student(course_id, student_id) VALUES (?, ?)');
  const insCat = db.prepare('INSERT INTO grade_category(course_id, name, weight_c, default_mode, position) VALUES (?, ?, ?, ?, ?)');
  const insExam = db.prepare(
    `INSERT INTO exam(course_id, kind, number, exam_date, teacher, scheme, step_qp, notes, category_id, entry_mode, error_grading, per_task)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insTask = db.prepare('INSERT INTO task(exam_id, position, label, max_qp) VALUES (?, ?, ?, ?)');
  const insPart = db.prepare('INSERT INTO participation(exam_id, student_id, status) VALUES (?, ?, ?)');
  const insScore = db.prepare('INSERT INTO score(task_id, student_id, points_qp) VALUES (?, ?, ?)');
  const insTotal = db.prepare('INSERT INTO score_total(exam_id, student_id, points_qp) VALUES (?, ?, ?)');
  const insErr = db.prepare('INSERT INTO error_count(exam_id, student_id, half_errors) VALUES (?, ?, ?)');
  const insMark = db.prepare('INSERT INTO mark(exam_id, student_id, value) VALUES (?, ?, ?)');

  db.transaction(() => {
    for (const cs of CLASSES) {
      const classId = Number(insClass.run(cs.name, cs.year).lastInsertRowid);
      const students: number[] = [];
      for (let i = 0; i < cs.students; i++) {
        students.push(Number(insStudent.run(classId, `${pick(LAST)}${i % 3 === 0 ? '-' + pick(LAST) : ''}`, pick(FIRST)).lastInsertRowid));
      }
      cs.courses.forEach((k, ki) => {
        const courseId = Number(insCourse.run(classId, k.subject, k.system, k.digits, k.rounding, k.showFinal, k.pw, k.ew).lastInsertRowid);
        // Every course but the first leaves one or two students out.
        const members = students.filter((_, i) => ki === 0 || (i + ki) % 9 !== 0);
        for (const s of members) insMember.run(courseId, s);
        const written = Number(insCat.run(courseId, 'Schriftlich', 300, 'points', 0).lastInsertRowid);
        const oral = Number(insCat.run(courseId, 'Mündlich', 100, 'grade', 1).lastInsertRowid);
        const extra = ki % 2 === 0 ? Number(insCat.run(courseId, 'Praktisch', 150, 'points', 2).lastInsertRowid) : written;

        type Plan = { kind: string; mode: 'points' | 'grade'; perTask: boolean; errors: boolean; cat: number | null; scheme: 'NP15' | 'LIN6' };
        const plans: Plan[] = [
          { kind: 'Schulaufgabe', mode: 'points', perTask: true, errors: false, cat: written, scheme: k.system },
          { kind: 'Schulaufgabe', mode: 'points', perTask: false, errors: false, cat: written, scheme: k.system },
          { kind: 'Stegreifaufgabe', mode: 'points', perTask: true, errors: false, cat: extra, scheme: k.system },
          { kind: 'Rechenschaftsablage', mode: 'grade', perTask: false, errors: false, cat: oral, scheme: k.system },
          { kind: 'Referat', mode: 'grade', perTask: false, errors: false, cat: oral, scheme: k.system },
        ];
        if (k.system === 'LIN6') plans.push({ kind: 'Diktat', mode: 'points', perTask: true, errors: true, cat: written, scheme: 'LIN6' });
        // Exceptions the overview must keep excluding: no category, and a mark-only exam in the other system.
        if (ki === 0) plans.push({ kind: 'Test', mode: 'points', perTask: true, errors: false, cat: null, scheme: k.system });
        if (ki === 1) plans.push({ kind: 'Abfrage', mode: 'grade', perTask: false, errors: false, cat: oral, scheme: k.system === 'NP15' ? 'LIN6' : 'NP15' });

        plans.forEach((p, pi) => {
          const step = pick([1, 2, 4] as const);
          const year = Number(cs.year.slice(0, 4));
          const date = `${pi < 3 ? year : year + 1}-${String(((pi * 2 + ki) % 12) + 1).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`;
          const examId = Number(
            insExam.run(courseId, p.kind, String(pi + 1), date, pick(['Frau Beispiel', 'Herr Muster', '']), p.scheme, step, pi === 0 ? 'Teil A und B' : null, p.cat, p.mode, p.errors ? 1 : 0, p.perTask ? 1 : 0)
              .lastInsertRowid,
          );
          const tasks: { id: number; max: number }[] = [];
          if (p.mode === 'points') {
            const n = p.perTask ? int(2, 8) : 1;
            for (let t = 0; t < n; t++) {
              const max = step * int(Math.ceil(4 / step), Math.floor(60 / step));
              tasks.push({ id: Number(insTask.run(examId, t, p.perTask ? String(t + 1) : 'Gesamt', max).lastInsertRowid), max });
            }
          }
          for (const s of members) {
            const absent = r() < 0.06;
            insPart.run(examId, s, absent ? 'absent' : 'present');
            if (absent || r() < 0.04) continue; // absent, or not yet entered
            if (p.mode === 'grade') {
              insMark.run(examId, s, p.scheme === 'NP15' ? int(0, 15) : int(10, 60));
              continue;
            }
            const skill = 0.25 + r() * 0.75;
            if (p.perTask && r() < 0.08) {
              // Directly entered sum; some task values stay underneath (kept but ignored).
              const max = tasks.reduce((a, t) => a + t.max, 0);
              insTotal.run(examId, s, step * Math.floor((max * skill) / step));
              if (r() < 0.5) insScore.run((tasks[0] as { id: number }).id, s, 0);
            } else {
              for (const t of tasks) {
                if (p.perTask && r() < 0.05) continue; // a task left empty
                insScore.run(t.id, s, Math.min(t.max, step * Math.round((t.max * Math.min(1, skill + (r() - 0.5) * 0.3)) / step)));
              }
            }
            if (p.errors && r() < 0.93) insErr.run(examId, s, int(0, 40));
          }
        });
      });
    }
  })();
}
