export class ApiError extends Error {
  status: number;
  code: string;
  uncertain: boolean;

  constructor(status: number, code: string, uncertain = false) {
    super(code);
    this.status = status;
    this.code = code;
    this.uncertain = uncertain;
  }
}
