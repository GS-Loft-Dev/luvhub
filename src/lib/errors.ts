/** An error with the HTTP status the API answers with. No Next.js here, so background functions can use it. */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
