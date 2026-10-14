const reserved = new Set(["true", "false", "null", "as", "and", "or"]);
function identifier(value: string) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !reserved.has(value); }

/** Select a field without accidentally turning a JSON key into a Zen operator/literal. */
export function arraySourceExpression(path: string): string {
  const [root = "", ...keys] = path.replace(/^\$\./, "").split(".");
  return (identifier(root) ? root : `$event[${JSON.stringify(root)}]`)
    + keys.map(key => identifier(key) ? `.${key}` : `[${JSON.stringify(key)}]`).join("");
}
