export const KNOWN_FORMATS: number[];
export const SAFE_NAME: RegExp;
export function sqlLiteral(value: unknown, kind?: string): string;
export interface DumpRow { v: Record<string, unknown>; k?: Record<string, string> }
export interface Dump {
  complete: {
    format?: number; day: string; tables: string[]; parts: Record<string, number>;
    rows?: Record<string, number>; sha256?: Record<string, string>; partSha256?: Record<string, string[]>; schemaSha256?: string;
  };
  legacy: boolean;
  schemaSql: string;
  tables: Record<string, DumpRow[]>;
}
export function readDump(dir: string, options?: { legacyOk?: boolean }): Dump;
export function buildStatements(dump: Dump): { before: string[]; inserts: string[]; after: string[] };
export function main(argv: string[]): void;
