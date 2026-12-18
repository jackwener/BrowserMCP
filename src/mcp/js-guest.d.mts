/** Types for js-guest.mjs (plain JS so a worker and a sandboxed renderer can load it as is). */
export function pack(message: unknown): string;
export function unpack(text: string): any;
export function errorData(error: unknown, opts?: { web?: boolean }): { name: string; message: string; stack?: string; code?: string; hint?: string; data?: unknown };
export function locateSyntaxError(error: Error, code: string, line: number, column: number): void;
export function createGuest(platform: { post(message: object): void; web?: boolean }): unknown;
export function isTopLevelReturn(className: string | undefined, description: string | undefined): boolean;
export function asFunctionBody(code: string): string;
export const FUNCTION_BODY_OFFSET: number;
