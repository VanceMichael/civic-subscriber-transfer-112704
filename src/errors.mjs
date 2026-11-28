export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) => new ApiError(400, 'bad_request', message, details);
export const unauthorized = (message = '缺少或无效的 x-actor 身份') =>
  new ApiError(401, 'unauthorized', message);
export const forbidden = (message = '该角色无权执行此操作') => new ApiError(403, 'forbidden', message);
export const notFound = (message, details) => new ApiError(404, 'not_found', message, details);
export const conflict = (message, details) => new ApiError(409, 'conflict', message, details);
export const unprocessable = (message, details) =>
  new ApiError(422, 'unprocessable', message, details);
