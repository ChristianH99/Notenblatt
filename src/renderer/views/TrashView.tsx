/** Recycle bin: deleted classes, subjects, students and exams until they are restored or erased. */
import { useEffect, useState } from 'react';
import type { TrashItem, TrashKind, TrashRetention } from '@shared/types';
import { call } from '../api';
import { Button, Dialog, uiStyles as u } from '../components/ui';
import { bumpVersion, clearAllUndo, flash, navigate, refreshTree, saveOk, useStore } from '../store';
import s from './shell.module.css';

export const KIND_LABEL: Record<TrashKind, string> = { class: 'Klasse', course: 'Fach', student: 'Schüler/in', exam: 'Prüfung' };

export const RETENTION_OPTIONS: { value: TrashRetention; label: string }[] = [
  { value: '1d', label: '1 Tag' },
  { value: '1w', label: '1 Woche' },
  { value: '1m', label: '1 Monat' },
  { value: '6m', label: '6 Monate' },
  { value: '1y', label: '1 Jahr' },
  { value: '2y', label: '2 Jahre' },
  { value: 'forever', label: 'Für immer' },
];

/** "01.12.2026, 19:30" in local time. */
export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function TrashView(): React.JSX.Element {
  const retention = useStore((st) => st.settings.trashRetention);
  const count = useStore((st) => st.trashCount);
  const version = useStore((st) => st.version);
  const [items, setItems] = useState<TrashItem[] | null>(null);
  useEffect(() => {
    void call('trash.list').then(setItems);
  }, [count, version, retention]);

  const restore = async (it: TrashItem): Promise<void> => {
    const ok = await saveOk(call('trash.restore', { id: it.id }));
    if (!ok) return;
    clearAllUndo();
    await refreshTree();
    bumpVersion();
    flash(`„${it.title}“ wiederhergestellt`, 'info');
  };

  const keep = RETENTION_OPTIONS.find((o) => o.value === retention)?.label ?? '';
  return (
    <div className={s.page}>
      <div className={s.pageInner}>
        <h1 className={s.pageTitle}>Papierkorb</h1>
        <p className={s.muted} style={{ marginBottom: 16 }}>
          Gelöschte Klassen, Fächer, Schüler/innen und Prüfungen mit allen Ergebnissen.{' '}
          {retention === 'forever'
            ? 'Sie bleiben hier, bis Sie sie endgültig löschen.'
            : `Sie bleiben ${keep === '1 Tag' ? 'einen Tag' : keep === '1 Woche' ? 'eine Woche' : keep === '1 Monat' ? 'einen Monat' : keep === '1 Jahr' ? 'ein Jahr' : keep} hier und werden danach endgültig gelöscht.`}{' '}
          <button type="button" className={s.linkBtn} onClick={() => navigate({ view: 'settings' })}>
            Aufbewahrungsdauer ändern
          </button>
        </p>
        {items === null ? null : items.length === 0 ? (
          <p className={s.muted} data-testid="trash-empty">
            Der Papierkorb ist leer.
          </p>
        ) : (
          <>
            <div className={s.section} style={{ overflowX: 'auto' }}>
              <table className={u.table} data-testid="trash-table">
                <thead>
                  <tr>
                    <th>Art</th>
                    <th>Name</th>
                    <th>Gehörte zu</th>
                    <th>Gelöscht am</th>
                    <th>Endgültig gelöscht</th>
                    <th className="num">Einträge</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {items.map((it) => (
                    <tr key={it.id} data-trash={it.id}>
                      <td>{KIND_LABEL[it.kind]}</td>
                      <td>{it.title}</td>
                      <td>{it.context}</td>
                      <td>{formatDateTime(it.deletedAt)}</td>
                      <td>{it.expiresAt ? formatDateTime(it.expiresAt) : 'nie'}</td>
                      <td className="num">{it.entries}</td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <Button variant="quiet" icon="arrowUndo" onClick={() => void restore(it)}>
                          Wiederherstellen
                        </Button>{' '}
                        <Button
                          variant="quiet"
                          icon="delete"
                          tip="Endgültig löschen…"
                          onClick={() => useStore.setState({ dialog: { kind: 'eraseTrash', id: it.id, title: it.title } })}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Button variant="danger" icon="delete" onClick={() => useStore.setState({ dialog: { kind: 'emptyTrash' } })}>
              Papierkorb leeren…
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** Confirms erasing one item or the whole bin; the data is then physically deleted. */
export function EraseTrashDialog({ id, title, onClose }: { id: number | null; title: string; onClose: () => void }): React.JSX.Element {
  const all = id === null;
  const submit = async (): Promise<void> => {
    if (!(await saveOk(all ? call('trash.empty') : call('trash.erase', { id })))) return;
    await refreshTree();
    bumpVersion();
    flash(all ? 'Papierkorb geleert' : `„${title}“ endgültig gelöscht`, 'info');
    onClose();
  };
  return (
    <Dialog
      title={all ? 'Papierkorb leeren' : 'Endgültig löschen'}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button type="submit" variant="danger">
            Endgültig löschen
          </Button>
          <Button onClick={onClose}>Abbrechen</Button>
        </>
      }
    >
      <p>
        {all ? (
          'Alle Einträge im Papierkorb werden mit allen Ergebnissen endgültig gelöscht.'
        ) : (
          <>
            <b>{title}</b> wird mit allen Ergebnissen endgültig gelöscht.
          </>
        )}{' '}
        Dies kann nicht rückgängig gemacht werden.
      </p>
    </Dialog>
  );
}
