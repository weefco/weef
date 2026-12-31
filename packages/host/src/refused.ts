/** A no to whoever asked: the message is the line he is owed, and `code` what the command exits with. */
export class Refused extends Error {
  readonly _tag = "Refused";
  readonly code: number;
  readonly type: string | undefined;
  readonly more: Readonly<Record<string, unknown>>;
  constructor(message: string, code = 2, type?: string, more: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.code = code;
    this.type = type;
    this.more = more;
  }

  get said(): Readonly<Record<string, unknown>> {
    return { errorType: this.type ?? "refused", error: this.message, ...this.more };
  }
}

export const because = (cause: unknown): string => {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (code === "EISDIR") return "it is a folder";
  if (code === "ENOENT") return "it is not there";
  if (code === "ENOSPC") return "no space is left";
  return cause instanceof Error ? cause.message : String(cause);
};
