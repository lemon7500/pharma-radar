/** Keep the keyboard position and skip the selection fallback if the reader moved on. */
export async function copyForButton(button: HTMLButtonElement, text: string): Promise<boolean> {
  const doc = button.ownerDocument;
  const focused = doc.activeElement;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!button.isConnected || doc.activeElement !== focused || doc.hidden || !doc.hasFocus()) return false;
    if (focused !== button && focused !== doc.body) return false;
    const field = doc.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.className = "fixed left-0 top-0 opacity-0";
    try {
      doc.body.appendChild(field);
      field.focus({ preventScroll: true });
      if (doc.activeElement !== field) return false;
      field.select();
      if (doc.activeElement !== field || !doc.hasFocus()) return false;
      return doc.execCommand("copy");
    } catch {
      return false;
    } finally {
      const restore = focused === button && doc.activeElement === field;
      field.remove();
      if (restore && button.isConnected && doc.activeElement === doc.body) {
        button.focus({ preventScroll: true });
      }
    }
  }
}
