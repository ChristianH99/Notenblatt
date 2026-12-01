import type Database from 'better-sqlite3';
import { compareNames } from '@shared/parse/names';
import { formatQp, todayIso } from '@shared/parse/number';
import { compareSchoolYearDesc } from '@shared/schoolYear';
import { isStepQp, type StepQp } from '@shared/grading/units';
import { examTitle } from '@shared/labels';
import { isValidMark } from '@shared/grading/marks';
import { MAX_HALF_ERRORS } from '@shared/grading/errors';
import { DEFAULT_CATEGORY_TEMPLATE } from './schema';
import { captureRows, expiresAt, payloadEntries, restoreRows, type Row, type TrashPayload, type TrashTable } from './trash';
import type {
  NewResitInput,
  TrashItem,
  TrashKind,
  BackupCounts,
  RoundingDigits,
  RoundingRule,
  TotalChange,
  ErrorChange,
  CategoryTemplate,
  EntryMode,
  GradeCategory,
  MarkChange,
  OverviewData,
  Scheme,
  ClassDeletionInfo,
  ClassTreeItem,
  Course,
  CourseDeletionInfo,
  CourseTreeItem,
  Exam,
  ExamData,
  ExamPatch,
  ExamStudent,
  ExamSummary,
  NameInput,
  NewExamInput,
  ParticipationStatus,
  SchoolClass,
  ScoreChange,
  Settings,
  Student,
  StudentDeletionInfo,
  Task,
  TaskSnapshot,
} from '@shared/types';

/** An error whose message is meant for the user (German). */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

interface ClassRow {
  id: number;
  name: string;
  school_year: string;
  created_at: string;
  updated_at: string;
}
interface CourseRow {
  id: number;
  class_id: number;
  subject: string;
  grading_system: Scheme;
  rounding: RoundingRule;
  show_final: number;
  final_digits: number;
  points_weight_c: number;
  errors_weight_c: number;
  created_at: string;
  updated_at: string;
}
interface StudentRow {
  id: number;
  class_id: number;
  last_name: string;
  first_name: string;
}
/** An exam row joined with class_id and subject of its course (see EXAM_SELECT). */
interface ExamRow {
  id: number;
  course_id: number;
  class_id: number;
  kind: string;
  number: string | null;
  subject: string;
  exam_date: string;
  teacher: string | null;
  scheme: 'NP15' | 'LIN6';
  step_qp: number;
  notes: string | null;
  category_id: number | null;
  entry_mode: EntryMode;
  error_grading: number;
  per_task: number;
  rounding: RoundingRule;
  parent_exam_id: number | null;
}
interface CategoryRow {
  id: number;
  course_id: number;
  name: string;
  weight_c: number;
  default_mode: EntryMode;
  position: number;
}
interface TaskRow {
  id: number;
  exam_id: number;
  position: number;
  label: string;
  max_qp: number;
}

