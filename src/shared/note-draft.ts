import type { Note } from "./types";

export function copyNote(note: Note): Note {
  return {
    ...note,
    repeat: note.repeat ?? "",
    todos: note.todos.map((todo) => ({ ...todo })),
    items: (note.items ?? []).map((item) => ({ ...item })),
    reveal: !!note.reveal,
  };
}

/** 保留提交途中用户编辑过的字段及它们原先的基准。 */
export function rebaseNoteDraft(sent: Note, draft: Note, saved: Note): { base: Note; draft: Note } {
  const base = copyNote(saved);
  const next = copyNote(saved);
  function retain<K extends keyof Note>(field: K): void {
    base[field] = sent[field];
    next[field] = draft[field];
  }
  for (const field of ["title", "content", "color", "font_scale", "reveal"] as const) {
    if (sent[field] !== draft[field]) retain(field);
  }
  for (const field of ["todos", "items"] as const) {
    if (JSON.stringify(sent[field]) !== JSON.stringify(draft[field])) retain(field);
  }
  if (
    sent.reminder_at !== draft.reminder_at ||
    sent.reminder_done !== draft.reminder_done ||
    sent.repeat !== draft.repeat
  ) {
    retain("reminder_at");
    retain("reminder_done");
    retain("repeat");
  }
  return { base, draft: next };
}
