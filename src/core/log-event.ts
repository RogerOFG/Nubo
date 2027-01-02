// The shape of a nubo.log line the usage summary can count, the same as log.rs `event` writes:
// `<area>.<code> ok|warn|error key=value …`. Area, code and keys are fixed words of the code;
// a value with a space, a quote or an `=` goes in quotes.

export type LogLevel = "ok" | "warn" | "error";

export type LogFields = Record<string, string | number | boolean>;

const WORD = /^[a-z][a-z0-9_]*$/;

/** A name the code got wrong still leaves a line that can be counted, and says so. */
const word = (name: string) => (WORD.test(name) ? name : "invalid");

function fieldValue(value: string | number | boolean): string {
  // eslint-disable-next-line no-control-regex
  const text = String(value).slice(0, 300).replace(/[\u0000-\u001f\u007f]/g, " ");
  if (text && !/[\s"=\\]/.test(text)) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function eventLine(area: string, level: LogLevel, code: string, fields: LogFields = {}): string {
  const parts = [`${word(area)}.${word(code)} ${level}`];
  for (const [key, value] of Object.entries(fields)) parts.push(`${word(key)}=${fieldValue(value)}`);
  return parts.join(" ");
}
