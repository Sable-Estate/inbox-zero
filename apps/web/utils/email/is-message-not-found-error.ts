/** The provider says the message no longer exists. */
export function isMessageNotFoundError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const { code } = error as { code?: string };

  return (
    error.message === "Requested entity was not found." ||
    code === "ErrorItemNotFound" ||
    code === "itemNotFound" ||
    error.message.includes("ItemNotFound") ||
    error.message.includes("not found in the store") ||
    error.message.includes("ResourceNotFound")
  );
}
