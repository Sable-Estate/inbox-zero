export type EditorStatus = "saved" | "saving";

/**
 * What the editor's own messages say about saving. Only messages from the
 * editor's address count.
 */
export function statusFromEditorMessage({
  data,
  origin,
  editorOrigin,
}: {
  data: unknown;
  origin: string;
  editorOrigin: string;
}): EditorStatus | null {
  if (origin !== editorOrigin) return null;
  let message: unknown = data;
  if (typeof data === "string") {
    try {
      message = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!message || typeof message !== "object") return null;
  const { MessageId, Values } = message as {
    MessageId?: string;
    Values?: { Modified?: unknown };
  };
  if (MessageId !== "Doc_ModifiedStatus") return null;
  if (typeof Values?.Modified !== "boolean") return null;
  return Values.Modified ? "saving" : "saved";
}