const toClass = (r: ClassRow): SchoolClass => ({
  id: r.id,
  name: r.name,
  schoolYear: r.school_year,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toCourse = (r: CourseRow): Course => ({
  id: r.id,
  classId: r.class_id,
  subject: r.subject,
  gradingSystem: r.grading_system,
  rounding: r.rounding,
  showFinal: r.show_final === 1,
  finalDigits: r.final_digits === 1 ? 1 : 0,
  pointsWeightC: r.points_weight_c,
  errorsWeightC: r.errors_weight_c,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toStudent = (r: StudentRow): Student => ({
  id: r.id,
  classId: r.class_id,
  lastName: r.last_name,
  firstName: r.first_name,
});
const toExam = (r: ExamRow): Exam => ({
  id: r.id,
  courseId: r.course_id,
  classId: r.class_id,
  kind: r.kind,
  number: r.number ?? '',
  subject: r.subject,
  examDate: r.exam_date,
  teacher: r.teacher ?? '',
  scheme: r.scheme,
  stepQp: (isStepQp(r.step_qp) ? r.step_qp : 2) as StepQp,
  notes: r.notes ?? '',
  categoryId: r.category_id,
  entryMode: r.entry_mode,
  errorGrading: r.error_grading === 1,
  perTask: r.per_task !== 0,
  rounding: r.rounding,
  parentExamId: r.parent_exam_id,
});
const toCategory = (r: CategoryRow): GradeCategory => ({
  id: r.id,
  courseId: r.course_id,
  name: r.name,
  weightC: r.weight_c,
  defaultMode: r.default_mode,
  position: r.position,
});

const studentName = (st: { last_name?: string; first_name?: string; lastName?: string; firstName?: string }): string => {
  const last = st.last_name ?? st.lastName ?? '';
  const first = st.first_name ?? st.firstName ?? '';
  return first ? `${last}, ${first}` : last;
};

/** Last names of the students in a recycle-bin payload (to scrub them from the clipboard). */
function namesIn(payload: string): string[] {
  const p = JSON.parse(payload) as TrashPayload;
  return (p.rows.student ?? []).map((r) => String(r.last_name));
}

/** Label of the single task of a total-only exam. */
export const TOTAL_TASK_LABEL = 'Gesamt';

/** Validates a category template from the settings JSON; falls back to the default. */
export function parseCategoryTemplate(raw: string | null | undefined): CategoryTemplate[] {
  if (!raw) return DEFAULT_CATEGORY_TEMPLATE.map((t) => ({ ...t }));
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v) || v.length === 0 || v.length > 20) throw new Error('bad');
    return v.map((x: { name?: unknown; weightC?: unknown; defaultMode?: unknown }) => {
      if (typeof x.name !== 'string' || !x.name.trim() || x.name.length > 40) throw new Error('bad');
      if (typeof x.weightC !== 'number' || !Number.isInteger(x.weightC) || x.weightC < 1 || x.weightC > 10000) throw new Error('bad');
      if (x.defaultMode !== 'points' && x.defaultMode !== 'grade') throw new Error('bad');
      return { name: x.name.trim(), weightC: x.weightC, defaultMode: x.defaultMode };
    });
  } catch {
    return DEFAULT_CATEGORY_TEMPLATE.map((t) => ({ ...t }));
  }
}
const toTask = (r: TaskRow): Task => ({
  id: r.id,
  examId: r.exam_id,
  position: r.position,
  label: r.label,
  maxQp: r.max_qp,
});

export const DEFAULT_SETTINGS: Settings = {
  teacher: '',
  school: '',
  enterDirection: 'down',
  touchMode: 'auto',
  retentionMonths: '12',
  showGradeEquivalent: false,
  lastExamId: null,
  defaultGradingSystem: 'LIN6',
  categoryTemplate: DEFAULT_CATEGORY_TEMPLATE.map((t) => ({ ...t })),
  defaultRounding: 'truncate',
  defaultExamRounding: 'truncate',
  defaultShowFinal: true,
  defaultRoundingDigits: 1,
  defaultPointsWeightC: 100,
  defaultErrorsWeightC: 100,
  trashRetention: '1y',
};

export const ROUNDING_RULES = ['half_up', 'half_favor', 'truncate'] as const;
export const TRASH_RETENTIONS = ['1d', '1w', '1m', '6m', '1y', '2y', 'forever'] as const;

/** Weight setting in hundredths (1 … 10000), else the default. */
function weightSetting(v: string | undefined, def: number): number {
  const n = Number(v);
  return v !== undefined && Number.isInteger(n) && n >= 1 && n <= 10000 ? n : def;
}

/** Columns of a new course that come from the settings template, in this order. */
const COURSE_INSERT =
  'INSERT INTO course(class_id, subject, grading_system, rounding, show_final, final_digits, points_weight_c, errors_weight_c) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
/** Exam rows with class and subject of their course; append WHERE / ORDER BY. */
const EXAM_SELECT = 'SELECT e.*, c.class_id, c.subject FROM exam e JOIN course c ON c.id = e.course_id';

export class Repo {
  constructor(readonly db: Database.Database) {}

  private tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ───────────── settings ─────────────

  getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM setting WHERE key = ?').get(key) as { value: string | null } | undefined;
    return r?.value ?? null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM setting WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO setting(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  getSettings(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM setting').all() as { key: string; value: string | null }[];
    const m = new Map(rows.map((r) => [r.key, r.value ?? '']));
    const pick = <T extends string>(k: string, allowed: readonly T[], def: T): T => {
      const v = m.get(k);
      return v !== undefined && (allowed as readonly string[]).includes(v) ? (v as T) : def;
    };
    const last = Number(m.get('lastExamId'));
    return {
      teacher: m.get('teacher') ?? '',
      school: m.get('school') ?? '',
      enterDirection: pick('enterDirection', ['down', 'right'] as const, 'down'),
      touchMode: pick('touchMode', ['auto', 'on', 'off'] as const, 'auto'),
      retentionMonths: pick('retentionMonths', ['6', '12', '24', 'off'] as const, '12'),
      showGradeEquivalent: m.get('showGradeEquivalent') === '1',
      lastExamId: Number.isInteger(last) && last > 0 ? last : null,
      defaultGradingSystem: pick('defaultGradingSystem', ['NP15', 'LIN6'] as const, 'LIN6'),
      categoryTemplate: parseCategoryTemplate(m.get('categoryTemplate')),
      defaultRounding: pick('defaultRounding', ROUNDING_RULES, 'truncate'),
      // Until it is set, new exams round like the courses did before (one rule for everything).
      defaultExamRounding: pick('defaultExamRounding', ROUNDING_RULES, pick('defaultRounding', ROUNDING_RULES, 'truncate')),
      // Before schema version 5 "no final mark" was the rounding value 'none'.
      defaultShowFinal: m.has('defaultShowFinal') ? m.get('defaultShowFinal') === '1' : m.get('defaultRounding') !== 'none',
      defaultRoundingDigits: m.get('defaultRoundingDigits') === '0' ? 0 : 1,
      defaultPointsWeightC: weightSetting(m.get('defaultPointsWeightC'), 100),
      defaultErrorsWeightC: weightSetting(m.get('defaultErrorsWeightC'), 100),
      trashRetention: pick('trashRetention', TRASH_RETENTIONS, '1y'),
    };
  }

  // ───────────── classes ─────────────

  getClass(id: number): SchoolClass {
    const r = this.db.prepare('SELECT * FROM school_class WHERE id = ?').get(id) as ClassRow | undefined;
    if (!r) throw new UserError('Die Klasse wurde nicht gefunden.');
    return toClass(r);
  }

  classTree(): ClassTreeItem[] {
    const classes = (this.db.prepare('SELECT * FROM school_class').all() as ClassRow[]).map(toClass);
    const counts = new Map(
      (this.db.prepare('SELECT class_id, COUNT(*) n FROM student GROUP BY class_id').all() as { class_id: number; n: number }[]).map(
        (r) => [r.class_id, r.n],
      ),
    );
    const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });
    const courses = (this.db.prepare('SELECT * FROM course').all() as CourseRow[]).map(toCourse).sort((a, b) => collator.compare(a.subject, b.subject) || a.id - b.id);
    const members = this.db.prepare('SELECT course_id, student_id FROM course_student').all() as { course_id: number; student_id: number }[];
    // Resits are shown on the page of their main exam, not in the lists.
    const exams = (this.db.prepare(`${EXAM_SELECT} WHERE e.parent_exam_id IS NULL ORDER BY e.exam_date DESC, e.id DESC`).all() as ExamRow[]).map(toExam);
    const categories = (this.db.prepare('SELECT * FROM grade_category ORDER BY position, id').all() as CategoryRow[]).map(toCategory);
    const courseItems = courses.map(
      (k): CourseTreeItem => ({
        ...k,
        memberIds: members.filter((m) => m.course_id === k.id).map((m) => m.student_id),
        exams: exams
          .filter((e) => e.courseId === k.id)
          .map(
            (e): ExamSummary => ({
              id: e.id,
              courseId: e.courseId,
              kind: e.kind,
              number: e.number,
              subject: e.subject,
              examDate: e.examDate,
              scheme: e.scheme,
              entryMode: e.entryMode,
              categoryId: e.categoryId,
            }),
          ),
        categories: categories.filter((c) => c.courseId === k.id),
      }),
    );
    return classes
      .sort((a, b) => compareSchoolYearDesc(a.schoolYear, b.schoolYear) || collator.compare(a.name, b.name) || a.id - b.id)
      .map((c) => ({
        ...c,
        studentCount: counts.get(c.id) ?? 0,
        courses: courseItems.filter((k) => k.classId === c.id),
      }));
  }

  createClass(name: string, schoolYear: string): number {
    const n = name.trim();
    if (!n) throw new UserError('Bitte einen Klassennamen eingeben.');
    return Number(this.db.prepare('INSERT INTO school_class(name, school_year) VALUES (?, ?)').run(n, schoolYear.trim()).lastInsertRowid);
  }

  updateClass(id: number, name: string, schoolYear: string): void {
    const n = name.trim();
    if (!n) throw new UserError('Bitte einen Klassennamen eingeben.');
    this.getClass(id);
    this.db.prepare(`UPDATE school_class SET name = ?, school_year = ?, updated_at = ${NOW_SQL} WHERE id = ?`).run(n, schoolYear.trim(), id);
  }

  /**
   * Copies the class with its students (names only) and its courses (subject, members, weighting,
   * grading system and rounding), without exams.
   */
  copyClass(id: number, name: string, schoolYear: string): number {
    return this.tx(() => {
      this.getClass(id);
      const newId = this.createClass(name, schoolYear);
      const insStudent = this.db.prepare('INSERT INTO student(class_id, last_name, first_name) VALUES (?, ?, ?)');
      const studentMap = new Map<number, number>();
      for (const st of this.db.prepare('SELECT * FROM student WHERE class_id = ? ORDER BY id').all(id) as StudentRow[]) {
        studentMap.set(st.id, Number(insStudent.run(newId, st.last_name, st.first_name).lastInsertRowid));
      }
      const insMember = this.db.prepare('INSERT INTO course_student(course_id, student_id) VALUES (?, ?)');
      for (const k of this.courses(id)) {
        const cid = Number(
          this.db
            .prepare(COURSE_INSERT)
            .run(newId, k.subject, k.gradingSystem, k.rounding, k.showFinal ? 1 : 0, k.finalDigits, k.pointsWeightC, k.errorsWeightC).lastInsertRowid,
        );
        this.db
          .prepare(
            'INSERT INTO grade_category(course_id, name, weight_c, default_mode, position) SELECT ?, name, weight_c, default_mode, position FROM grade_category WHERE course_id = ? ORDER BY position, id',
          )
          .run(cid, k.id);
        for (const sid of this.memberIds(k.id)) insMember.run(cid, studentMap.get(sid) as number);
      }
      return newId;
    });
  }

  classDeletionInfo(id: number): ClassDeletionInfo {
    const c = this.getClass(id);
    const one = (sql: string): number => (this.db.prepare(sql).get(id) as { n: number }).n;
    const ofClass = 'SELECT e.id FROM exam e JOIN course k ON k.id = e.course_id WHERE k.class_id = ?';
    return {
      name: c.name,
      students: one('SELECT COUNT(*) n FROM student WHERE class_id = ?'),
      courses: one('SELECT COUNT(*) n FROM course WHERE class_id = ?'),
      exams: one(`SELECT COUNT(*) n FROM (${ofClass})`),
      scores:
        one(`SELECT COUNT(*) n FROM score s JOIN task t ON t.id = s.task_id WHERE t.exam_id IN (${ofClass})`) +
        one(`SELECT COUNT(*) n FROM mark WHERE exam_id IN (${ofClass})`) +
        one(`SELECT COUNT(*) n FROM score_total WHERE exam_id IN (${ofClass})`) +
        one(`SELECT COUNT(*) n FROM error_count WHERE exam_id IN (${ofClass})`),
    };
  }

  /** Moves the class with its students, subjects and exams into the recycle bin. */
  deleteClass(id: number): void {
    this.tx(() => {
      const c = this.getClass(id);
      this.toTrash('class', id, c.name, c.schoolYear ? `Schuljahr ${c.schoolYear}` : '');
      this.db.prepare('DELETE FROM school_class WHERE id = ?').run(id);
    });
  }

  // ───────────── courses ─────────────

  getCourse(id: number): Course {
    const r = this.db.prepare('SELECT * FROM course WHERE id = ?').get(id) as CourseRow | undefined;
    if (!r) throw new UserError('Das Fach wurde nicht gefunden.');
    return toCourse(r);
  }

  courses(classId: number): Course[] {
    return (this.db.prepare('SELECT * FROM course WHERE class_id = ? ORDER BY id').all(classId) as CourseRow[]).map(toCourse);
  }

  memberIds(courseId: number): number[] {
    return (this.db.prepare('SELECT student_id FROM course_student WHERE course_id = ? ORDER BY student_id').all(courseId) as { student_id: number }[]).map(
      (r) => r.student_id,
    );
  }

  /** Students of the course, in name order. */
  courseStudents(courseId: number): Student[] {
    return (this.db.prepare('SELECT s.* FROM course_student m JOIN student s ON s.id = m.student_id WHERE m.course_id = ?').all(courseId) as StudentRow[])
      .map(toStudent)
      .sort(compareNames);
  }

  private checkSubject(classId: number, subject: string, exceptId: number | null): string {
    const n = subject.trim();
    if (!n) throw new UserError('Bitte ein Fach angeben.');
    const dup = this.db.prepare('SELECT id FROM course WHERE class_id = ? AND subject = ? COLLATE NOCASE AND id <> ?').get(classId, n, exceptId ?? 0);
    if (dup) throw new UserError(`Die Klasse hat bereits das Fach „${n}“.`);
    return n;
  }

  /**
   * Adds a subject to a class. All students of the class take part; categories, grading system
   * and rounding come from the template in the settings.
   */
  createCourse(classId: number, subject: string): number {
    return this.tx(() => {
      this.getClass(classId);
      const n = this.checkSubject(classId, subject, null);
      const st = this.getSettings();
      const id = Number(
        this.db
          .prepare(COURSE_INSERT)
          .run(
            classId,
            n,
            st.defaultGradingSystem,
            st.defaultRounding,
            st.defaultShowFinal ? 1 : 0,
            st.defaultRoundingDigits,
            st.defaultPointsWeightC,
            st.defaultErrorsWeightC,
          ).lastInsertRowid,
      );
      const ins = this.db.prepare('INSERT INTO grade_category(course_id, name, weight_c, default_mode, position) VALUES (?, ?, ?, ?, ?)');
      st.categoryTemplate.forEach((t, i) => ins.run(id, t.name, t.weightC, t.defaultMode, i));
      this.db.prepare('INSERT INTO course_student(course_id, student_id) SELECT ?, id FROM student WHERE class_id = ?').run(id, classId);
      return id;
    });
  }

  renameCourse(id: number, subject: string): void {
    this.tx(() => {
      const k = this.getCourse(id);
      const n = this.checkSubject(k.classId, subject, id);
      this.db.prepare(`UPDATE course SET subject = ?, updated_at = ${NOW_SQL} WHERE id = ?`).run(n, id);
    });
  }

  courseDeletionInfo(id: number): CourseDeletionInfo {
    const k = this.getCourse(id);
    const one = (sql: string): number => (this.db.prepare(sql).get(id) as { n: number }).n;
    return {
      subject: k.subject,
      className: this.getClass(k.classId).name,
      exams: one('SELECT COUNT(*) n FROM exam WHERE course_id = ?'),
      scores:
        one('SELECT COUNT(*) n FROM score s JOIN task t ON t.id = s.task_id JOIN exam e ON e.id = t.exam_id WHERE e.course_id = ?') +
        one('SELECT COUNT(*) n FROM mark m JOIN exam e ON e.id = m.exam_id WHERE e.course_id = ?') +
        one('SELECT COUNT(*) n FROM score_total s JOIN exam e ON e.id = s.exam_id WHERE e.course_id = ?') +
        one('SELECT COUNT(*) n FROM error_count x JOIN exam e ON e.id = x.exam_id WHERE e.course_id = ?'),
    };
  }

  /** Moves the course with its exams and results into the recycle bin; the students stay in the class. */
  deleteCourse(id: number): void {
    this.tx(() => {
      const k = this.getCourse(id);
      const cls = this.getClass(k.classId);
      this.toTrash('course', id, k.subject, `${cls.name} · ${cls.schoolYear}`);
      this.db.prepare('DELETE FROM course WHERE id = ?').run(id);
    });
  }

  /**
   * Adds a student of the class to the course (present in all its exams) or removes them.
   * Removing is refused while the student has results in an exam of the course.
   */
  setCourseMember(id: number, studentId: number, member: boolean): void {
    this.tx(() => {
      const k = this.getCourse(id);
      const st = this.db.prepare('SELECT * FROM student WHERE id = ?').get(studentId) as StudentRow | undefined;
      if (!st || st.class_id !== k.classId) throw new UserError('Schüler/in gehört nicht zu dieser Klasse.');
      if (member) {
        this.db.prepare('INSERT OR IGNORE INTO course_student(course_id, student_id) VALUES (?, ?)').run(id, studentId);
        this.db
          .prepare("INSERT OR IGNORE INTO participation(exam_id, student_id, status) SELECT id, ?, 'present' FROM exam WHERE course_id = ? AND parent_exam_id IS NULL")
          .run(studentId, id);
        return;
      }
      const used = this.db
        .prepare(
          `${EXAM_SELECT} WHERE e.course_id = ? AND (
             EXISTS (SELECT 1 FROM score s JOIN task t ON t.id = s.task_id WHERE t.exam_id = e.id AND s.student_id = ?)
             OR EXISTS (SELECT 1 FROM mark m WHERE m.exam_id = e.id AND m.student_id = ?)
             OR EXISTS (SELECT 1 FROM score_total x WHERE x.exam_id = e.id AND x.student_id = ?)
             OR EXISTS (SELECT 1 FROM error_count f WHERE f.exam_id = e.id AND f.student_id = ?))
           ORDER BY e.exam_date, e.id LIMIT 1`,
        )
        .get(id, studentId, studentId, studentId, studentId) as ExamRow | undefined;
      if (used) {
        throw new UserError(
          `${st.last_name}, ${st.first_name} hat in „${examTitle(toExam(used))}“ bereits Ergebnisse. Löschen Sie diese zuerst, um sie bzw. ihn aus dem Fach zu nehmen.`,
        );
      }
      this.db.prepare('DELETE FROM participation WHERE student_id = ? AND exam_id IN (SELECT id FROM exam WHERE course_id = ?)').run(studentId, id);
      this.db.prepare('DELETE FROM course_student WHERE course_id = ? AND student_id = ?').run(id, studentId);
    });
  }

  /** Subjects used before (for autocompletion). */
  subjects(): string[] {
    return (this.db.prepare('SELECT DISTINCT subject FROM course ORDER BY subject COLLATE NOCASE').all() as { subject: string }[]).map((r) => r.subject);
  }

  /**
   * Grading system, rounding, final mark and error weights of a course. Changing the system
   * switches all exams of the course (point exams are simply re-graded). It is refused while a
   * mark-only exam holds marks, because those numbers would change their meaning, and while an
   * exam uses error grading, which exists only for grades 1–6.
   */
  updateCourseGrading(
    id: number,
    patch: {
      gradingSystem?: Scheme;
      rounding?: RoundingRule;
      showFinal?: boolean;
      finalDigits?: RoundingDigits;
      pointsWeightC?: number;
      errorsWeightC?: number;
    },
  ): void {
    this.tx(() => {
      const c = this.getCourse(id);
      const system = patch.gradingSystem ?? c.gradingSystem;
      for (const w of [patch.pointsWeightC, patch.errorsWeightC]) {
        if (w !== undefined && (!Number.isInteger(w) || w < 1 || w > 10000)) throw new UserError('Die Gewichtung muss zwischen 0,01 und 100 liegen.');
      }
      if (system !== c.gradingSystem) {
        const withErrors = this.db.prepare(`${EXAM_SELECT} WHERE e.course_id = ? AND e.error_grading = 1 ORDER BY e.exam_date, e.id LIMIT 1`).get(id) as
          | ExamRow
          | undefined;
        if (withErrors && system === 'NP15') {
          throw new UserError(
            `Das Notensystem kann nicht geändert werden: „${examTitle(toExam(withErrors))}“ verwendet die Fehlerbewertung, die es nur bei Noten 1–6 gibt. Schalten Sie sie dort zuerst aus.`,
          );
        }
        const marked = this.db
          .prepare(
            `${EXAM_SELECT} WHERE e.course_id = ? AND e.entry_mode = 'grade' AND e.scheme <> ? AND EXISTS (SELECT 1 FROM mark m WHERE m.exam_id = e.id) ORDER BY e.exam_date, e.id LIMIT 1`,
          )
          .get(id, system) as ExamRow | undefined;
        if (marked) {
          throw new UserError(
            `Das Notensystem kann nicht geändert werden: In „${examTitle(toExam(marked))}“ sind bereits Noten eingetragen. Löschen Sie diese Noten zuerst.`,
          );
        }
        this.db.prepare(`UPDATE exam SET scheme = ?, updated_at = ${NOW_SQL} WHERE course_id = ?`).run(system, id);
      }
      this.db
        .prepare(
          `UPDATE course SET grading_system = ?, rounding = ?, show_final = ?, final_digits = ?, points_weight_c = ?, errors_weight_c = ?, updated_at = ${NOW_SQL} WHERE id = ?`,
        )
        .run(
          system,
          patch.rounding ?? c.rounding,
          (patch.showFinal ?? c.showFinal) ? 1 : 0,
          patch.finalDigits ?? c.finalDigits,
          patch.pointsWeightC ?? c.pointsWeightC,
          patch.errorsWeightC ?? c.errorsWeightC,
          id,
        );
    });
  }

  // ───────────── categories ─────────────

  categories(courseId: number): GradeCategory[] {
    return (this.db.prepare('SELECT * FROM grade_category WHERE course_id = ? ORDER BY position, id').all(courseId) as CategoryRow[]).map(toCategory);
  }

  private categoryRow(id: number): GradeCategory {
    const r = this.db.prepare('SELECT * FROM grade_category WHERE id = ?').get(id) as CategoryRow | undefined;
    if (!r) throw new UserError('Die Kategorie wurde nicht gefunden.');
    return toCategory(r);
  }

  private checkCategory(name: string, weightC: number): string {
    const n = name.trim();
    if (!n) throw new UserError('Bitte einen Namen für die Kategorie eingeben.');
    if (!Number.isInteger(weightC) || weightC < 1 || weightC > 10000) throw new UserError('Die Gewichtung muss zwischen 0,01 und 100 liegen.');
    return n;
  }

  addCategory(courseId: number, c: { name: string; weightC: number; defaultMode: EntryMode }): number {
    return this.tx(() => {
      this.getCourse(courseId);
      const n = this.checkCategory(c.name, c.weightC);
      const pos = (this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 p FROM grade_category WHERE course_id = ?').get(courseId) as { p: number }).p;
      return Number(
        this.db
          .prepare('INSERT INTO grade_category(course_id, name, weight_c, default_mode, position) VALUES (?, ?, ?, ?, ?)')
          .run(courseId, n, c.weightC, c.defaultMode, pos).lastInsertRowid,
      );
    });
  }

  updateCategory(id: number, patch: { name?: string; weightC?: number; defaultMode?: EntryMode }): void {
    this.tx(() => {
      const cur = this.categoryRow(id);
      const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      const next = { ...cur, ...defined };
      const n = this.checkCategory(next.name, next.weightC);
      this.db.prepare('UPDATE grade_category SET name = ?, weight_c = ?, default_mode = ? WHERE id = ?').run(n, next.weightC, next.defaultMode, id);
    });
  }

  moveCategory(id: number, position: number): void {
    this.tx(() => {
      const cur = this.categoryRow(id);
      const ids = this.categories(cur.courseId).map((c) => c.id).filter((x) => x !== id);
      ids.splice(Math.max(0, Math.min(position, ids.length)), 0, id);
      const up = this.db.prepare('UPDATE grade_category SET position = ? WHERE id = ?');
      ids.forEach((cid, i) => up.run(i, cid));
    });
  }

  deleteCategory(id: number): void {
    this.tx(() => {
      const cur = this.categoryRow(id);
      const used = (this.db.prepare('SELECT COUNT(*) n FROM exam WHERE category_id = ?').get(id) as { n: number }).n;
      if (used > 0) {
        throw new UserError(`Die Kategorie „${cur.name}“ wird von ${used === 1 ? '1 Prüfung' : `${used} Prüfungen`} verwendet. Ordnen Sie diese zuerst einer anderen Kategorie zu.`);
      }
      if (this.categories(cur.courseId).length <= 1) throw new UserError('Ein Fach braucht mindestens eine Kategorie.');
      this.db.prepare('DELETE FROM grade_category WHERE id = ?').run(id);
    });
  }

  // ───────────── students ─────────────

  listStudents(classId: number): Student[] {
    return (this.db.prepare('SELECT * FROM student WHERE class_id = ?').all(classId) as StudentRow[])
      .map(toStudent)
      .sort(compareNames);
  }

  addStudents(classId: number, names: NameInput[]): number[] {
    return this.tx(() => {
      this.getClass(classId);
      const ins = this.db.prepare('INSERT INTO student(class_id, last_name, first_name) VALUES (?, ?, ?)');
      // New students take part in every course of the class; they can be taken out per course.
      const member = this.db.prepare('INSERT INTO course_student(course_id, student_id) SELECT id, ? FROM course WHERE class_id = ?');
      const part = this.db.prepare(
        "INSERT INTO participation(exam_id, student_id, status) SELECT e.id, ?, 'present' FROM exam e JOIN course c ON c.id = e.course_id WHERE c.class_id = ? AND e.parent_exam_id IS NULL",
      );
      const ids: number[] = [];
      for (const n of names) {
        const last = n.lastName.trim();
        if (!last) throw new UserError('Bitte einen Nachnamen eingeben.');
        const id = Number(ins.run(classId, last, n.firstName.trim()).lastInsertRowid);
        member.run(id, classId);
        part.run(id, classId);
        ids.push(id);
      }
      return ids;
    });
  }

  updateStudent(id: number, lastName: string, firstName: string): void {
    const last = lastName.trim();
    if (!last) throw new UserError('Der Nachname darf nicht leer sein.');
    const r = this.db.prepare('UPDATE student SET last_name = ?, first_name = ? WHERE id = ?').run(last, firstName.trim(), id);
    if (r.changes === 0) throw new UserError('Schüler/in wurde nicht gefunden.');
  }

  studentDeletionInfo(ids: number[]): StudentDeletionInfo {
    const ph = ids.map(() => '?').join(',');
    const students = (this.db.prepare(`SELECT * FROM student WHERE id IN (${ph})`).all(...ids) as StudentRow[])
      .map(toStudent)
      .sort(compareNames)
      .map((s) => ({ id: s.id, lastName: s.lastName, firstName: s.firstName }));
    const r = this.db
      .prepare(
        `SELECT COUNT(*) n, COUNT(DISTINCT exam_id) m FROM (
           SELECT t.exam_id FROM score s JOIN task t ON t.id = s.task_id WHERE s.student_id IN (${ph})
           UNION ALL SELECT exam_id FROM mark WHERE student_id IN (${ph})
           UNION ALL SELECT exam_id FROM score_total WHERE student_id IN (${ph})
           UNION ALL SELECT exam_id FROM error_count WHERE student_id IN (${ph}))`,
      )
      .get(...ids, ...ids, ...ids, ...ids) as { n: number; m: number };
    return { students, scores: r.n, exams: r.m };
  }

  /** Moves the students (each one a separate entry, with all their results) into the recycle bin. */
  deleteStudents(ids: number[]): void {
    this.tx(() => {
      const del = this.db.prepare('DELETE FROM student WHERE id = ?');
      for (const id of ids) {
        const st = this.db.prepare('SELECT * FROM student WHERE id = ?').get(id) as StudentRow | undefined;
        if (!st) continue;
        const cls = this.getClass(st.class_id);
        this.toTrash('student', id, st.first_name ? `${st.last_name}, ${st.first_name}` : st.last_name, `${cls.name} · ${cls.schoolYear}`);
        del.run(id);
      }
    });
  }

  // ───────────── exams ─────────────

  private examRow(id: number): Exam {
    const r = this.db.prepare(`${EXAM_SELECT} WHERE e.id = ?`).get(id) as ExamRow | undefined;
    if (!r) throw new UserError('Die Prüfung wurde nicht gefunden.');
    return toExam(r);
  }

  examExists(id: number): boolean {
    return this.db.prepare('SELECT 1 FROM exam WHERE id = ?').get(id) !== undefined;
  }

  tasks(examId: number): Task[] {
    return (this.db.prepare('SELECT * FROM task WHERE exam_id = ? ORDER BY position, id').all(examId) as TaskRow[]).map(toTask);
  }

  private examStudents(examId: number): ExamStudent[] {
    const rows = this.db
      .prepare('SELECT s.*, p.status FROM participation p JOIN student s ON s.id = p.student_id WHERE p.exam_id = ?')
      .all(examId) as (StudentRow & { status: ParticipationStatus })[];
    return rows
      .map((r) => ({ ...toStudent(r), status: r.status }))
      .sort(compareNames)
      .map((s, i) => ({ ...s, nr: i + 1 }));
  }

  getExamData(examId: number): ExamData {
    const exam = this.examRow(examId);
    const resitIds =
      exam.parentExamId === null
        ? (this.db.prepare('SELECT id FROM exam WHERE parent_exam_id = ? ORDER BY exam_date, id').all(examId) as { id: number }[]).map((r) => r.id)
        : [];
    const scores = this.db
      .prepare('SELECT s.task_id taskId, s.student_id studentId, s.points_qp qp FROM score s JOIN task t ON t.id = s.task_id WHERE t.exam_id = ?')
      .all(examId) as ExamData['scores'];
    const marks = this.db.prepare('SELECT student_id studentId, value FROM mark WHERE exam_id = ?').all(examId) as ExamData['marks'];
    const totals = this.db.prepare('SELECT student_id studentId, points_qp qp FROM score_total WHERE exam_id = ?').all(examId) as ExamData['totals'];
    const errors = this.db.prepare('SELECT student_id studentId, half_errors halfErrors FROM error_count WHERE exam_id = ?').all(examId) as ExamData['errors'];
    return {
      exam,
      schoolClass: this.getClass(exam.classId),
      course: this.getCourse(exam.courseId),
      tasks: this.tasks(examId),
      students: this.examStudents(examId),
      scores,
      marks,
      totals,
      errors,
      resits: resitIds.map((id) => this.getExamData(id)),
    };
  }

  /** All data for the grade overview of one course (main exams, each with its resits). */
  overview(courseId: number): OverviewData {
    const course = this.getCourse(courseId);
    const ids = (this.db.prepare('SELECT id FROM exam WHERE course_id = ? AND parent_exam_id IS NULL').all(courseId) as { id: number }[]).map((r) => r.id);
    return {
      schoolClass: this.getClass(course.classId),
      course,
      categories: this.categories(courseId),
      students: this.courseStudents(courseId),
      exams: ids.map((id) => this.getExamData(id)),
    };
  }

  private resolveCategory(courseId: number, categoryId: number | null): number | null {
    if (categoryId === null) return this.categories(courseId)[0]?.id ?? null;
    const c = this.categoryRow(categoryId);
    if (c.courseId !== courseId) throw new UserError('Die Kategorie gehört nicht zu diesem Fach.');
    return c.id;
  }

  createExam(input: NewExamInput): number {
    return this.tx(() => {
      const scheme = this.getCourse(input.courseId).gradingSystem;
      if (!input.kind.trim()) throw new UserError('Bitte die Art der Prüfung angeben.');
      const rounding = input.rounding ?? this.getSettings().defaultExamRounding;
      const errorGrading = input.entryMode === 'points' && input.errorGrading;
      if (errorGrading && scheme !== 'LIN6') throw new UserError('Die Fehlerbewertung gibt es nur bei Noten 1–6.');
      const categoryId = this.resolveCategory(input.courseId, input.categoryId);
      let structure: { label: string; maxQp: number }[];
      if (input.entryMode === 'grade') {
        structure = [];
      } else if (input.perTask === false) {
        const max = input.totalMaxQp ?? 0;
        if (!Number.isInteger(max) || max <= 0) throw new UserError('Bitte die Höchstpunktzahl eingeben.');
        if (max % input.stepQp !== 0) throw new UserError(`Höchstpunktzahl: nur Schritte von ${formatQp(input.stepQp)} erlaubt`);
        structure = [{ label: TOTAL_TASK_LABEL, maxQp: max }];
      } else if (input.copyFromExamId !== null) {
        structure = this.tasks(input.copyFromExamId).map((t) => ({ label: t.label, maxQp: t.maxQp }));
        if (structure.length === 0) throw new UserError('Die gewählte Prüfung hat keine Aufgaben.');
        const bad = structure.find((t) => t.maxQp % input.stepQp !== 0);
        if (bad) {
          throw new UserError(`Aufgabe ${bad.label} hat ${formatQp(bad.maxQp)} Punkte und passt nicht zum Punkteschritt ${formatQp(input.stepQp)}.`);
        }
      } else {
        const n = input.taskCount;
        if (!Number.isInteger(n) || n < 1) throw new UserError('Mindestens eine Aufgabe ist erforderlich.');
        structure = Array.from({ length: n }, (_, i) => ({ label: String(i + 1), maxQp: 4 }));
      }
      const id = Number(
        this.db
          .prepare(
            'INSERT INTO exam(course_id, kind, number, exam_date, teacher, scheme, step_qp, category_id, entry_mode, error_grading, per_task, rounding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            input.courseId,
            input.kind.trim(),
            input.number.trim(),
            input.examDate,
            input.teacher.trim(),
            scheme,
            input.stepQp,
            categoryId,
            input.entryMode,
            errorGrading ? 1 : 0,
            input.entryMode === 'points' && input.perTask === false ? 0 : 1,
            rounding,
          )
          .lastInsertRowid,
      );
      const insT = this.db.prepare('INSERT INTO task(exam_id, position, label, max_qp) VALUES (?, ?, ?, ?)');
      structure.forEach((t, i) => insT.run(id, i, t.label, t.maxQp));
      this.db.prepare("INSERT INTO participation(exam_id, student_id, status) SELECT ?, student_id, 'present' FROM course_student WHERE course_id = ?").run(id, input.courseId);
      return id;
    });
  }

  updateExam(id: number, patch: ExamPatch): void {
    this.tx(() => {
      const cur = this.examRow(id);
      if (patch.kind !== undefined && !patch.kind.trim()) throw new UserError('Die Art darf nicht leer sein.');
      if (cur.parentExamId !== null && (patch.kind !== undefined || patch.number !== undefined || patch.categoryId !== undefined)) {
        throw new UserError('Art, Nummer und Kategorie eines Nachschreibtermins sind die der Prüfung. Ändern Sie sie dort.');
      }
      if (cur.parentExamId !== null && (patch.errorGrading !== undefined || patch.perTask !== undefined || patch.rounding !== undefined)) {
        throw new UserError('„Punkte je Aufgabe“, Fehlerbewertung und Rundung eines Nachschreibtermins sind die der Prüfung. Ändern Sie sie dort.');
      }
      if (patch.stepQp !== undefined && patch.stepQp > cur.stepQp) this.assertStepFits(id, patch.stepQp);
      const categoryId = patch.categoryId !== undefined ? this.resolveCategory(cur.courseId, patch.categoryId) : cur.categoryId;
      // Error grading and "points per task" hold for the exam and all its resits.
      const sheets = [id, ...(this.db.prepare('SELECT id FROM exam WHERE parent_exam_id = ?').all(id) as { id: number }[]).map((r) => r.id)];
      const inSheets = `(${sheets.join(',')})`;
      if (patch.errorGrading === true && !cur.errorGrading) {
        if (cur.entryMode !== 'points') throw new UserError('Die Fehlerbewertung gibt es nur bei Prüfungen mit Punkten.');
        if (cur.scheme !== 'LIN6') throw new UserError('Die Fehlerbewertung gibt es nur bei Noten 1–6.');
      }
      if (patch.errorGrading === false && cur.errorGrading) {
        const n = (this.db.prepare(`SELECT COUNT(*) n FROM error_count WHERE exam_id IN ${inSheets}`).get() as { n: number }).n;
        if (n > 0) throw new UserError('Es sind bereits Fehler eingetragen. Löschen Sie diese zuerst, um die Fehlerbewertung auszuschalten.');
      }
      if (patch.perTask === false && cur.perTask) {
        // Back to "total only" works while the exam (and each resit) has a single task and no directly entered sums.
        if (cur.entryMode !== 'points') throw new UserError('Nur bei Prüfungen mit Punkten möglich.');
        for (const sid of sheets) {
          if (this.tasks(sid).length !== 1) {
            throw new UserError(
              sid === id
                ? 'Nur die Gesamtpunktzahl ist nur bei genau einer Aufgabe möglich. Löschen Sie zuerst die übrigen Aufgaben.'
                : 'Nur die Gesamtpunktzahl ist nur bei genau einer Aufgabe möglich. Löschen Sie zuerst die übrigen Aufgaben im Nachschreibtermin.',
            );
          }
        }
        const n = (this.db.prepare(`SELECT COUNT(*) n FROM score_total WHERE exam_id IN ${inSheets}`).get() as { n: number }).n;
        if (n > 0) throw new UserError('Es sind Summen direkt eingetragen. Leeren Sie diese zuerst.');
      }
      if (patch.perTask === true && !cur.perTask) {
        // The hidden total becomes an ordinary first task: "Gesamt" makes no sense next to further tasks.
        this.db.prepare(`UPDATE task SET label = ? WHERE exam_id IN ${inSheets} AND label = ?`).run('1', TOTAL_TASK_LABEL);
      }
      const next = { ...cur, ...patch };
      this.db
        .prepare(
          `UPDATE exam SET kind = ?, number = ?, exam_date = ?, teacher = ?, scheme = ?, step_qp = ?, notes = ?, category_id = ?, error_grading = ?, per_task = ?, rounding = ?, updated_at = ${NOW_SQL} WHERE id = ?`,
        )
        .run(
          next.kind.trim(),
          next.number.trim(),
          next.examDate,
          next.teacher.trim(),
          next.scheme,
          next.stepQp,
          next.notes,
          categoryId,
          next.errorGrading ? 1 : 0,
          next.perTask ? 1 : 0,
          next.rounding,
          id,
        );
      // Resits share kind, number, category, error grading, "points per task" and rounding with their main exam.
      this.db
        .prepare(
          `UPDATE exam SET kind = ?, number = ?, category_id = ?, error_grading = ?, per_task = ?, rounding = ?, updated_at = ${NOW_SQL} WHERE parent_exam_id = ?`,
        )
        .run(next.kind.trim(), next.number.trim(), categoryId, next.errorGrading ? 1 : 0, next.perTask ? 1 : 0, next.rounding, id);
    });
  }

  private assertStepFits(examId: number, stepQp: StepQp): void {
    const tasks = this.tasks(examId);
    const stepTxt = formatQp(stepQp);
    for (const t of tasks) {
      if (t.maxQp % stepQp !== 0) {
        throw new UserError(`Punkteschritt ${stepTxt} nicht möglich: Aufgabe ${t.label}, max. Punkte ${formatQp(t.maxQp)}.`);
      }
    }
    const students = this.examStudents(examId);
    const scores = new Map<string, number>();
    for (const s of this.getExamData(examId).scores) scores.set(`${s.taskId}:${s.studentId}`, s.qp);
    for (const tot of this.db.prepare('SELECT student_id, points_qp FROM score_total WHERE exam_id = ?').all(examId) as { student_id: number; points_qp: number }[]) {
      if (tot.points_qp % stepQp !== 0) {
        const st = students.find((x) => x.id === tot.student_id);
        throw new UserError(`Punkteschritt ${stepTxt} nicht möglich: ${st?.lastName}, ${st?.firstName} – Summe: ${formatQp(tot.points_qp)} Punkte.`);
      }
    }
    for (const t of tasks) {
      for (const st of students) {
        const v = scores.get(`${t.id}:${st.id}`);
        if (v !== undefined && v % stepQp !== 0) {
          throw new UserError(
            `Punkteschritt ${stepTxt} nicht möglich: ${st.lastName}, ${st.firstName} – Aufgabe ${t.label}: ${formatQp(v)} Punkte.`,
          );
        }
      }
    }
  }

  duplicateExam(id: number): number {
    return this.tx(() => {
      const e = this.examRow(id);
      if (e.parentExamId !== null) throw new UserError('Ein Nachschreibtermin kann nicht dupliziert werden.');
      return this.createExam({
        courseId: e.courseId,
        kind: e.kind,
        number: e.number,
        examDate: todayIso(),
        teacher: e.teacher,
        stepQp: e.stepQp,
        taskCount: 0,
        copyFromExamId: e.entryMode === 'points' && e.perTask ? id : null,
        perTask: e.perTask,
        totalMaxQp: e.perTask ? undefined : this.totalMax(id),
        categoryId: e.categoryId,
        entryMode: e.entryMode,
        errorGrading: e.errorGrading,
        rounding: e.rounding,
      });
    });
  }

  /** Moves the exam (with its resits) into the recycle bin. */
  deleteExam(id: number): void {
    this.tx(() => {
      const e = this.examRow(id);
      const cls = this.getClass(e.classId);
      this.toTrash('exam', id, examTitle(e), `${cls.name} · ${e.subject}`);
      this.db.prepare('DELETE FROM exam WHERE id = ?').run(id);
    });
  }

  allExams(): { id: number; title: string; className: string; subject: string; schoolYear: string; stepQp: StepQp; taskCount: number }[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, k.class_id, k.subject, c.name class_name, c.school_year, (SELECT COUNT(*) FROM task t WHERE t.exam_id = e.id) task_count
         FROM exam e JOIN course k ON k.id = e.course_id JOIN school_class c ON c.id = k.class_id
         WHERE e.entry_mode = 'points' ORDER BY e.exam_date DESC, e.id DESC`,
      )
      .all() as (ExamRow & { class_name: string; school_year: string; task_count: number })[];
    return rows.map((r) => {
      const e = toExam(r);
      return { id: e.id, title: examTitle(e), className: r.class_name, subject: e.subject, schoolYear: r.school_year, stepQp: e.stepQp, taskCount: r.task_count };
    });
  }

  // ───────────── tasks ─────────────

  private taskRow(id: number): Task {
    const r = this.db.prepare('SELECT * FROM task WHERE id = ?').get(id) as TaskRow | undefined;
    if (!r) throw new UserError('Die Aufgabe wurde nicht gefunden.');
    return toTask(r);
  }

  private renumber(examId: number, ordered: number[]): void {
    const up = this.db.prepare('UPDATE task SET position = ? WHERE id = ?');
    ordered.forEach((tid, i) => up.run(i, tid));
    this.touchExam(examId);
  }

  private touchExam(examId: number): void {
    this.db.prepare(`UPDATE exam SET updated_at = ${NOW_SQL} WHERE id = ?`).run(examId);
  }

  /** Inserts a task at `position` (0-based); returns its id. */
  addTask(examId: number, position: number, label?: string, maxQp?: number): number {
    return this.tx(() => {
      const exam = this.examRow(examId);
      if (!exam.perTask) throw new UserError('Bei dieser Prüfung wird nur die Gesamtpunktzahl eingetragen. Schalten Sie „Punkte je Aufgabe“ ein, um Aufgaben anzulegen.');
      const ids = this.tasks(examId).map((t) => t.id);
      const pos = Math.max(0, Math.min(position, ids.length));
      const max = maxQp ?? Math.max(4, exam.stepQp);
      if (max <= 0 || max % exam.stepQp !== 0) throw new UserError(`Nur Schritte von ${formatQp(exam.stepQp)} erlaubt`);
      const id = Number(
        this.db.prepare('INSERT INTO task(exam_id, position, label, max_qp) VALUES (?, ?, ?, ?)').run(examId, pos, label ?? String(ids.length + 1), max)
          .lastInsertRowid,
      );
      ids.splice(pos, 0, id);
      this.renumber(examId, ids);
      return id;
    });
  }

  updateTask(id: number, patch: { label?: string; maxQp?: number }): number {
    return this.tx(() => {
      const t = this.taskRow(id);
      const exam = this.examRow(t.examId);
      if (patch.label !== undefined) {
        const l = patch.label.trim();
        if (!l) throw new UserError('Die Aufgabenbezeichnung darf nicht leer sein.');
        this.db.prepare('UPDATE task SET label = ? WHERE id = ?').run(l, id);
      }
      if (patch.maxQp !== undefined) {
        const m = patch.maxQp;
        if (m <= 0) throw new UserError('Die Höchstpunktzahl muss größer als 0 sein');
        if (m % exam.stepQp !== 0) throw new UserError(`Nur Schritte von ${formatQp(exam.stepQp)} erlaubt`);
        const over = this.db
          .prepare('SELECT s.points_qp qp, st.last_name l, st.first_name f FROM score s JOIN student st ON st.id = s.student_id WHERE s.task_id = ? AND s.points_qp > ? ORDER BY s.points_qp DESC LIMIT 1')
          .get(id, m) as { qp: number; l: string; f: string } | undefined;
        if (over) {
          throw new UserError(`Aufgabe ${t.label}: ${over.l}, ${over.f} hat bereits ${formatQp(over.qp)} Punkte – höchstens ${formatQp(m)} nicht möglich.`);
        }
        this.assertTotalsFit(t.examId, this.totalMax(t.examId) - t.maxQp + m);
        this.db.prepare('UPDATE task SET max_qp = ? WHERE id = ?').run(m, id);
      }
      this.touchExam(t.examId);
      return t.examId;
    });
  }

  moveTask(id: number, position: number): number {
    return this.tx(() => {
      const t = this.taskRow(id);
      const ids = this.tasks(t.examId).map((x) => x.id).filter((x) => x !== id);
      ids.splice(Math.max(0, Math.min(position, ids.length)), 0, id);
      this.renumber(t.examId, ids);
      return t.examId;
    });
  }

  taskSnapshot(id: number): TaskSnapshot {
    const t = this.taskRow(id);
    const scores = this.db.prepare('SELECT student_id studentId, points_qp qp FROM score WHERE task_id = ?').all(id) as TaskSnapshot['scores'];
    return { examId: t.examId, position: t.position, label: t.label, maxQp: t.maxQp, scores };
  }

  deleteTask(id: number): number {
    return this.tx(() => {
      const t = this.taskRow(id);
      const ids = this.tasks(t.examId).map((x) => x.id);
      if (ids.length <= 1) throw new UserError('Eine Prüfung braucht mindestens eine Aufgabe.');
      this.assertTotalsFit(t.examId, this.totalMax(t.examId) - t.maxQp);
      this.db.prepare('DELETE FROM task WHERE id = ?').run(id);
      this.renumber(t.examId, ids.filter((x) => x !== id));
      return t.examId;
    });
  }

  /** Re-creates a deleted task (undo). Scores of students no longer in the exam are skipped. */
  restoreTask(s: TaskSnapshot): number {
    return this.tx(() => {
      const id = this.addTask(s.examId, s.position, s.label, s.maxQp);
      const ins = this.db.prepare(
        'INSERT INTO score(task_id, student_id, points_qp) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM participation WHERE exam_id = ? AND student_id = ?)',
      );
      for (const sc of s.scores) ins.run(id, sc.studentId, sc.qp, s.examId, sc.studentId);
      return id;
    });
  }

  // ───────────── scores & participation ─────────────

  setScores(examId: number, changes: ScoreChange[]): void {
    this.tx(() => {
      const exam = this.examRow(examId);
      this.assertNotMoved(examId, changes.map((c) => c.studentId));
      const tasks = new Map(this.tasks(examId).map((t) => [t.id, t]));
      const status = new Map(
        (this.db.prepare('SELECT student_id, status FROM participation WHERE exam_id = ?').all(examId) as { student_id: number; status: ParticipationStatus }[]).map(
          (r) => [r.student_id, r.status],
        ),
      );
      const up = this.db.prepare(
        'INSERT INTO score(task_id, student_id, points_qp) VALUES (?, ?, ?) ON CONFLICT(task_id, student_id) DO UPDATE SET points_qp = excluded.points_qp',
      );
      const del = this.db.prepare('DELETE FROM score WHERE task_id = ? AND student_id = ?');
      const overridden = new Set(
        (this.db.prepare('SELECT student_id FROM score_total WHERE exam_id = ?').all(examId) as { student_id: number }[]).map((r) => r.student_id),
      );
      for (const c of changes) {
        if (overridden.has(c.studentId)) {
          throw new UserError('Für diese Schülerin bzw. diesen Schüler ist die Summe direkt eingetragen. Leeren Sie zuerst die Summe.');
        }
        const t = tasks.get(c.taskId);
        if (!t) throw new UserError('Die Aufgabe gehört nicht zu dieser Prüfung.');
        const st = status.get(c.studentId);
        if (st === undefined) throw new UserError('Schüler/in gehört nicht zu dieser Prüfung.');
        if (st === 'absent') throw new UserError('Für fehlende Schüler/innen können keine Punkte eingetragen werden.');
        if (c.qp === null) {
          del.run(c.taskId, c.studentId);
          continue;
        }
        if (c.qp < 0) throw new UserError('Negative Werte sind nicht erlaubt');
        if (c.qp > t.maxQp) throw new UserError(`Aufgabe ${t.label}: höchstens ${formatQp(t.maxQp)} Punkte`);
        if (c.qp % exam.stepQp !== 0) throw new UserError(`Nur Schritte von ${formatQp(exam.stepQp)} erlaubt`);
        up.run(c.taskId, c.studentId, c.qp);
      }
      this.touchExam(examId);
    });
  }

  private totalMax(examId: number): number {
    return (this.db.prepare('SELECT COALESCE(SUM(max_qp), 0) m FROM task WHERE exam_id = ?').get(examId) as { m: number }).m;
  }

  /** Refuses a structure change that would put a directly entered sum above the total max. */
  private assertTotalsFit(examId: number, newMax: number): void {
    const over = this.db
      .prepare(
        'SELECT t.points_qp qp, s.last_name l, s.first_name f FROM score_total t JOIN student s ON s.id = t.student_id WHERE t.exam_id = ? AND t.points_qp > ? ORDER BY t.points_qp DESC LIMIT 1',
      )
      .get(examId, newMax) as { qp: number; l: string; f: string } | undefined;
    if (over) {
      throw new UserError(`${over.l}, ${over.f} hat als Summe ${formatQp(over.qp)} Punkte eingetragen – höchstens ${formatQp(newMax)} wären dann möglich.`);
    }
  }

  /** Directly entered sums (points exams). The task entries of these students are kept but ignored. */
  setTotals(examId: number, changes: TotalChange[]): void {
    this.tx(() => {
      const exam = this.examRow(examId);
      this.assertNotMoved(examId, changes.map((c) => c.studentId));
      if (exam.entryMode !== 'points') throw new UserError('Diese Prüfung wird nur mit Noten bewertet.');
      const max = this.totalMax(examId);
      const status = new Map(
        (this.db.prepare('SELECT student_id, status FROM participation WHERE exam_id = ?').all(examId) as { student_id: number; status: ParticipationStatus }[]).map(
          (r) => [r.student_id, r.status],
        ),
      );
      const up = this.db.prepare(
        'INSERT INTO score_total(exam_id, student_id, points_qp) VALUES (?, ?, ?) ON CONFLICT(exam_id, student_id) DO UPDATE SET points_qp = excluded.points_qp',
      );
      const del = this.db.prepare('DELETE FROM score_total WHERE exam_id = ? AND student_id = ?');
      for (const c of changes) {
        const st = status.get(c.studentId);
        if (st === undefined) throw new UserError('Schüler/in gehört nicht zu dieser Prüfung.');
        if (st === 'absent') throw new UserError('Für fehlende Schüler/innen können keine Punkte eingetragen werden.');
        if (c.qp === null) {
          del.run(examId, c.studentId);
          continue;
        }
        if (c.qp > max) throw new UserError(`Summe: höchstens ${formatQp(max)} Punkte`);
        if (c.qp % exam.stepQp !== 0) throw new UserError(`Nur Schritte von ${formatQp(exam.stepQp)} erlaubt`);
        up.run(examId, c.studentId, c.qp);
      }
      this.touchExam(examId);
    });
  }

  /** Error counts (exams with error grading), in half errors. */
  setErrors(examId: number, changes: ErrorChange[]): void {
    this.tx(() => {
      const exam = this.examRow(examId);
      this.assertNotMoved(examId, changes.map((c) => c.studentId));
      if (!exam.errorGrading) throw new UserError('Diese Prüfung wird ohne Fehlerbewertung bewertet.');
      const status = new Map(
        (this.db.prepare('SELECT student_id, status FROM participation WHERE exam_id = ?').all(examId) as { student_id: number; status: ParticipationStatus }[]).map(
          (r) => [r.student_id, r.status],
        ),
      );
      const up = this.db.prepare(
        'INSERT INTO error_count(exam_id, student_id, half_errors) VALUES (?, ?, ?) ON CONFLICT(exam_id, student_id) DO UPDATE SET half_errors = excluded.half_errors',
      );
      const del = this.db.prepare('DELETE FROM error_count WHERE exam_id = ? AND student_id = ?');
      for (const c of changes) {
        const st = status.get(c.studentId);
        if (st === undefined) throw new UserError('Schüler/in gehört nicht zu dieser Prüfung.');
        if (st === 'absent') throw new UserError('Für fehlende Schüler/innen können keine Fehler eingetragen werden.');
        if (c.halfErrors === null) {
          del.run(examId, c.studentId);
          continue;
        }
        if (!Number.isInteger(c.halfErrors) || c.halfErrors < 0 || c.halfErrors > MAX_HALF_ERRORS) throw new UserError('Fehler: ganze oder halbe Zahl von 0 bis 999,5');
        up.run(examId, c.studentId, c.halfErrors);
      }
      this.touchExam(examId);
    });
  }

  /** Directly entered marks (mark-only exams). */
  setMarks(examId: number, changes: MarkChange[]): void {
    this.tx(() => {
      const exam = this.examRow(examId);
      this.assertNotMoved(examId, changes.map((c) => c.studentId));
      if (exam.entryMode !== 'grade') throw new UserError('Diese Prüfung wird mit Punkten bewertet.');
      const status = new Map(
        (this.db.prepare('SELECT student_id, status FROM participation WHERE exam_id = ?').all(examId) as { student_id: number; status: ParticipationStatus }[]).map(
          (r) => [r.student_id, r.status],
        ),
      );
      const up = this.db.prepare('INSERT INTO mark(exam_id, student_id, value) VALUES (?, ?, ?) ON CONFLICT(exam_id, student_id) DO UPDATE SET value = excluded.value');
      const del = this.db.prepare('DELETE FROM mark WHERE exam_id = ? AND student_id = ?');
      for (const c of changes) {
        const st = status.get(c.studentId);
        if (st === undefined) throw new UserError('Schüler/in gehört nicht zu dieser Prüfung.');
        if (st === 'absent') throw new UserError('Für fehlende Schüler/innen können keine Noten eingetragen werden.');
        if (c.value === null) {
          del.run(examId, c.studentId);
          continue;
        }
        if (!isValidMark(exam.scheme, c.value)) {
          throw new UserError(exam.scheme === 'NP15' ? 'Bitte Notenpunkte von 0 bis 15 eingeben' : 'Bitte eine Note von 1,0 bis 6,0 eingeben');
        }
        up.run(examId, c.studentId, c.value);
      }
      this.touchExam(examId);
    });
  }

  setParticipation(examId: number, studentId: number, status: ParticipationStatus): void {
    this.tx(() => {
      this.assertNotMoved(examId, [studentId]);
      const r = this.db.prepare('UPDATE participation SET status = ? WHERE exam_id = ? AND student_id = ?').run(status, examId, studentId);
      if (r.changes === 0) throw new UserError('Schüler/in gehört nicht zu dieser Prüfung.');
    });
  }

  // ───────────── resits ─────────────

  /** Students of a main exam who write one of its resits instead. */
  movedStudentIds(examId: number): Set<number> {
    return new Set(
      (this.db.prepare('SELECT p.student_id FROM participation p JOIN exam e ON e.id = p.exam_id WHERE e.parent_exam_id = ?').all(examId) as { student_id: number }[]).map(
        (r) => r.student_id,
      ),
    );
  }

  private assertNotMoved(examId: number, studentIds: number[]): void {
    const moved = this.movedStudentIds(examId);
    if (moved.size === 0) return;
    const id = studentIds.find((x) => moved.has(x));
    if (id === undefined) return;
    const st = this.db.prepare('SELECT * FROM student WHERE id = ?').get(id) as StudentRow;
    throw new UserError(`${studentName(st)} schreibt den Nachschreibtermin. Tragen Sie die Ergebnisse dort ein.`);
  }

  /** The student has points, a sum, errors or a mark in the exam. */
  private hasResults(examId: number, studentId: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 WHERE EXISTS (SELECT 1 FROM score s JOIN task t ON t.id = s.task_id WHERE t.exam_id = @e AND s.student_id = @s)
             OR EXISTS (SELECT 1 FROM mark WHERE exam_id = @e AND student_id = @s)
             OR EXISTS (SELECT 1 FROM score_total WHERE exam_id = @e AND student_id = @s)
             OR EXISTS (SELECT 1 FROM error_count WHERE exam_id = @e AND student_id = @s)`,
        )
        .get({ e: examId, s: studentId }) !== undefined
    );
  }

  /**
   * Adds a resit to a main exam: own date, teacher, point step, structure, error grading and
   * rounding; kind, number, category, entry mode and grading system are the main exam's.
   * The given students are moved into it.
   */
  createResit(input: NewResitInput): number {
    return this.tx(() => {
      const main = this.examRow(input.parentExamId);
      if (main.parentExamId !== null) throw new UserError('Ein Nachschreibtermin kann keinen eigenen Nachschreibtermin haben.');
      const scheme = this.getCourse(main.courseId).gradingSystem;
      // Error grading, "points per task" and rounding are the main exam's; tasks, maxima and point step are the resit's own.
      const { errorGrading, perTask, rounding } = main;
      let structure: { label: string; maxQp: number }[] = [];
      if (main.entryMode === 'points') {
        if (!perTask) {
          const max = input.totalMaxQp ?? this.totalMax(main.id);
          if (!Number.isInteger(max) || max <= 0) throw new UserError('Bitte die Höchstpunktzahl eingeben.');
          if (max % input.stepQp !== 0) throw new UserError(`Höchstpunktzahl: nur Schritte von ${formatQp(input.stepQp)} erlaubt`);
          structure = [{ label: TOTAL_TASK_LABEL, maxQp: max }];
        } else if (input.structure === 'copy') {
          structure = this.tasks(main.id).map((t) => ({ label: t.label, maxQp: t.maxQp }));
          const bad = structure.find((t) => t.maxQp % input.stepQp !== 0);
          if (bad) throw new UserError(`Aufgabe ${bad.label} hat ${formatQp(bad.maxQp)} Punkte und passt nicht zum Punkteschritt ${formatQp(input.stepQp)}.`);
        } else {
          const n = input.taskCount;
          if (!Number.isInteger(n) || n < 1) throw new UserError('Mindestens eine Aufgabe ist erforderlich.');
          structure = Array.from({ length: n }, (_, i) => ({ label: String(i + 1), maxQp: Math.max(4, input.stepQp) }));
        }
      }
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO exam(course_id, kind, number, exam_date, teacher, scheme, step_qp, category_id, entry_mode, error_grading, per_task, rounding, parent_exam_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            main.courseId,
            main.kind,
            main.number,
            input.examDate,
            input.teacher.trim(),
            scheme,
            input.stepQp,
            main.categoryId,
            main.entryMode,
            errorGrading ? 1 : 0,
            perTask ? 1 : 0,
            rounding,
            main.id,
          ).lastInsertRowid,
      );
      const insT = this.db.prepare('INSERT INTO task(exam_id, position, label, max_qp) VALUES (?, ?, ?, ?)');
      structure.forEach((t, i) => insT.run(id, i, t.label, t.maxQp));
      this.moveToResit(id, input.studentIds);
      return id;
    });
  }

  /** Moves students of the main exam into its resit. Refused while they have results in the main exam. */
  moveToResit(resitId: number, studentIds: number[]): void {
    this.tx(() => {
      const resit = this.examRow(resitId);
      if (resit.parentExamId === null) throw new UserError('Das ist kein Nachschreibtermin.');
      const mainId = resit.parentExamId;
      const inMain = new Set((this.db.prepare('SELECT student_id FROM participation WHERE exam_id = ?').all(mainId) as { student_id: number }[]).map((r) => r.student_id));
      const moved = this.movedStudentIds(mainId);
      const ins = this.db.prepare("INSERT OR IGNORE INTO participation(exam_id, student_id, status) VALUES (?, ?, 'present')");
      for (const sid of studentIds) {
        const st = this.db.prepare('SELECT * FROM student WHERE id = ?').get(sid) as StudentRow | undefined;
        if (!st || !inMain.has(sid)) throw new UserError('Schüler/in gehört nicht zu dieser Prüfung.');
        if (moved.has(sid)) {
          if (this.db.prepare('SELECT 1 FROM participation WHERE exam_id = ? AND student_id = ?').get(resitId, sid)) continue;
          throw new UserError(`${studentName(st)} ist bereits einem anderen Nachschreibtermin zugeordnet.`);
        }
        if (this.hasResults(mainId, sid)) {
          throw new UserError(`${studentName(st)} hat in der Prüfung bereits Ergebnisse. Löschen Sie diese zuerst, um sie bzw. ihn zum Nachschreibtermin zu verschieben.`);
        }
        ins.run(resitId, sid);
      }
      this.touchExam(resitId);
    });
  }

  /** Moves students back from a resit into the main exam. Refused while they have results in the resit. */
  moveBackFromResit(resitId: number, studentIds: number[]): void {
    this.tx(() => {
      const resit = this.examRow(resitId);
      if (resit.parentExamId === null) throw new UserError('Das ist kein Nachschreibtermin.');
      const del = this.db.prepare('DELETE FROM participation WHERE exam_id = ? AND student_id = ?');
      for (const sid of studentIds) {
        const st = this.db.prepare('SELECT * FROM student WHERE id = ?').get(sid) as StudentRow | undefined;
        if (!st) throw new UserError('Schüler/in wurde nicht gefunden.');
        if (this.hasResults(resitId, sid)) {
          throw new UserError(`${studentName(st)} hat im Nachschreibtermin bereits Ergebnisse. Löschen Sie diese zuerst, um sie bzw. ihn zurückzuschieben.`);
        }
        del.run(resitId, sid);
      }
      this.touchExam(resitId);
    });
  }

  // ───────────── recycle bin ─────────────

  private toTrash(kind: TrashKind, id: number, title: string, context: string): void {
    const payload = captureRows(this.db, kind, id);
    this.db.prepare('INSERT INTO trash(kind, title, context, payload) VALUES (?, ?, ?, ?)').run(kind, title, context, JSON.stringify(payload));
  }

  private trashRows(): { id: number; kind: TrashKind; title: string; context: string; deleted_at: string; payload: string }[] {
    return this.db.prepare('SELECT * FROM trash ORDER BY deleted_at DESC, id DESC').all() as {
      id: number;
      kind: TrashKind;
      title: string;
      context: string;
      deleted_at: string;
      payload: string;
    }[];
  }

  trashItems(): TrashItem[] {
    const retention = this.getSettings().trashRetention;
    return this.trashRows().map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.title,
      context: r.context,
      deletedAt: r.deleted_at,
      expiresAt: expiresAt(retention, new Date(r.deleted_at))?.toISOString() ?? null,
      entries: payloadEntries(JSON.parse(r.payload) as TrashPayload),
    }));
  }

  trashCount(): number {
    return (this.db.prepare('SELECT COUNT(*) n FROM trash').get() as { n: number }).n;
  }

  /**
   * Restores an item of the recycle bin. Refused (with the reason) when the class, subject or
   * exam it belongs to is not there; then nothing changes.
   */
  restoreTrash(id: number): { kind: TrashKind; id: number; classId: number | null; courseId: number | null } {
    return this.tx(() => {
      const row = this.trashRows().find((r) => r.id === id);
      if (!row) throw new UserError('Der Eintrag ist nicht mehr im Papierkorb.');
      const payload = JSON.parse(row.payload) as TrashPayload;
      const r = restoreRows(this.db, payload, (course: Row) => {
        // The class may have got a subject of the same name meanwhile.
        let name = course.subject as string;
        for (let i = 1; this.db.prepare('SELECT 1 FROM course WHERE class_id = ? AND subject = ? COLLATE NOCASE').get(course.class_id, name); i++) {
          name = `${course.subject as string} (wiederhergestellt${i > 1 ? ` ${i}` : ''})`;
        }
        course.subject = name;
      });
      if ('missingParent' in r) throw new UserError(this.missingParentText(row.title, r.missingParent.table, r.missingParent.id));
      this.handOver(id, r.skipped);
      const newId = r.rootId;
      let classId: number | null = null;
      let courseId: number | null = null;
      if (payload.kind === 'class') classId = newId;
      if (payload.kind === 'course') {
        courseId = newId;
        classId = this.getCourse(newId).classId;
      }
      if (payload.kind === 'student') {
        const st = this.db.prepare('SELECT * FROM student WHERE id = ?').get(newId) as StudentRow;
        classId = st.class_id;
        // Exams added to the student's subjects meanwhile: the student takes part, as a member does.
        this.db
          .prepare(
            "INSERT OR IGNORE INTO participation(exam_id, student_id, status) SELECT e.id, m.student_id, 'present' FROM course_student m JOIN exam e ON e.course_id = m.course_id WHERE m.student_id = ? AND e.parent_exam_id IS NULL",
          )
          .run(newId);
      }
      if (payload.kind === 'exam') {
        const e = this.examRow(newId);
        courseId = e.courseId;
        classId = e.classId;
        if (e.categoryId === null && e.parentExamId === null) {
          this.db.prepare('UPDATE exam SET category_id = ? WHERE id = ?').run(this.categories(e.courseId)[0]?.id ?? null, newId);
        }
        if (e.parentExamId === null) {
          // Students who joined the subject meanwhile take part, as in any exam of the subject.
          this.db
            .prepare("INSERT OR IGNORE INTO participation(exam_id, student_id, status) SELECT ?, student_id, 'present' FROM course_student WHERE course_id = ?")
            .run(newId, e.courseId);
        } else {
          // A resit restored on its own: its students must not have results in the main exam meanwhile.
          for (const st of this.examStudents(newId)) {
            if (this.hasResults(e.parentExamId, st.id)) {
              throw new UserError(
                `Der Nachschreibtermin kann nicht wiederhergestellt werden: ${studentName(st)} hat inzwischen Ergebnisse in der Prüfung. Löschen Sie diese zuerst.`,
              );
            }
          }
          const others = this.db
            .prepare('SELECT p.student_id FROM participation p JOIN exam e ON e.id = p.exam_id WHERE e.parent_exam_id = ? AND e.id <> ? AND p.student_id IN (SELECT student_id FROM participation WHERE exam_id = ?)')
            .get(e.parentExamId, newId, newId);
          if (others) throw new UserError('Der Nachschreibtermin kann nicht wiederhergestellt werden: Eine Schülerin bzw. ein Schüler ist inzwischen einem anderen Nachschreibtermin zugeordnet.');
        }
      }
      this.db.prepare('DELETE FROM trash WHERE id = ?').run(id);
      return { kind: payload.kind, id: newId, classId, courseId };
    });
  }

  /**
   * Rows that could not be restored because a row they reference is itself in the bin go into
   * that bin entry; they come back when it is restored. Rows whose reference is gone for good
   * are dropped (as the delete of that reference would have done).
   */
  private handOver(exceptId: number, skipped: { table: TrashTable; row: Row; missing: { table: TrashTable; id: number } }[]): void {
    if (skipped.length === 0) return;
    const items = this.trashRows()
      .filter((r) => r.id !== exceptId)
      .map((r) => ({ id: r.id, p: JSON.parse(r.payload) as TrashPayload, changed: false }));
    for (const s of skipped) {
      const target = items.find((it) => (it.p.rows[s.missing.table] ?? []).some((x) => x.id === s.missing.id));
      if (!target) continue;
      (target.p.rows[s.table] ??= []).push(s.row);
      target.changed = true;
    }
    const up = this.db.prepare('UPDATE trash SET payload = ? WHERE id = ?');
    for (const it of items) if (it.changed) up.run(JSON.stringify(it.p), it.id);
  }

  private missingParentText(title: string, table: string, id: number): string {
    const what = table === 'school_class' ? 'die Klasse' : table === 'course' ? 'das Fach' : table === 'exam' ? 'die Prüfung' : 'den Eintrag';
    for (const r of this.trashRows()) {
      const p = JSON.parse(r.payload) as TrashPayload;
      if ((p.rows[table as keyof TrashPayload['rows']] ?? []).some((x) => x.id === id)) {
        return `„${title}“ kann erst wiederhergestellt werden, wenn ${what} „${r.title}“ aus dem Papierkorb wiederhergestellt ist.`;
      }
    }
    return `„${title}“ kann nicht wiederhergestellt werden, weil ${what}, zu der bzw. dem es gehörte, endgültig gelöscht ist.`;
  }

  /** Erases one item for good (the caller runs secureCleanup). Returns the last names it contained. */
  eraseTrash(id: number): string[] {
    return this.tx(() => {
      const row = this.db.prepare('SELECT payload FROM trash WHERE id = ?').get(id) as { payload: string } | undefined;
      if (!row) throw new UserError('Der Eintrag ist nicht mehr im Papierkorb.');
      this.db.prepare('DELETE FROM trash WHERE id = ?').run(id);
      return namesIn(row.payload);
    });
  }

  /** Erases every item (the caller runs secureCleanup). Returns the last names they contained. */
  emptyTrash(): string[] {
    return this.tx(() => {
      const names = this.trashRows().flatMap((r) => namesIn(r.payload));
      this.db.prepare('DELETE FROM trash').run();
      return names;
    });
  }

  /** Erases the items whose retention period has ended. Returns how many were erased. */
  purgeTrash(now = new Date()): number {
    return this.tx(() => {
      const retention = this.getSettings().trashRetention;
      const del = this.db.prepare('DELETE FROM trash WHERE id = ?');
      let n = 0;
      for (const r of this.trashRows()) {
        const end = expiresAt(retention, new Date(r.deleted_at));
        if (end !== null && end.getTime() <= now.getTime()) {
          del.run(r.id);
          n++;
        }
      }
      return n;
    });
  }

  // ───────────── maintenance ─────────────

  counts(): BackupCounts {
    const n = (t: string): number => (this.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
    return { classes: n('school_class'), students: n('student'), exams: n('exam') };
  }

  isEmpty(): boolean {
    const c = this.counts();
    return c.classes === 0;
  }

  /** Physical erasure after deletes: checkpoint, VACUUM, checkpoint (truncate WAL). */
  secureCleanup(vacuum = true): void {
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    if (vacuum) {
      this.db.exec('VACUUM');
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    }
  }
}
