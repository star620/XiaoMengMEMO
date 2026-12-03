import { api } from "./api";
import { deleteCalendarEvent, isCalendarRevisionConflict, loadCalendar } from "./calendar-api";
import type { CalendarEvent } from "./calendar";
import { normalizeNoteColor } from "./colors";
import type { Note } from "./types";

export interface CalendarCopy {
  source: CalendarEvent;
  target: Note;
}

function sameEvent(a: CalendarEvent, b: CalendarEvent): boolean {
  return a.id === b.id && a.title === b.title && a.note === b.note && a.color === b.color &&
    a.date === b.date && a.done === b.done && a.remindAt === b.remindAt;
}

export async function prepareCalendarCopy(
  copies: Map<string, CalendarCopy>, source: CalendarEvent,
): Promise<CalendarCopy> {
  if (Array.from(source.title).length > 200 || Array.from(source.note).length > 200_000) {
    throw new Error("目标便签无法完整保存这份内容。");
  }
  let copy = copies.get(source.id);
  const content = { title: source.title, content: source.note, color: normalizeNoteColor(source.color) };
  if (copy) {
    const id = copy.target.id;
    const retained = (await api.getSnapshot()).notes.find((note) => note.id === id);
    if (!retained) {
      copy = undefined;
      copies.delete(source.id);
    } else if (retained.title !== copy.target.title || retained.content !== copy.target.content) {
      throw new Error("之前保存的便签已修改，原件已保留。");
    } else if (!sameEvent(source, copy.source)) {
      const target = await api.saveNote({ ...retained, ...content }, retained);
      if (target.title !== content.title || target.content !== content.content) {
        throw new Error("目标便签内容未完整保存，原件已保留。");
      }
      copy = { source, target };
      copies.set(source.id, copy);
    }
  }
  if (!copy) {
    const target = await api.createMemoCopy(content);
    copy = { source, target };
    copies.set(source.id, copy);
  }
  return copy;
}

/** 全局修订号发生变化可以重试一次，但必须仍是最初复制的源记录。 */
export async function deleteMovedCalendarEvent(source: CalendarEvent): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const loaded = await loadCalendar();
    const current = loaded.data.events.find((event) => event.id === source.id);
    if (!current) return false;
    if (!sameEvent(current, source)) throw new Error("日历原件已修改，原件已保留。");
    try {
      await deleteCalendarEvent(source.id, loaded.revision, source);
      return true;
    } catch (error) {
      if (attempt > 0 || !isCalendarRevisionConflict(error)) throw error;
    }
  }
}
