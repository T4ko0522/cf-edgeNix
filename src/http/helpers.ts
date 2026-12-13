import { BuildNotFoundError, PublishConflictError } from "../builds/errors";

export function errorStatus(err: unknown): 400 | 404 | 409 | 500 {
  if (err instanceof PublishConflictError) return 409;
  if (err instanceof BuildNotFoundError) return 404;
  if (isGcTriggerConflict(err)) return 409;
  return 500;
}

function isGcTriggerConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("pending GC");
}

/**
 * 既知エラー型は意味あるメッセージを返す。
 * それ以外（DB 例外等）は汎用 500 メッセージのみ（内部 message/スタックを body に出さない）。
 * 修正12: D1 制約名・テーブル名等の内部情報を漏らさない。
 */
export function errorMessage(err: unknown): string {
  if (err instanceof PublishConflictError) return err.message;
  if (err instanceof BuildNotFoundError) return err.message;
  if (isGcTriggerConflict(err)) return "resource is pending GC";
  return "internal server error";
}

export function errorBody(err: unknown): { error: string } {
  return { error: errorMessage(err) };
}
