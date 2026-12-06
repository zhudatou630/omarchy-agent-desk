export class DeskError extends Error {
  code: string;
  detail?: unknown;

  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "DeskError";
    this.code = code;
    this.detail = detail;
  }
}
