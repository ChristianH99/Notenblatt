/**
 * Everything the program computes from a database, in a stable JSON shape: per exam the stored
 * settings, tasks and entries, every row result and the statistics; per course the grading rules
 * and the complete Notenübersicht (cells, averages per category, overall average, final mark).
 * Only uses functions that exist unchanged since schema version 6, so a snapshot taken by an
 * older program version can be compared with one taken after the migration.
 */
import type { Repo } from '../../src/main/db/repo';
import { buildExamModel } from '@shared/examModel';
import { buildOverview } from '@shared/overview';

export function snapshotResults(repo: Repo): unknown {
  return repo.classTree().map((c) => ({
    class: { id: c.id, name: c.name, schoolYear: c.schoolYear, students: c.studentCount },
    courses: c.courses.map((k) => {
      const d = repo.overview(k.id);
      const o = buildOverview(d);
      return {
        id: k.id,
        subject: k.subject,
        gradingSystem: k.gradingSystem,
        rounding: k.rounding,
        showFinal: k.showFinal,
        finalDigits: k.finalDigits,
        weights: [k.pointsWeightC, k.errorsWeightC],
        members: [...k.memberIds].sort((a, b) => a - b),
        categories: d.categories.map((x) => [x.id, x.name, x.weightC, x.defaultMode, x.position]),
        exams: [...d.exams]
          .sort((a, b) => a.exam.id - b.exam.id)
          .map((ed) => {
            const m = buildExamModel(ed);
            const e = ed.exam;
            const st = m.stats;
            return {
              id: e.id,
              meta: [e.kind, e.number, e.examDate, e.teacher, e.scheme, e.stepQp, e.notes, e.categoryId, e.entryMode, e.errorGrading, e.perTask],
              tasks: ed.tasks.map((t) => [t.id, t.position, t.label, t.maxQp]),
              rows: ed.students.map((s, i) => {
                const rr = st.rows[i];
                return [
                  s.id,
                  s.status,
                  m.values[i] ?? [],
                  m.marks[i] ?? null,
                  m.totals[i] ?? null,
                  m.errors[i] ?? null,
                  rr?.participant ?? null,
                  rr?.sumQp ?? null,
                  rr?.np ?? null,
                  rr?.grade10 ?? null,
                  rr?.pointsGrade10 ?? null,
                  rr?.errorsGrade10 ?? null,
                ];
              }),
              stats: {
                maxQp: st.maxQp,
                participants: st.participants,
                listed: st.listed,
                absent: st.absent,
                taskAvgTenths: st.taskAvgTenths,
                taskSharePct: st.taskSharePct,
                sumAvgTenths: st.sumAvgTenths,
                gradeAvgHundredths: st.gradeAvgHundredths,
                pointsGradeAvgHundredths: st.pointsGradeAvgHundredths,
                errorsGradeAvgHundredths: st.errorsGradeAvgHundredths,
                counts: st.counts,
                groupPctTenths: st.groupPctTenths,
                lowPctTenths: st.lowPctTenths,
              },
            };
          }),
        overview: {
          columns: o.columns.map((col) => [col.exam.id, col.category?.id ?? null, col.included, col.reason, col.avgHundredths]),
          rows: o.rows.map((row) => [
            row.student.id,
            row.cells.map((cell) => [cell.value, cell.text, cell.absent]),
            [...row.avg.perCategory.entries()].sort((a, b) => a[0] - b[0]).map(([id, v]) => [id, v.avgHundredths]),
            row.avg.overallHundredths,
            row.final,
            row.finalText,
          ]),
        },
      };
    }),
  }));
}
